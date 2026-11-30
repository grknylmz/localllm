//! Session notes: a per-chat memory the model keeps with the note tools and the user edits in the
//! Notes tile. They ride in the system message, which context fitting never drops, so facts,
//! decisions and open tasks stay in view after old turns are truncated or summarized.

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};
use crate::state::{now, AppState, Shared};
use crate::tools::{failed, ToolOutcome, ToolTrace};
use crate::workspace::function;

pub const TOOL_NAMES: [&str; 3] = ["note_add", "note_update", "note_delete"];
const KINDS: [&str; 4] = ["fact", "decision", "todo", "done"];
/// With `MAX_CHARS`, caps the injected block at about 25k characters (~6.7k tokens); notes near
/// `TARGET_CHARS` keep it nearer 7k.
const MAX_NOTES: i64 = 25;
/// Length the model is told to keep notes under.
const TARGET_CHARS: usize = 280;
/// Hard cap. The slack over `TARGET_CHARS` is for models, which can't count characters: rejecting a
/// note a few characters over the stated length sent them into rounds of failed rewrites.
const MAX_CHARS: usize = 1000;
const NOTE_COLUMNS: &str = "n, kind, text, author, created_at, updated_at";

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Note {
    pub n: i64,
    pub kind: String,
    pub text: String,
    pub author: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Body of the create and update requests.
#[derive(Deserialize)]
pub struct NoteReq {
    kind: Option<String>,
    text: Option<String>,
}

/// Notes are on unless `params.notes` is false, so chats created before notes existed get them too.
pub fn enabled(params: &Value) -> bool {
    params.get("notes").and_then(Value::as_bool).unwrap_or(true)
}

fn clean_text(text: &str) -> ApiResult<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = text.chars().count();
    if len == 0 {
        return Err(ApiError::bad_request("invalid_note", "a note needs text"));
    }
    if len > MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_note",
            format!(
                "the note has {len} characters, {} over the {MAX_CHARS} limit; save it as separate notes (one fact each) or drop detail",
                len - MAX_CHARS
            ),
        ));
    }
    Ok(text)
}

fn clean_kind(kind: &str) -> ApiResult<String> {
    let kind = kind.trim().to_lowercase();
    if KINDS.contains(&kind.as_str()) {
        Ok(kind)
    } else {
        Err(ApiError::bad_request("invalid_note", "kind must be fact, decision, todo or done"))
    }
}

/// The note number from `args.id`: `3`, `"3"` or `"#3"`.
fn note_number(args: &Value) -> ApiResult<i64> {
    let id = args.get("id");
    id.and_then(Value::as_i64)
        .or_else(|| id.and_then(Value::as_str).and_then(|s| s.trim().trim_start_matches('#').trim().parse().ok()))
        .ok_or_else(|| ApiError::bad_request("invalid_note", "give the note number as \"id\", e.g. 3 for #3"))
}

/// The system-message block for `notes`: instructions plus the notes when the model can edit them
/// (`writable`), otherwise just the notes (`None` when there are none).
pub fn render(notes: &[Note], writable: bool) -> Option<String> {
    let lines = notes.iter().map(|n| format!("#{} [{}] {}", n.n, n.kind, n.text)).collect::<Vec<_>>().join("\n");
    if writable {
        Some(format!(
            "Session notes: your memory for this chat. They stay in this system message for the whole chat, even after \
             older messages are dropped to fit the context, so trust them over your recollection of earlier turns. Keep \
             them current with the note tools: note_add for facts the user tells you (names, preferences, constraints), \
             decisions you agree on, and open tasks (kind \"todo\"); note_update to correct a note or mark a todo \"done\"; \
             note_delete for notes that are wrong or no longer useful. One short statement per note, under {TARGET_CHARS} \
             characters; split longer content into several notes. Skip small talk and anything already noted. Don't \
             mention the notes unless asked.\nCurrent notes:\n{}",
            if lines.is_empty() { "(none yet)" } else { &lines }
        ))
    } else if lines.is_empty() {
        None
    } else {
        Some(format!(
            "Session notes for this chat (facts, decisions and tasks recorded earlier; trust them over your recollection \
             of earlier turns):\n{lines}"
        ))
    }
}

