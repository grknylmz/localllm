//! Keeps chat requests inside the model's context window: prompt token counts from llama-server,
//! dropping or summarizing the oldest turns, and friendly context-overflow errors.

use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::append_system;
use crate::models::ModelRow;
use crate::state::{now, AppState};

/// Prompt tokens assumed per image part (not counted by the text tokenizer).
const IMAGE_TOKENS: usize = 768;
const MIN_REPLY_RESERVE: usize = 512;
/// Template tokens per message beyond its text (role markers, separators).
const MESSAGE_OVERHEAD: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Strategy {
    /// Drop the oldest turns until the request fits.
    Truncate,
    /// Replace the dropped turns with a model-written summary.
    Summarize,
    /// Send the history as-is.
    Off,
}

impl Strategy {
    pub fn from_params(params: &Value) -> Self {
        match params.get("context_strategy").and_then(Value::as_str) {
            Some("summarize") => Strategy::Summarize,
            Some("off") => Strategy::Off,
            _ => Strategy::Truncate,
        }
    }
}

/// Tokens kept free for the reply: `max_tokens` when set, else a quarter of the window (≥ 512).
pub fn reply_reserve(ctx: usize, params: &Value) -> usize {
    match params.get("max_tokens").and_then(Value::as_i64).filter(|n| *n > 0) {
        Some(n) => (n as usize).min(ctx * 3 / 4),
        None => (ctx / 4).max(MIN_REPLY_RESERVE).min(ctx / 2),
    }
}

