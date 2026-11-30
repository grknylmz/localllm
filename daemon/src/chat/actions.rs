//! Message actions: edit & resend a user message, delete a message, continue the last reply.

use std::convert::Infallible;

use axum::extract::{Path as UrlPath, State};
use axum::response::sse::{Event as SseEvent, Sse};
use axum::Json;
use futures::Stream;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    build_messages, chat_messages, chat_model, default_params, get_chat, insert_assistant, load_refs, persisted_stream,
    reply_stream, sse, title, wait_partial_save, Stats,
};
use crate::error::{ApiError, ApiResult};
use crate::state::{now, AppState, Shared};
use crate::tools::ToolTrace;

#[derive(Deserialize)]
pub struct EditReq {
    content: String,
    /// Replaces the message's attachments when present.
    attachment_ids: Option<Vec<String>>,
}

/// Rewrites a user message, deletes everything after it, and streams a fresh reply.
pub async fn edit_message(
    State(s): State<Shared>,
    UrlPath((id, mid)): UrlPath<(String, String)>,
    Json(req): Json<EditReq>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    wait_partial_save(&s, &id).await;
    let chat = get_chat(&s, &id).await?;
    let model = chat_model(&s, &chat).await?;
    let history = chat_messages(&s, &id).await?;
    let pos = history.iter().position(|m| m.id == mid).ok_or_else(|| ApiError::not_found("message"))?;
    let target = &history[pos];
    if target.role != "user" {
        return Err(ApiError::bad_request("not_user_message", "only your own messages can be edited"));
    }
    let attachments_json = match &req.attachment_ids {
        Some(ids) => serde_json::to_string(&load_refs(&s, &model, ids).await?)?,
        None => target.attachments_json.clone(),
    };
    let refs: Vec<crate::attachments::AttachmentRef> = serde_json::from_str(&attachments_json).unwrap_or_default();
    if req.content.trim().is_empty() && refs.is_empty() {
        return Err(ApiError::bad_request("empty_message", "message is empty"));
    }
    // Editing the first message keeps an unrenamed chat's placeholder title in step with it.
    let first_user = history.iter().position(|m| m.role == "user") == Some(pos);
    let old_refs: Vec<crate::attachments::AttachmentRef> = serde_json::from_str(&target.attachments_json).unwrap_or_default();
    let new_title = match (title::placeholder(&target.content, &old_refs), title::placeholder(&req.content, &refs)) {
        (Some(old), Some(new)) if first_user && old == chat.title => new,
        _ => chat.title.clone(),
    };

    let ts = now();
    let mut tx = s.db.begin().await?;
    sqlx::query("UPDATE messages SET content = ?, attachments_json = ? WHERE id = ?")
        .bind(&req.content)
        .bind(&attachments_json)
        .bind(&mid)
        .execute(&mut *tx)
        .await?;
    for later in &history[pos + 1..] {
        sqlx::query("DELETE FROM messages WHERE id = ?").bind(&later.id).execute(&mut *tx).await?;
    }
    sqlx::query("UPDATE chats SET title = ?, updated_at = ? WHERE id = ?")
        .bind(&new_title)
        .bind(&ts)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let messages = build_messages(&s, &chat, &model).await?;
    let params: Value = serde_json::from_str(&chat.params_json).unwrap_or_else(|_| default_params());
    Ok(sse(persisted_stream(s.clone(), id, model, messages, params)))
}

pub async fn delete_message(
    State(s): State<Shared>,
    UrlPath((id, mid)): UrlPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    wait_partial_save(&s, &id).await;
    let r = sqlx::query("DELETE FROM messages WHERE id = ? AND chat_id = ?").bind(&mid).bind(&id).execute(&s.db).await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("message"));
    }
    sqlx::query("UPDATE chats SET updated_at = ? WHERE id = ?").bind(now()).bind(&id).execute(&s.db).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Extends the chat's last assistant reply: the history is sent with that reply as the final