/// OpenAI function definitions of the note tools.
pub fn defs() -> Vec<Value> {
    vec![
        function(
            "note_add",
            &format!(
                "Save a note to this chat's session notes (your memory that stays in view for the rest of the chat). One short, \
                 self-contained statement under {TARGET_CHARS} characters; save separate facts as separate notes."
            ),
            json!({
                "text": { "type": "string", "description": format!("The note, under {TARGET_CHARS} characters") },
                "kind": { "type": "string", "enum": ["fact", "decision", "todo"], "description": "default fact" }
            }),
            &["text"],
        ),
        function(
            "note_update",
            "Change a session note: rewrite its text, or set kind to \"done\" when a todo is finished.",
            json!({
                "id": { "type": "integer", "description": "note number, e.g. 3 for #3" },
                "text": { "type": "string", "description": format!("New text, under {TARGET_CHARS} characters") },
                "kind": { "type": "string", "enum": KINDS }
            }),
            &["id"],
        ),
        function(
            "note_delete",
            "Delete a session note that is wrong or no longer useful.",
            json!({
                "id": { "type": "integer", "description": "note number, e.g. 3 for #3" }
            }),
            &["id"],
        ),
    ]
}

pub async fn list(s: &AppState, chat_id: &str) -> ApiResult<Vec<Note>> {
    Ok(sqlx::query_as::<_, Note>(&format!("SELECT {NOTE_COLUMNS} FROM chat_notes WHERE chat_id = ? ORDER BY n"))
        .bind(chat_id)
        .fetch_all(&s.db)
        .await?)
}

/// Adds a note; returns the existing one and `false` when the chat already has the same text.
async fn add(s: &AppState, chat_id: &str, kind: &str, text: &str, author: &str) -> ApiResult<(Note, bool)> {
    let text = clean_text(text)?;
    let kind = clean_kind(kind)?;
    let existing = sqlx::query_as::<_, Note>(&format!(
        "SELECT {NOTE_COLUMNS} FROM chat_notes WHERE chat_id = ? AND lower(text) = lower(?) ORDER BY n LIMIT 1"
    ))
    .bind(chat_id)
    .bind(&text)
    .fetch_optional(&s.db)
    .await?;
    if let Some(note) = existing {
        return Ok((note, false));
    }
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM chat_notes WHERE chat_id = ?").bind(chat_id).fetch_one(&s.db).await?;
    if count >= MAX_NOTES {
        return Err(ApiError::bad_request(
            "notes_full",
            format!("this chat already has {MAX_NOTES} notes; update or delete old ones first"),
        ));
    }
    let ts = now();
    let note = sqlx::query_as::<_, Note>(&format!(
        "INSERT INTO chat_notes (chat_id, n, kind, text, author, created_at, updated_at)
         SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ?, ?, ? FROM chat_notes WHERE chat_id = ?
         RETURNING {NOTE_COLUMNS}"
    ))
    .bind(chat_id)
    .bind(&kind)
    .bind(&text)
    .bind(author)
    .bind(&ts)
    .bind(&ts)
    .bind(chat_id)
    .fetch_one(&s.db)
    .await?;
    Ok((note, true))
}

/// Rewrites a note's text and/or kind; the author stays the original creator.
async fn update(s: &AppState, chat_id: &str, n: i64, kind: Option<&str>, text: Option<&str>) -> ApiResult<Note> {
    if kind.is_none() && text.is_none() {
        return Err(ApiError::bad_request("invalid_note", "give text or kind to change"));
    }
    let kind = kind.map(clean_kind).transpose()?;
    let text = text.map(clean_text).transpose()?;
    sqlx::query_as::<_, Note>(&format!(
        "UPDATE chat_notes SET kind = COALESCE(?, kind), text = COALESCE(?, text), updated_at = ?
         WHERE chat_id = ? AND n = ? RETURNING {NOTE_COLUMNS}"
    ))
    .bind(kind)
    .bind(text)
    .bind(now())
    .bind(chat_id)
    .bind(n)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| ApiError::not_found(&format!("note #{n}")))
}

/// Deletes a note; returns its text.
async fn delete(s: &AppState, chat_id: &str, n: i64) -> ApiResult<String> {
    sqlx::query_scalar::<_, String>("DELETE FROM chat_notes WHERE chat_id = ? AND n = ? RETURNING text")
        .bind(chat_id)
        .bind(n)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found(&format!("note #{n}")))
}

fn outcome(id: &str, name: &str, args: &Value, summary: String, preview: String, model_text: String) -> ToolOutcome {
    ToolOutcome {
        model_text,
        trace: ToolTrace { id: id.into(), name: name.into(), arguments: args.clone(), ok: true, summary, sources: vec![], preview },
    }
}

