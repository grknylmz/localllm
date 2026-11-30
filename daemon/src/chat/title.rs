//! Model-written chat titles, generated in the background after a chat's first reply.

use std::time::Duration;

use serde_json::json;

use super::context::{quick_completion, strip_think};
use super::{chat_messages, get_chat};
use crate::attachments::AttachmentRef;
use crate::events::Event;
use crate::models::ModelRow;
use crate::state::{AppState, Shared};

/// Title a chat takes from its first message until the model names it. A chat whose title still
/// equals this was never renamed.
pub(super) fn placeholder(content: &str, refs: &[AttachmentRef]) -> Option<String> {
    let t: String = content.trim().chars().take(60).collect();
    let t = t.trim();
    if t.is_empty() { refs.first().map(|r| r.name.clone()) } else { Some(t.to_string()) }
}

/// Tidies a model-written title: no reasoning, labels, quotes, markdown, or trailing punctuation;
/// one line of at most 8 words / 60 characters, not ending on a dangling connective when cut.
pub(super) fn clean(raw: &str) -> Option<String> {
    const DANGLING: [&str; 14] = ["a", "an", "and", "as", "at", "by", "for", "from", "in", "of", "on", "or", "the", "to"];
    let text = strip_think(raw);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let decoration = |c: char| c.is_whitespace() || "\"'`*#_“”‘’«»".contains(c);
    let mut t = line.trim_matches(decoration);
    if t.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("title:")) {
        t = t[6..].trim_matches(decoration);
    }
    let punctuation = |c: char| decoration(c) || ".!?,;:…".contains(c);
    let t = t.trim_end_matches(punctuation).trim_start_matches(decoration);
    let all: Vec<&str> = t.split_whitespace().collect();
    let mut words: Vec<&str> = Vec::new();
    let mut len = 0;
    for w in all.iter().take(8) {
        len += w.chars().count() + usize::from(!words.is_empty());
        if len > 60 {
            break;
        }
        words.push(w);
    }
    if words.len() < all.len() {
        while words.len() > 1 && words.last().is_some_and(|w| DANGLING.contains(&w.trim_end_matches(punctuation).to_lowercase().as_str())) {
            words.pop();
        }
    }
    let title = words.join(" ");
    let title = title.trim_end_matches(punctuation);
    (!title.is_empty()).then(|| title.to_string())
}

/// After the first reply of a chat lands: if the chat still has its placeholder title, asks the
/// reply's model (already loaded) for a short title, saves it, and emits `chat.updated`.
pub(super) fn spawn(s: Shared, chat_id: String, model: ModelRow) {
    tokio::spawn(async move {
        if let Some(title) = generate(&s, &chat_id, &model).await {
            s.emit(Event::ChatUpdated { id: chat_id, title });
        }
    });
}

async fn generate(s: &AppState, chat_id: &str, model: &ModelRow) -> Option<String> {
    let chat = get_chat(s, chat_id).await.ok()?;
    let history = chat_messages(s, chat_id).await.ok()?;
    let mut replies = history.iter().filter(|m| m.role == "assistant");
    let (Some(reply), None) = (replies.next(), replies.next()) else { return None };
    let first = history.iter().find(|m| m.role == "user")?;
    let refs: Vec<AttachmentRef> = serde_json::from_str(&first.attachments_json).unwrap_or_default();
    if placeholder(&first.content, &refs).as_deref() != Some(chat.title.as_str()) {
        return None;
    }
    // Only while the model is still loaded: never load one just to name a chat.
    if !matches!(s.runtime.state_of(&model.id).await, Some(("ready", _))) {
        return None;
    }
    let (port, _lease) = s.runtime.acquire(s, &model.load_spec()).await.ok()?;
    let clip = |t: &str| t.trim().chars().take(1200).collect::<String>();
    let user = if first.content.trim().is_empty() { chat.title.clone() } else { clip(&first.content) };
    let prompt = format!("<conversation>\nUser: {user}\n\nAssistant: {}\n</conversation>\n\nTitle (3-6 words):", clip(&reply.content));
    let messages = vec![
        json!({
            "role": "system",
            "content": "You write titles for chat conversations. A title is a noun phrase of 3 to 6 words, like a headline, \
                        never a sentence. Reply with the title only."
        }),
        json!({ "role": "user", "content": prompt }),
    ];
    let title = clean(&quick_completion(s, port, messages, 24, Duration::from_secs(30)).await?)?;
    // Compare-and-set: a rename while the title was generated wins.
    let r = sqlx::query("UPDATE chats SET title = ? WHERE id = ? AND title = ?")
        .bind(&title)
        .bind(chat_id)
        .bind(&chat.title)
        .execute(&s.db)
        .await
        .ok()?;
    (r.rows_affected() == 1).then_some(title)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_cleaned() {
        assert_eq!(clean("\"Rust Ownership Explained.\"").as_deref(), Some("Rust Ownership Explained"));
        assert_eq!(clean("<think>\nok\n</think>\n\n**Title:** Pirate Geography Quiz!").as_deref(), Some("Pirate Geography Quiz"));
        assert_eq!(clean("Title: “Sky Color Basics”\nThis title fits.").as_deref(), Some("Sky Color Basics"));
        assert_eq!(clean("# Lighthouse keepers").as_deref(), Some("Lighthouse keepers"));
        assert_eq!(
            clean("one two three four five six seven eight nine ten").as_deref(),
            Some("one two three four five six seven eight")
        );
        assert_eq!(
            clean("Lighthouses warn ships through lights, sound signals, and visual cues.").as_deref(),
            Some("Lighthouses warn ships through lights, sound signals")
        );
        assert_eq!(clean("<think>never finished"), None);
        assert_eq!(clean("  \n \"\" "), None);
    }

    #[test]
    fn placeholder_matches_send_derivation() {
        let long = "x".repeat(80);
        assert_eq!(placeholder(&format!("  {long} "), &[]).unwrap().len(), 60);
        assert_eq!(placeholder("  hi  ", &[]).as_deref(), Some("hi"));
        assert_eq!(placeholder("", &[]), None);
    }
}