/// (prefilled) assistant message, and the generated text is appended to the same message.
pub async fn continue_reply(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    wait_partial_save(&s, &id).await;
    let chat = get_chat(&s, &id).await?;
    let model = chat_model(&s, &chat).await?;
    let history = chat_messages(&s, &id).await?;
    let last = match history.last() {
        Some(m) if m.role == "assistant" && !m.content.trim().is_empty() => m,
        Some(m) if m.role == "assistant" => {
            return Err(ApiError::bad_request("nothing_to_continue", "the last reply has no text to continue; regenerate it instead"))
        }
        _ => return Err(ApiError::bad_request("nothing_to_continue", "the last message is not a reply")),
    };
    let messages = build_messages(&s, &chat, &model).await?;
    if messages.last().and_then(|m| m.get("role")).and_then(Value::as_str) != Some("assistant") {
        return Err(ApiError::bad_request("nothing_to_continue", "the last message is not a reply"));
    }
    let params: Value = serde_json::from_str(&chat.params_json).unwrap_or_else(|_| default_params());
    Ok(sse(reply_stream(s.clone(), id, model, messages, params, Some(last.id.clone()))))
}

/// Saves a finished or interrupted reply: a new assistant message `id`, or with `append` the
/// continuation of the existing message `id`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn store_reply(
    s: &AppState,
    append: bool,
    id: &str,
    chat_id: &str,
    content: String,
    reasoning: String,
    tools: Vec<ToolTrace>,
    stats: Option<Stats>,
) -> ApiResult<()> {
    if !append {
        return insert_assistant(s, id, chat_id, content, reasoning, tools, stats).await;
    }
    let Some((stats_json, tools_json)) =
        sqlx::query_as::<_, (Option<String>, Option<String>)>("SELECT stats_json, tools_json FROM messages WHERE id = ?")
            .bind(id)
            .fetch_optional(&s.db)
            .await?
    else {
        // Deleted while it was being continued.
        return Ok(());
    };
    let old_stats = stats_json.and_then(|j| serde_json::from_str::<Stats>(&j).ok());
    let mut all_tools: Vec<ToolTrace> = tools_json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
    all_tools.extend(tools);
    let ts = now();
    sqlx::query(
        "UPDATE messages SET content = content || ?,
         reasoning = CASE WHEN ? = '' THEN reasoning ELSE COALESCE(reasoning, '') || ? END,
         stats_json = ?, tools_json = ? WHERE id = ?",
    )
    .bind(content)
    .bind(&reasoning)
    .bind(&reasoning)
    .bind(merge_stats(old_stats, stats).map(|st| serde_json::to_string(&st).unwrap_or_default()))
    .bind(if all_tools.is_empty() { None } else { serde_json::to_string(&all_tools).ok() })
    .bind(id)
    .execute(&s.db)
    .await?;
    sqlx::query("UPDATE chats SET updated_at = ? WHERE id = ?").bind(&ts).bind(chat_id).execute(&s.db).await?;
    Ok(())
}

/// Stats of a reply after a continuation: tokens add up, speed is the latest run's, and prompt
/// tokens are those before the reply (the continuation's prompt included the earlier part).
fn merge_stats(old: Option<Stats>, new: Option<Stats>) -> Option<Stats> {
    match (old, new) {
        (Some(o), Some(n)) => Some(Stats {
            tokens: o.tokens + n.tokens,
            tokens_per_sec: n.tokens_per_sec,
            ttft_ms: o.ttft_ms,
            prompt_tokens: n.prompt_tokens.map(|p| p.saturating_sub(o.tokens)).or(o.prompt_tokens),
        }),
        (o, n) => n.or(o),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuation_stats_are_combined() {
        let old = Stats { tokens: 100, tokens_per_sec: 20.0, ttft_ms: 300, prompt_tokens: Some(50) };
        let new = Stats { tokens: 40, tokens_per_sec: 25.0, ttft_ms: 80, prompt_tokens: Some(152) };
        let m = merge_stats(Some(old.clone()), Some(new.clone())).unwrap();
        assert_eq!((m.tokens, m.tokens_per_sec, m.ttft_ms, m.prompt_tokens), (140, 25.0, 300, Some(52)));
        assert_eq!(merge_stats(Some(old), None).unwrap().tokens, 100);
        assert_eq!(merge_stats(None, Some(new)).unwrap().tokens, 40);
    }
}