/// Runs one note tool call against `chat_id`'s notes.
pub async fn execute(s: &AppState, chat_id: &str, id: &str, name: &str, args: &Value) -> ToolOutcome {
    let str_arg = |key: &str| args.get(key).and_then(Value::as_str);
    let result = match name {
        "note_add" => add(s, chat_id, str_arg("kind").unwrap_or("fact"), str_arg("text").unwrap_or(""), "model").await.map(
            |(note, created)| {
                if created {
                    outcome(id, name, args, format!("Saved #{} · {}", note.n, note.kind), note.text, format!("Saved note #{}.", note.n))
                } else {
                    outcome(
                        id,
                        name,
                        args,
                        format!("Already noted as #{}", note.n),
                        note.text,
                        format!("Already noted as #{}; nothing saved.", note.n),
                    )
                }
            },
        ),
        "note_update" => match note_number(args) {
            Ok(n) => update(s, chat_id, n, str_arg("kind"), str_arg("text")).await.map(|note| {
                outcome(id, name, args, format!("Updated #{} · {}", note.n, note.kind), note.text, format!("Updated note #{}.", note.n))
            }),
            Err(e) => Err(e),
        },
        "note_delete" => match note_number(args) {
            Ok(n) => delete(s, chat_id, n)
                .await
                .map(|text| outcome(id, name, args, format!("Deleted #{n}"), text, format!("Deleted note #{n}."))),
            Err(e) => Err(e),
        },
        _ => Err(ApiError::bad_request("invalid_note", format!("unknown tool \"{name}\""))),
    };
    result.unwrap_or_else(|e| failed(id, name, args, e.message))
}

async fn require_chat(s: &AppState, chat_id: &str) -> ApiResult<()> {
    sqlx::query_scalar::<_, i64>("SELECT 1 FROM chats WHERE id = ?")
        .bind(chat_id)
        .fetch_optional(&s.db)
        .await?
        .map(|_| ())
        .ok_or_else(|| ApiError::not_found("chat"))
}

pub async fn list_notes(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Vec<Note>>> {
    require_chat(&s, &id).await?;
    Ok(Json(list(&s, &id).await?))
}

/// Adds a user note; a duplicate returns the existing note.
pub async fn create_note(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<NoteReq>,
) -> ApiResult<Json<Note>> {
    require_chat(&s, &id).await?;
    let (note, _) = add(&s, &id, req.kind.as_deref().unwrap_or("fact"), req.text.as_deref().unwrap_or(""), "user").await?;
    Ok(Json(note))
}

pub async fn update_note(
    State(s): State<Shared>,
    UrlPath((id, n)): UrlPath<(String, i64)>,
    Json(req): Json<NoteReq>,
) -> ApiResult<Json<Note>> {
    require_chat(&s, &id).await?;
    Ok(Json(update(&s, &id, n, req.kind.as_deref(), req.text.as_deref()).await?))
}

pub async fn delete_note(State(s): State<Shared>, UrlPath((id, n)): UrlPath<(String, i64)>) -> ApiResult<Json<Value>> {
    require_chat(&s, &id).await?;
    delete(&s, &id, n).await?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(n: i64, kind: &str, text: &str) -> Note {
        Note { n, kind: kind.into(), text: text.into(), author: "model".into(), created_at: String::new(), updated_at: String::new() }
    }

    #[test]
    fn enabled_defaults_on() {
        assert!(enabled(&json!({})));
        assert!(!enabled(&json!({ "notes": false })));
    }

    #[test]
    fn clean_text_collapses_and_limits() {
        assert_eq!(clean_text("  a\n  b ").unwrap(), "a b");
        assert!(clean_text("").is_err());
        assert_eq!(clean_text(&"x".repeat(MAX_CHARS)).unwrap().len(), MAX_CHARS);
        let err = clean_text(&"x".repeat(MAX_CHARS + 5)).unwrap_err();
        assert!(err.message.contains("5 over the 1000 limit"), "{}", err.message);
    }

    #[test]
    fn clean_kind_normalizes() {
        assert_eq!(clean_kind("TODO").unwrap(), "todo");
        assert!(clean_kind("idea").is_err());
    }

    #[test]
    fn note_number_accepts_forms() {
        assert_eq!(note_number(&json!({ "id": 3 })).unwrap(), 3);
        assert_eq!(note_number(&json!({ "id": "3" })).unwrap(), 3);
        assert_eq!(note_number(&json!({ "id": "#3" })).unwrap(), 3);
        assert!(note_number(&json!({ "id": "x" })).is_err());
        assert!(note_number(&json!({})).is_err());
    }

    #[test]
    fn render_blocks() {
        let block = render(&[], true).unwrap();
        assert!(block.contains("Current notes:\n(none yet)"));
        assert!(block.contains("under 280 characters"), "{block}");
        assert!(render(&[], false).is_none());
        assert!(render(&[note(2, "todo", "ship")], false).unwrap().ends_with("#2 [todo] ship"));
    }
}