/// `4096` → `4,096`.
pub fn thousands(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// Readable replacement for llama-server's "request exceeds the available context size" error.
pub fn friendly_error(message: &str, ctx: usize) -> Option<String> {
    let m = message.to_ascii_lowercase();
    let overflow = m.contains("exceeds the available context size")
        || m.contains("exceed_context_size")
        || (m.contains("context") && (m.contains("too long") || m.contains("exceed")));
    overflow.then(|| {
        format!(
            "This conversation no longer fits the model's {}-token context. Raise the context size in the model's \
             load settings, or set Context overflow to Truncate or Summarize in chat settings.",
            thousands(ctx)
        )
    })
}

fn text_parts(content: &Value) -> (usize, usize) {
    match content {
        Value::String(t) => (t.chars().count(), 0),
        Value::Array(parts) => parts.iter().fold((0, 0), |(chars, images), p| match p.get("text").and_then(Value::as_str) {
            Some(t) => (chars + t.chars().count(), images),
            None => (chars, images + 1),
        }),
        _ => (0, 0),
    }
}

/// Conservative token estimate of one message when the tokenizer is unavailable (~3 chars/token).
pub fn estimate(m: &Value) -> usize {
    let (mut chars, images) = text_parts(&m["content"]);
    if let Some(calls) = m.get("tool_calls") {
        chars += calls.to_string().len();
    }
    chars / 3 + MESSAGE_OVERHEAD + images * IMAGE_TOKENS
}

/// How many messages after the leading system messages to drop so the rest costs at most
/// `budget`. Only whole turns go (a user message up to the next one), so tool calls stay with their
/// results and the kept history still opens with a user message. The turn of the newest user
/// message, and anything after it (tool rounds, an assistant prefill), is never dropped: `None`
/// when it alone does not fit.
pub fn plan_drop(roles: &[&str], costs: &[usize], budget: usize) -> Option<usize> {
    let mut total: usize = costs.iter().sum();
    if total <= budget {
        return Some(0);
    }
    let start = roles.iter().take_while(|r| **r == "system").count();
    let last_user = roles.iter().rposition(|r| *r == "user").filter(|i| *i > start)?;
    for i in start..last_user {
        total -= costs[i];
        if roles[i + 1] == "user" && total <= budget {
            return Some(i + 1 - start);
        }
    }
    None
}

/// The next turn boundary after dropping `dropped` messages: the drop count that also removes the
/// following turn, if the newest user turn would survive it.
fn next_drop(roles: &[&str], dropped: usize) -> Option<usize> {
    let start = roles.iter().take_while(|r| **r == "system").count();
    let last_user = roles.iter().rposition(|r| *r == "user")?;
    (start + dropped + 1..=last_user).find(|&i| roles[i] == "user").map(|i| i - start)
}

/// Copy of a message with image parts replaced by a marker, counting them.
fn without_images(m: &Value, images: &mut usize) -> Value {
    let Some(parts) = m["content"].as_array() else { return m.clone() };
    let text: Vec<&str> = parts
        .iter()
        .filter_map(|p| match p.get("text").and_then(Value::as_str) {
            Some(t) => Some(t),
            None => {
                *images += 1;
                None
            }
        })
        .collect();
    let mut out = m.clone();
    out["content"] = Value::String(text.join("\n"));
    out
}

/// Exact prompt tokens of a request: chat template applied (`/apply-template`), then tokenized
/// (`/tokenize`). `None` when the server can't tell (another engine, a template error).
async fn count(s: &AppState, port: u16, messages: &[Value], tools: Option<&[Value]>) -> Option<usize> {
    let mut images = 0;
    let text_only: Vec<Value> = messages.iter().map(|m| without_images(m, &mut images)).collect();
    let mut body = json!({ "messages": text_only });
    if let Some(t) = tools.filter(|t| !t.is_empty()) {
        body["tools"] = json!(t);
    }
    let base = format!("http://127.0.0.1:{port}");
    let timeout = Duration::from_secs(15);
    let templated: Value = s.http.post(format!("{base}/apply-template")).json(&body).timeout(timeout).send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    let prompt = templated.get("prompt")?.as_str()?;
    let tokens: Value =
        s.http.post(format!("{base}/tokenize")).json(&json!({ "content": prompt })).timeout(timeout).send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    Some(tokens.get("tokens")?.as_array()?.len() + images * IMAGE_TOKENS)
}

/// Fits `messages` into the model's window per the chat's `context_strategy`, before a completion.
/// Returns a notice for the user when history was dropped or summarized, or an error message when
/// even the newest message does not fit. `tools` are the definitions sent with the request;
/// `chat_id` keys the cached summary.
pub async fn fit(
    s: &AppState,
    model: &ModelRow,
    port: u16,
    messages: &mut Vec<Value>,
    params: &Value,
    tools: Option<&[Value]>,
    chat_id: Option<&str>,
) -> Result<Option<String>, String> {
    let strategy = Strategy::from_params(params);
    if strategy == Strategy::Off {
        return Ok(None);
    }
    let ctx = model.load_ctx.max(512) as usize;
    let budget = ctx - reply_reserve(ctx, params);
    // Every text token is at least a byte, so a request this small fits without asking the tokenizer.
    let tools_bytes = tools.map_or(0, |t| t.iter().map(|d| d.to_string().len()).sum());
    let bytes: usize = messages.iter().map(|m| m.to_string().len() + 4 * MESSAGE_OVERHEAD).sum::<usize>() + tools_bytes;
    if bytes <= budget {
        return Ok(None);
    }

    let estimates: Vec<usize> = messages.iter().map(estimate).collect();
    let estimated: usize = estimates.iter().sum::<usize>() + tools_bytes / 3;
    let exact = count(s, port, messages, tools).await;
    let total = exact.unwrap_or(estimated);
    if total <= budget {
        return Ok(None);
    }
    // Spread the measured total over the messages in proportion to their estimates.
    let scale = total as f64 / estimated.max(1) as f64;
    let costs: Vec<usize> = estimates.iter().map(|e| (*e as f64 * scale).ceil() as usize).collect();
    let roles: Vec<String> = messages.iter().map(|m| m["role"].as_str().unwrap_or_default().to_string()).collect();
    let roles: Vec<&str> = roles.iter().map(String::as_str).collect();
    let start = roles.iter().take_while(|r| **r == "system").count();

    let summary_tokens = (ctx / 8).clamp(128, 600);
    let target = match strategy {
        Strategy::Summarize => budget.saturating_sub(summary_tokens + 32),
        _ => budget,
    };
    let too_long = |need: usize| {
        format!(
            "The latest message needs about {} tokens, but the {}-token context leaves {} for the prompt after reserving room \
             for the reply. Shorten it, lower Max tokens, or raise the context size in the model's load settings.",
            thousands(need),
            thousands(ctx),
            thousands(target)
        )
    };
    let latest = |costs: &[usize]| {
        let last_user = roles.iter().rposition(|r| *r == "user").unwrap_or(start);
        costs[..start].iter().sum::<usize>() + costs[last_user.max(start)..].iter().sum::<usize>()
    };
    let mut drop = plan_drop(&roles, &costs, target).ok_or_else(|| too_long(latest(&costs)))?;
    // The proportional costs are approximate: re-measure the kept request and drop further turns
    // while it is still over.
    if exact.is_some() {
        for _ in 0..4 {
            let kept: Vec<Value> = messages[..start].iter().chain(&messages[start + drop..]).cloned().collect();
            match count(s, port, &kept, tools).await {
                Some(n) if n > target => match next_drop(&roles, drop) {
                    Some(next) => drop = next,
                    None => return Err(too_long(n)),
                },
                _ => break,
            }
        }
    }
    if drop == 0 {
        return Ok(None);
    }

    let dropped: Vec<Value> = messages.drain(start..start + drop).collect();
    let ctx_label = thousands(ctx);
    if strategy == Strategy::Summarize {
        if let Some(summary) = summary_for(s, port, ctx, chat_id, &dropped, summary_tokens).await {
            append_system(messages, &format!("Summary of the earlier part of this conversation:\n{summary}"));
            return Ok(Some(format!("Older messages were summarized to fit the {ctx_label}-token context.")));
        }
        return Ok(Some(format!("Older messages could not be summarized, so they were left out to fit the {ctx_label}-token context.")));
    }
    Ok(Some(format!("Older messages were left out to fit the {ctx_label}-token context.")))
}

/// One transcript line per dropped message, each capped at `max_chars`.
fn transcript_lines(dropped: &[Value], max_chars: usize) -> Vec<String> {
    dropped
        .iter()
        .filter_map(|m| {
            let who = match m["role"].as_str()? {
                "user" => "User",
                "assistant" => "Assistant",
                "tool" => "Tool result",
                _ => return None,
            };
            let text = match &m["content"] {
                Value::String(t) => t.clone(),
                Value::Array(parts) => parts
                    .iter()
                    .map(|p| p.get("text").and_then(Value::as_str).unwrap_or("[image]"))
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => String::new(),
            };
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            let short: String = text.chars().take(max_chars).collect();
            let cut = if short.len() < text.len() { " …" } else { "" };
            Some(format!("{who}: {short}{cut}"))
        })
        .collect()
}

fn digest(lines: &[String]) -> String {
    let mut h = Sha256::new();
    for l in lines {
        h.update(l.as_bytes());
        h.update([0u8]);
    }
    hex::encode(h.finalize())
}

/// Groups lines into chunks of at most `max_chars` (a line longer than that is its own chunk).
fn chunks(lines: &[String], max_chars: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    for l in lines {
        if !cur.is_empty() && cur.len() + l.len() + 2 > max_chars {
            out.push(std::mem::take(&mut cur));
        }
        if !cur.is_empty() {
            cur.push_str("\n\n");
        }
        cur.push_str(l);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Summary of the dropped turns. The chat's cached summary is reused while it covers a prefix of
/// them and extended with only the newly dropped turns; long input is condensed chunk by chunk.
async fn summary_for(s: &AppState, port: u16, ctx: usize, chat_id: Option<&str>, dropped: &[Value], max_tokens: usize) -> Option<String> {
    // Room per summarization request: the window minus the previous summary, the reply, and the
    // instructions, at ~3 characters per token.
    let chunk_chars = ctx.saturating_sub(2 * max_tokens + 300).max(256) * 3;
    let lines = transcript_lines(dropped, chunk_chars);
    if lines.is_empty() {
        return None;
    }
    let cached = match chat_id {
        Some(id) => sqlx::query_as::<_, (i64, String, String)>("SELECT covered, covered_hash, summary FROM chat_summaries WHERE chat_id = ?")
            .bind(id)
            .fetch_optional(&s.db)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let (mut summary, from) = match cached {
        Some((covered, hash, text)) if (covered as usize) <= lines.len() && digest(&lines[..covered as usize]) == hash => {
            (Some(text), covered as usize)
        }
        _ => (None, 0),
    };
    if from == lines.len() {
        return summary;
    }
    for chunk in chunks(&lines[from..], chunk_chars) {
        summary = Some(summarize(s, port, summary.as_deref(), &chunk, max_tokens).await?);
    }
    let summary = summary?;
    if let Some(id) = chat_id {
        let saved = sqlx::query(
            "INSERT INTO chat_summaries (chat_id, covered, covered_hash, summary, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(chat_id) DO UPDATE SET covered = excluded.covered, covered_hash = excluded.covered_hash,
             summary = excluded.summary, updated_at = excluded.updated_at",
        )
        .bind(id)
        .bind(lines.len() as i64)
        .bind(digest(&lines))
        .bind(&summary)
        .bind(now())
        .execute(&s.db)
        .await;
        if let Err(e) = saved {
            tracing::warn!("failed to cache chat summary: {e}");
        }
    }
    Some(summary)
}

async fn summarize(s: &AppState, port: u16, previous: Option<&str>, transcript: &str, max_tokens: usize) -> Option<String> {
    let mut prompt = match previous {
        Some(p) => format!("Summary so far:\n{p}\n\nThe conversation continued:\n"),
        None => "Conversation:\n".to_string(),
    };
    prompt.push_str(transcript);
    prompt.push_str(
        "\n\nWrite a concise summary of the conversation above so an assistant can continue it. Keep names, facts, \
         decisions, numbers, code identifiers and open questions; skip pleasantries. At most 200 words, no preamble.",
    );
    let messages = vec![
        json!({ "role": "system", "content": "You condense conversations into brief, factual notes." }),
        json!({ "role": "user", "content": prompt }),
    ];
    let text = quick_completion(s, port, messages, max_tokens, Duration::from_secs(180)).await?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// Short non-streaming completion with thinking disabled; the reply text without reasoning.
pub(super) async fn quick_completion(s: &AppState, port: u16, messages: Vec<Value>, max_tokens: usize, timeout: Duration) -> Option<String> {
    let mut body = json!({
        "messages": messages,
        "stream": false,
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "chat_template_kwargs": { "enable_thinking": false },
    });
    s.runtime.name_model(port, &mut body).await;
    let resp: Value = s
        .http
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .json(&body)
        .timeout(timeout)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()?;
    let content = resp.pointer("/choices/0/message/content")?.as_str()?;
    Some(strip_think(content))
}

/// Removes `<think>…</think>` blocks, an unterminated trailing one, and reasoning whose opening tag
/// was part of the prompt (text before a lone `</think>`).
pub(super) fn strip_think(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find("<think>") {
        out.push_str(&rest[..i]);
        rest = match rest[i..].find("</think>") {
            Some(j) => &rest[i + j + "</think>".len()..],
            None => "",
        };
    }
    out.push_str(rest);
    match out.find("</think>") {
        Some(j) => out[j + "</think>".len()..].to_string(),
        None => out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_dropped_when_it_fits() {
        assert_eq!(plan_drop(&["system", "user", "assistant", "user"], &[10, 10, 10, 10], 40), Some(0));
    }

    #[test]
    fn oldest_whole_turns_are_dropped() {
        let roles = ["system", "user", "assistant", "user", "assistant", "user"];
        let costs = [5, 10, 10, 10, 10, 10];
        // 55 total; dropping the first turn (20) reaches 35.
        assert_eq!(plan_drop(&roles, &costs, 40), Some(2));
        assert_eq!(plan_drop(&roles, &costs, 25), Some(4));
    }

    #[test]
    fn tool_calls_stay_with_results() {
        let roles = ["system", "user", "assistant", "tool", "assistant", "user", "assistant", "user"];
        let costs = [5, 2, 2, 50, 2, 5, 5, 5];
        // Removing just the user + tool-call message would fit, but the tool result would be orphaned:
        // the whole turn (through the final assistant message) goes.
        assert_eq!(plan_drop(&roles, &costs, 72), Some(4));
        let kept: Vec<&str> = roles[..1].iter().chain(&roles[1 + 4..]).copied().collect();
        assert_eq!(kept, ["system", "user", "assistant", "user"]);
    }

    #[test]
    fn latest_user_turn_is_never_dropped() {
        let roles = ["system", "user", "assistant", "user", "assistant"];
        let costs = [5, 10, 10, 100, 20];
        // The newest turn includes the trailing assistant prefill (continue).
        assert_eq!(plan_drop(&roles, &costs, 125), Some(2));
        assert_eq!(plan_drop(&roles, &costs, 120), None);
        assert_eq!(plan_drop(&["user"], &[100], 50), None);
    }

    #[test]
    fn next_drop_moves_to_following_turn() {
        let roles = ["system", "user", "assistant", "user", "assistant", "user"];
        assert_eq!(next_drop(&roles, 0), Some(2));
        assert_eq!(next_drop(&roles, 2), Some(4));
        assert_eq!(next_drop(&roles, 4), None);
    }

    #[test]
    fn reserve_and_strategy() {
        assert_eq!(reply_reserve(4096, &json!({"max_tokens": -1})), 1024);
        assert_eq!(reply_reserve(1024, &json!({})), 512);
        assert_eq!(reply_reserve(4096, &json!({"max_tokens": 10000})), 3072);
        assert_eq!(Strategy::from_params(&json!({})), Strategy::Truncate);
        assert_eq!(Strategy::from_params(&json!({"context_strategy": "summarize"})), Strategy::Summarize);
        assert_eq!(thousands(4096), "4,096");
        assert_eq!(thousands(131072), "131,072");
        assert_eq!(thousands(512), "512");
    }

    #[test]
    fn overflow_errors_are_recognized() {
        let msg = "request (6009 tokens) exceeds the available context size (4096 tokens), try increasing it";
        assert!(friendly_error(msg, 4096).unwrap().contains("4,096-token context"));
        assert!(friendly_error("model not found", 4096).is_none());
    }

    #[test]
    fn think_blocks_are_stripped() {
        assert_eq!(strip_think("<think>hmm</think>\n\nRust Ownership"), "\n\nRust Ownership");
        assert_eq!(strip_think("reasoning</think>Title"), "Title");
        assert_eq!(strip_think("Title<think>unfinished"), "Title");
    }

    #[test]
    fn transcript_chunks_respect_size() {
        let lines = transcript_lines(
            &[json!({"role": "user", "content": "a".repeat(30)}), json!({"role": "assistant", "content": "b".repeat(30)})],
            20,
        );
        assert_eq!(lines[0], format!("User: {} …", "a".repeat(20)));
        assert_eq!(chunks(&lines, 40).len(), 2);
        assert_eq!(chunks(&lines, 100).len(), 1);
    }
}
