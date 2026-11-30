//! Chats, persistent history, and the streaming completion pipeline shared with compare.

use std::collections::HashMap;
use std::convert::Infallible;
use std::time::{Duration, Instant};

use axum::extract::{Path as UrlPath, Query, State};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::Json;
use futures::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::attachments::{self, AttachmentRef};
use crate::error::{ApiError, ApiResult};
use crate::models::{get_model, ModelRow};
use crate::state::{new_id, now, AppState, Shared};
use crate::tools::{self, ToolTrace};

pub mod actions;
mod context;
mod title;
pub(crate) mod tool_policy;

const NEW_CHAT_TITLE: &str = "New chat";

pub fn default_params() -> Value {
    json!({"temperature":0.7,"top_p":0.95,"top_k":40,"min_p":0.05,"repeat_penalty":1.1,"max_tokens":-1,"context_strategy":"truncate"})
}

/// Overlays Ollama `params` layer values onto the defaults.
fn params_from_ollama(ollama: &Value) -> Value {
    let mut p = default_params();
    let (Some(obj), Some(src)) = (p.as_object_mut(), ollama.as_object()) else { return p };
    for key in ["temperature", "top_p", "top_k", "min_p", "repeat_penalty", "stop"] {
        if let Some(v) = src.get(key) {
            obj.insert(key.into(), v.clone());
        }
    }
    if let Some(n) = src.get("num_predict").and_then(Value::as_i64) {
        obj.insert("max_tokens".into(), json!(n));
    }
    p
}

// ---------- rows ----------

#[derive(sqlx::FromRow)]
struct ChatRow {
    id: String,
    title: String,
    model_id: Option<String>,
    system_prompt: String,
    params_json: String,
    created_at: String,
    updated_at: String,
    pinned: bool,
    folder_id: Option<String>,
}

#[derive(Serialize)]
pub struct Chat {
    id: String,
    title: String,
    model_id: Option<String>,
    system_prompt: String,
    params: Value,
    created_at: String,
    updated_at: String,
    pinned: bool,
    folder_id: Option<String>,
}

impl From<ChatRow> for Chat {
    fn from(r: ChatRow) -> Self {
        Chat {
            id: r.id,
            title: r.title,
            model_id: r.model_id,
            system_prompt: r.system_prompt,
            params: serde_json::from_str(&r.params_json).unwrap_or_else(|_| default_params()),
            created_at: r.created_at,
            updated_at: r.updated_at,
            pinned: r.pinned,
            folder_id: r.folder_id,
        }
    }
}

#[derive(sqlx::FromRow)]
struct MessageRow {
    id: String,
    chat_id: String,
    role: String,
    content: String,
    reasoning: Option<String>,
    attachments_json: String,
    stats_json: Option<String>,
    tools_json: Option<String>,
    created_at: String,
}

#[derive(Serialize)]
pub struct Message {
    id: String,
    chat_id: String,
    role: String,
    content: String,
    reasoning: Option<String>,
    attachments: Vec<AttachmentRef>,
    stats: Option<Value>,
    /// Tools the model used while writing this reply.
    tools: Vec<ToolTrace>,
    created_at: String,
}

impl From<MessageRow> for Message {
    fn from(r: MessageRow) -> Self {
        Message {
            id: r.id,
            chat_id: r.chat_id,
            role: r.role,
            content: r.content,
            reasoning: r.reasoning,
            attachments: serde_json::from_str(&r.attachments_json).unwrap_or_default(),
            stats: r.stats_json.and_then(|s| serde_json::from_str(&s).ok()),
            tools: r.tools_json.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default(),
            created_at: r.created_at,
        }
    }
}

const CHAT_SELECT: &str =
    "SELECT id, title, model_id, system_prompt, params_json, created_at, updated_at, pinned, folder_id FROM chats";
const MSG_SELECT: &str =
    "SELECT id, chat_id, role, content, reasoning, attachments_json, stats_json, tools_json, created_at FROM messages";

async fn get_chat(s: &AppState, id: &str) -> ApiResult<ChatRow> {
    sqlx::query_as::<_, ChatRow>(&format!("{CHAT_SELECT} WHERE id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("chat"))
}

async fn chat_messages(s: &AppState, chat_id: &str) -> ApiResult<Vec<MessageRow>> {
    Ok(sqlx::query_as::<_, MessageRow>(&format!("{MSG_SELECT} WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC"))
        .bind(chat_id)
        .fetch_all(&s.db)
        .await?)
}

// ---------- chat CRUD ----------

pub async fn list_chats(State(s): State<Shared>) -> ApiResult<Json<Vec<Chat>>> {
    let rows = sqlx::query_as::<_, ChatRow>(&format!("{CHAT_SELECT} ORDER BY updated_at DESC")).fetch_all(&s.db).await?;
    Ok(Json(rows.into_iter().map(Chat::from).collect()))
}

#[derive(Deserialize)]
pub struct CreateChatReq {
    model_id: Option<String>,
}

pub async fn create_chat(State(s): State<Shared>, Json(req): Json<CreateChatReq>) -> ApiResult<Json<Chat>> {
    let params = match &req.model_id {
        Some(mid) => {
            let m = get_model(&s, mid).await?;
            m.ollama_params().map(|p| params_from_ollama(&p)).unwrap_or_else(default_params)
        }
        None => default_params(),
    };
    let id = new_id();
    let ts = now();
    sqlx::query(
        "INSERT INTO chats (id, title, model_id, system_prompt, params_json, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)",
    )
    .bind(&id)
    .bind(NEW_CHAT_TITLE)
    .bind(&req.model_id)
    .bind(params.to_string())
    .bind(&ts)
    .bind(&ts)
    .execute(&s.db)
    .await?;
    Ok(Json(get_chat(&s, &id).await?.into()))
}

#[derive(Deserialize)]
pub struct UpdateChatReq {
    title: Option<String>,
    /// `null` clears the model, a string sets it, absent leaves it.
    #[serde(default, deserialize_with = "explicit_option")]
    model_id: Option<Option<String>>,
    system_prompt: Option<String>,
    params: Option<Value>,
    pinned: Option<bool>,
    /// `null` moves the chat out of its folder.
    #[serde(default, deserialize_with = "explicit_option")]
    folder_id: Option<Option<String>>,
}

fn explicit_option<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?))
}

pub async fn update_chat(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<UpdateChatReq>,
) -> ApiResult<Json<Chat>> {
    // Organizing (pin/move) doesn't reorder the chat list.
    let touched = req.title.is_some() || req.model_id.is_some() || req.system_prompt.is_some() || req.params.is_some();
    let chat = get_chat(&s, &id).await?;
    let model_id = match req.model_id {
        Some(Some(mid)) => {
            get_model(&s, &mid).await?;
            Some(mid)
        }
        Some(None) => None,
        None => chat.model_id,
    };
    let params = match req.params {
        Some(Value::Object(p)) => Value::Object(p).to_string(),
        Some(_) => return Err(ApiError::bad_request("invalid_params", "params must be an object")),
        None => chat.params_json,
    };
    let folder_id = match req.folder_id {
        Some(Some(fid)) => {
            crate::folders::ensure_folder(&s, &fid).await?;
            Some(fid)
        }
        Some(None) => None,
        None => chat.folder_id,
    };
    let title = req.title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).unwrap_or(chat.title);
    sqlx::query(
        "UPDATE chats SET title = ?, model_id = ?, system_prompt = ?, params_json = ?, pinned = ?, folder_id = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(title)
    .bind(model_id)
    .bind(req.system_prompt.unwrap_or(chat.system_prompt))
    .bind(params)
    .bind(req.pinned.unwrap_or(chat.pinned))
    .bind(folder_id)
    .bind(if touched { now() } else { chat.updated_at })
    .bind(&id)
    .execute(&s.db)
    .await?;
    Ok(Json(get_chat(&s, &id).await?.into()))
}

pub async fn delete_chat(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    let r = sqlx::query("DELETE FROM chats WHERE id = ?").bind(&id).execute(&s.db).await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("chat"));
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn list_messages(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Vec<Message>>> {
    wait_partial_save(&s, &id).await;
    get_chat(&s, &id).await?;
    Ok(Json(chat_messages(&s, &id).await?.into_iter().map(Message::from).collect()))
}

#[derive(Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    q: String,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct SearchHit {
    chat_id: String,
    title: String,
    snippet: String,
    updated_at: String,
}

/// Turns free text into a safe FTS5 query: every word quoted, prefix-matched, AND-ed.
fn fts_query(q: &str) -> Option<String> {
    let terms: Vec<String> = q
        .split_whitespace()
        .map(|w| w.replace('"', ""))
        .filter(|w| !w.is_empty())
        .map(|w| format!("\"{w}\"*"))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

pub async fn search_chats(State(s): State<Shared>, Query(q): Query<SearchQuery>) -> ApiResult<Json<Vec<SearchHit>>> {
    let Some(fts) = fts_query(&q.q) else { return Ok(Json(vec![])) };
    let hits = sqlx::query_as::<_, SearchHit>(
        "SELECT c.id AS chat_id, c.title AS title, c.updated_at AS updated_at,
                snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet
         FROM messages_fts JOIN chats c ON c.id = messages_fts.chat_id
         WHERE messages_fts MATCH ? ORDER BY rank LIMIT 200",
    )
    .bind(&fts)
    .fetch_all(&s.db)
    .await?;
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<SearchHit> = hits.into_iter().filter(|h| seen.insert(h.chat_id.clone())).collect();

    // Also match chat titles.
    let like = format!("%{}%", q.q.trim().replace('%', "\\%").replace('_', "\\_"));
    let titled = sqlx::query_as::<_, SearchHit>(
        "SELECT id AS chat_id, title, updated_at, '' AS snippet FROM chats WHERE title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 50",
    )
    .bind(like)
    .fetch_all(&s.db)
    .await?;
    out.extend(titled.into_iter().filter(|h| seen.insert(h.chat_id.clone())));
    out.truncate(50);
    Ok(Json(out))
}

// ---------- streaming ----------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Stats {
    pub tokens: u64,
    pub tokens_per_sec: f64,
    pub ttft_ms: u64,
    /// Prompt tokens of the request; absent on replies saved before it was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatEvent {
    Status { state: &'static str },
    Delta { content: String },
    Reasoning { content: String },
    /// The model asked for a tool; its result follows as `ToolResult` with the same id.
    ToolCall { id: String, name: String, arguments: Value },
    ToolResult { tool: ToolTrace },
    /// Non-fatal information about the run (e.g. a requested tool is unavailable).
    Notice { message: String },
    /// A tool call waits for the user's decision (`POST /api/tool-approvals/{id}`); `call_id` is the
    /// announced `ToolCall`, `kind` is `web` | `browser` | `mcp` | `workspace`, `server` the MCP
    /// server name, `workspace` the folder for workspace tools.
    ToolApproval {
        id: String,
        call_id: String,
        name: String,
        arguments: Value,
        server: Option<String>,
        kind: &'static str,
        workspace: Option<String>,
    },
    Done { message_id: Option<String>, stats: Stats },
    Error { message: String },
}

/// Tool-calling rounds before the model must answer without tools (unless the chat sets
/// `max_tool_calls`).
const MAX_TOOL_ROUNDS: usize = 6;
/// Tool-calling rounds when a workspace is active (coding tasks take many steps).
const AGENT_TOOL_ROUNDS: usize = 40;

/// Maps chat params to OpenAI / llama.cpp request fields.
fn completion_body(messages: Vec<Value>, params: &Value) -> Value {
    let mut body = json!({
        "messages": messages,
        "stream": true,
        "stream_options": { "include_usage": true },
    });
    let obj = body.as_object_mut().unwrap();
    if let Some(p) = params.as_object() {
        for key in ["temperature", "top_p", "top_k", "min_p", "repeat_penalty", "stop", "seed"] {
            if let Some(v) = p.get(key).filter(|v| !v.is_null()) {
                obj.insert(key.into(), v.clone());
            }
        }
        // mlx_lm.server reads `repetition_penalty`; llama-server ignores it.
        if let Some(v) = p.get("repeat_penalty").filter(|v| !v.is_null()) {
            obj.insert("repetition_penalty".into(), v.clone());
        }
        if let Some(n) = p.get("max_tokens").and_then(Value::as_i64).filter(|n| *n > 0) {
            obj.insert("max_tokens".into(), json!(n));
        }
    }
    body
}

/// Text of the newest user message (string content or the text parts of multimodal content).
fn last_user_text(messages: &[Value]) -> String {
    let Some(m) = messages.iter().rev().find(|m| m["role"] == "user") else { return String::new() };
    match &m["content"] {
        Value::String(t) => t.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// Adds `text` to the system message, creating one at the start if needed.
fn append_system(messages: &mut Vec<Value>, text: &str) {
    match messages.first_mut().filter(|m| m["role"] == "system") {
        Some(sys) => {
            let prev = sys["content"].as_str().unwrap_or_default().to_string();
            sys["content"] = Value::String(format!("{prev}\n\n{text}"));
        }
        None => messages.insert(0, json!({ "role": "system", "content": text })),
    }
}

/// Keeps the request under `budget` characters by shortening the oldest tool outputs first.
fn compact_tool_outputs(messages: &mut [Value], budget: usize) {
    const KEEP: usize = 600;
    let size = |ms: &[Value]| ms.iter().map(|m| m.to_string().len()).sum::<usize>();
    let mut total = size(messages);
    for m in messages.iter_mut().filter(|m| m["role"] == "tool") {
        if total <= budget {
            break;
        }
        let text = m["content"].as_str().unwrap_or_default();
        if text.chars().count() > KEEP + 40 {
            let before = text.len();
            let short: String = text.chars().take(KEEP).collect();
            m["content"] = Value::String(format!("{short}\n…[older tool output shortened to fit the context]"));
            total = (total + m["content"].as_str().unwrap_or_default().len()).saturating_sub(before);
        }
    }
}

/// Whether the loaded model's chat template supports tool calls (llama-server `/props`).
async fn supports_tools(s: &AppState, port: u16) -> bool {
    let props = s.http.get(format!("http://127.0.0.1:{port}/props")).timeout(Duration::from_secs(5)).send().await;
    match props {
        Ok(r) => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.pointer("/chat_template_caps/supports_tool_calls").and_then(Value::as_bool))
            .unwrap_or(true),
        Err(_) => true,
    }
}

#[derive(Default)]
struct PendingCall {
    id: String,
    name: String,
    arguments: String,
}

/// Chat-pipeline extras of a completion: the chat (keys its cached context summary) and whether the
/// request continues its final assistant message (prefill) rather than answering.
#[derive(Default)]
struct RunOpts {
    chat_id: Option<String>,
    continuing: bool,
}

/// Runs the chat harness for a stateless request (compare, quick ask); see `run_completion`.
pub fn stream_completion(
    s: Shared,
    model: ModelRow,
    messages: Vec<Value>,
    params: Value,
) -> impl Stream<Item = ChatEvent> + Send {
    run_completion(s, model, messages, params, RunOpts::default())
}

/// Ensures the model is loaded and runs the chat harness: fits the history into the context window,
/// streams `/v1/chat/completions`, executes the tool calls the model makes (web search, page fetch,
/// rly browser, MCP tools, workspace files and commands) and feeds results back until it answers.
/// Dropping the stream drops the upstream request, which stops generation.
fn run_completion(
    s: Shared,
    model: ModelRow,
    messages: Vec<Value>,
    params: Value,
    opts: RunOpts,
) -> impl Stream<Item = ChatEvent> + Send {
    async_stream::stream! {
        let mut messages = messages;
        let spec = model.load_spec();
        let ready = matches!(s.runtime.state_of(&model.id).await, Some(("ready", _)));
        if !ready {
            yield ChatEvent::Status { state: "loading" };
        }
        // Held until the stream ends or is dropped, so the model is never idle-unloaded mid-reply.
        let (port, _lease) = match s.runtime.acquire(&s, &spec).await {
            Ok(p) => p,
            Err(e) => {
                yield ChatEvent::Error { message: format!("This model could not be loaded: {}", e.message) };
                return;
            }
        };
        if !ready {
            yield ChatEvent::Status { state: "ready" };
        }

        let ctx = model.load_ctx.max(512) as usize;
        // ~4 characters per token: tool outputs get about a quarter of the window each, and the
        // whole request is kept under ~75% of it.
        let cap = ctx.clamp(2000, 12000);
        let budget = ctx * 3;
        let mut next_source = 1usize;
        let collections = if opts.continuing { Vec::new() } else { crate::knowledge::chat_collections(&params) };
        if !collections.is_empty() {
            let query = crate::knowledge::chat_query(&last_user_text(&messages));
            yield ChatEvent::ToolCall { id: "knowledge".into(), name: "knowledge_search".into(), arguments: json!({ "query": query }) };
            let found = crate::knowledge::retrieve_for_chat(&s, &collections, &query, ctx, &mut next_source).await;
            yield ChatEvent::ToolResult { tool: found.trace };
            if let Some(context) = found.context {
                append_system(&mut messages, &context);
            }
        }

        // A continuation only extends the reply's text: no tools.
        let (tools, notices) = tools::toolset(
            &s,
            if opts.continuing { &Value::Null } else { &params },
            if opts.continuing { None } else { opts.chat_id.as_deref() },
        )
        .await;
        for message in notices {
            yield ChatEvent::Notice { message };
        }
        let mut native = false;
        if !tools.is_empty() && !opts.continuing {
            native = if model.format == "mlx" {
                crate::mlx::template_supports_tools(std::path::Path::new(&model.primary_path))
            } else {
                supports_tools(&s, port).await
            };
            if native {
                append_system(&mut messages, &tools::preamble(&tools));
            } else {
                if tools.has_browser() {
                    yield ChatEvent::Notice {
                        message: format!("{} cannot call tools, so the browser is unavailable. Qwen3 or Llama 3.x models can.", model.display_name),
                    };
                }
                if tools.has_mcp() {
                    yield ChatEvent::Notice {
                        message: format!("{} cannot call tools, so MCP server tools are unavailable. Qwen3 or Llama 3.x models can.", model.display_name),
                    };
                }
                if tools.has_workspace() {
                    yield ChatEvent::Notice {
                        message: format!("{} cannot call tools, so the workspace is unavailable. Qwen3 or Llama 3.x models can.", model.display_name),
                    };
                }
                if tools.web {
                    // No tool calling: search the user's question up front and give the results as context.
                    let query: String = last_user_text(&messages).chars().take(300).collect();
                    if !query.trim().is_empty() {
                        let args = json!({ "query": query.trim() });
                        yield ChatEvent::ToolCall { id: "presearch".into(), name: "web_search".into(), arguments: args.clone() };
                        let out = tools::search_outcome(&s, "presearch", &args, query.trim(), 5, &mut next_source, cap).await;
                        yield ChatEvent::ToolResult { tool: out.trace.clone() };
                        if out.trace.ok {
                            append_system(&mut messages, &format!(
                                "{}Web results for the user's latest message are below. Answer from them, cite them inline as [1], [2] \
                                 using the result numbers, and never invent URLs.\n\n{}",
                                tools::today_line(),
                                out.model_text
                            ));
                        }
                    }
                }
            }
        }

        if !native {
            strip_tool_history(&mut messages);
        }
        // Session notes ride in the system message, which context fitting never drops.
        if let Some(chat_id) = opts.chat_id.as_deref().filter(|_| crate::notes::enabled(&params)) {
            match crate::notes::list(&s, chat_id).await {
                Ok(notes) => {
                    if let Some(block) = crate::notes::render(&notes, native && tools.has_notes()) {
                        append_system(&mut messages, &block);
                    }
                }
                Err(e) => yield ChatEvent::Notice { message: format!("Session notes could not be loaded: {}", e.message) },
            }
        }
        let fitted = context::fit(&s, &model, port, &mut messages, &params, native.then_some(tools.defs.as_slice()), opts.chat_id.as_deref()).await;
        match fitted {
            Ok(Some(message)) => {
                yield ChatEvent::Notice { message };
            }
            Ok(None) => {}
            Err(message) => {
                yield ChatEvent::Error { message };
                return;
            }
        }

        let started = Instant::now();
        let mut ttft: Option<Duration> = None;
        let mut total_tokens = 0u64;
        let mut timing_tps: Option<f64> = None;
        let mut prompt_tokens: Option<u64> = None;
        let mut last_round_start = started;
        let mut last_round_tokens = 0u64;

        let policy = tool_policy::ToolPolicy::from_params(&params);
        let offered: Vec<&str> = tools.names();
        // A call cap also caps rounds: every tool round makes at least one call.
        let max_rounds = policy.max_calls.unwrap_or(if tools.has_workspace() { AGENT_TOOL_ROUNDS } else { MAX_TOOL_ROUNDS });
        let mut calls_left = policy.max_calls.unwrap_or(usize::MAX);
        let mut limit_hit = false;
        let mut nudges = 0usize;
        // Results of read-only calls this reply, by name + canonical arguments (`tool_dedupe`).
        let mut seen: std::collections::HashMap<String, tools::ToolOutcome> = std::collections::HashMap::new();
        for round in 0..=max_rounds {
            let offer_tools = native && round < max_rounds && calls_left > 0;
            compact_tool_outputs(&mut messages, budget);
            let mut body = completion_body(messages.clone(), &params);
            if offer_tools {
                body["tools"] = json!(tools.defs);
            }
            s.runtime.name_model(port, &mut body).await;
            last_round_start = Instant::now();
            let resp = s.http.post(format!("http://127.0.0.1:{port}/v1/chat/completions")).json(&body).send().await;
            let resp = match resp {
                Ok(r) if r.status().is_success() => r,
                Ok(r) => {
                    let status = r.status();
                    let text = r.text().await.unwrap_or_default();
                    let msg = serde_json::from_str::<Value>(&text)
                        .ok()
                        .and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(String::from))
                        .unwrap_or(text);
                    let message = context::friendly_error(&msg, ctx).unwrap_or_else(|| format!("llama-server returned {status}: {msg}"));
                    yield ChatEvent::Error { message };
                    return;
                }
                Err(e) => {
                    yield ChatEvent::Error { message: format!("request to llama-server failed: {e}") };
                    return;
                }
            };

            let mut deltas = 0u64;
            let mut finish: Option<String> = None;
            let mut usage_tokens: Option<u64> = None;
            let mut round_content = String::new();
            let mut calls: Vec<PendingCall> = Vec::new();
            let mut buf: Vec<u8> = Vec::new();
            let mut body_stream = resp.bytes_stream();
            'outer: while let Some(chunk) = body_stream.next().await {
                let chunk = match chunk {
                    Ok(c) => c,
                    Err(e) => {
                        yield ChatEvent::Error { message: format!("stream interrupted: {e}") };
                        return;
                    }
                };
                buf.extend_from_slice(&chunk);
                while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = buf.drain(..=pos).collect();
                    let line = String::from_utf8_lossy(&line);
                    let Some(data) = line.trim().strip_prefix("data:") else { continue };
                    let data = data.trim();
                    if data == "[DONE]" {
                        break 'outer;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
                    if let Some(msg) = v.pointer("/error/message").and_then(Value::as_str) {
                        yield ChatEvent::Error { message: context::friendly_error(msg, ctx).unwrap_or_else(|| msg.to_string()) };
                        return;
                    }
                    if let Some(n) = v.pointer("/usage/completion_tokens").and_then(Value::as_u64) {
                        usage_tokens = Some(n);
                    }
                    if let Some(n) = v.pointer("/usage/prompt_tokens").and_then(Value::as_u64) {
                        prompt_tokens = Some(n);
                    }
                    if let Some(t) = v.pointer("/timings/predicted_per_second").and_then(Value::as_f64) {
                        timing_tps = Some(t);
                    }
                    if let Some(f) = v.pointer("/choices/0/finish_reason").and_then(Value::as_str) {
                        finish = Some(f.to_string());
                    }
                    let delta = v.pointer("/choices/0/delta");
                    // llama-server streams `reasoning_content`, mlx_lm.server `reasoning`.
                    let reasoning = delta.and_then(|d| d.get("reasoning_content").or_else(|| d.get("reasoning")));
                    if let Some(r) = reasoning.and_then(Value::as_str).filter(|r| !r.is_empty()) {
                        ttft.get_or_insert_with(|| started.elapsed());
                        deltas += 1;
                        yield ChatEvent::Reasoning { content: r.to_string() };
                    }
                    if let Some(c) = delta.and_then(|d| d.get("content")).and_then(Value::as_str).filter(|c| !c.is_empty()) {
                        ttft.get_or_insert_with(|| started.elapsed());
                        deltas += 1;
                        round_content.push_str(c);
                        yield ChatEvent::Delta { content: c.to_string() };
                    }
                    for tc in delta.and_then(|d| d.get("tool_calls")).and_then(Value::as_array).into_iter().flatten() {
                        ttft.get_or_insert_with(|| started.elapsed());
                        deltas += 1;
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(calls.len().saturating_sub(1) as u64) as usize;
                        while calls.len() <= idx {
                            calls.push(PendingCall::default());
                        }
                        let call = &mut calls[idx];
                        if let Some(id) = tc.get("id").and_then(Value::as_str) {
                            call.id = id.to_string();
                        }
                        if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                            call.name.push_str(name);
                        }
                        if let Some(args) = tc.pointer("/function/arguments").and_then(Value::as_str) {
                            call.arguments.push_str(args);
                        }
                    }
                }
            }
            let round_tokens = usage_tokens.unwrap_or(deltas);
            total_tokens += round_tokens;
            last_round_tokens = round_tokens;

            calls.retain(|c| !c.name.is_empty());
            // `tool_heal`: calls the model wrote as `<tool_call>` text instead of emitting them.
            if calls.is_empty() && offer_tools && policy.heal {
                if let Some((found, rest)) = tool_policy::calls_in_text(&round_content, &offered) {
                    calls = found.into_iter().map(|(name, arguments)| PendingCall { id: String::new(), name, arguments }).collect();
                    round_content = rest;
                }
            }
            if calls.is_empty() {
                // `tool_nudge`: a round that stalled (nothing after tool results, or an announced
                // call never made) gets one more go; cut-off replies (`length`) are left alone.
                let after_tool = messages.last().is_some_and(|m| m["role"] == "tool");
                let nudge = (offer_tools && policy.nudge && nudges < tool_policy::MAX_NUDGES && finish.as_deref() != Some("length"))
                    .then(|| tool_policy::nudge_for(&round_content, after_tool))
                    .flatten();
                if let Some(text) = nudge {
                    nudges += 1;
                    if !round_content.trim().is_empty() {
                        messages.push(json!({ "role": "assistant", "content": round_content }));
                    }
                    messages.push(json!({ "role": "user", "content": text }));
                    continue;
                }
                break;
            }
            if !offer_tools {
                break;
            }
            let mut parsed = Vec::with_capacity(calls.len());
            for (i, c) in calls.iter_mut().enumerate() {
                if c.id.is_empty() {
                    c.id = format!("call_{round}_{i}");
                }
                if policy.heal {
                    if let Some(name) = tool_policy::heal_name(&c.name, &offered) {
                        c.name = name;
                    }
                }
                let args = tool_policy::parse_arguments(&c.arguments, policy.heal);
                // The history carries the (repaired) JSON the tool actually ran with.
                if let Ok(v) = &args {
                    c.arguments = v.to_string();
                }
                parsed.push(args);
            }
            messages.push(json!({
                "role": "assistant",
                "content": round_content,
                "tool_calls": calls.iter().map(|c| json!({
                    "id": c.id,
                    "type": "function",
                    "function": { "name": c.name, "arguments": if c.arguments.trim().is_empty() { "{}" } else { c.arguments.as_str() } }
                })).collect::<Vec<_>>()
            }));
            for (c, args) in calls.iter().zip(parsed) {
                let outcome = match args {
                    Ok(args) if calls_left == 0 => {
                        limit_hit = true;
                        yield ChatEvent::ToolCall { id: c.id.clone(), name: c.name.clone(), arguments: args.clone() };
                        let n = policy.max_calls.unwrap_or_default();
                        let mut out = tools::failed(&c.id, &c.name, &args, format!("not run: limit of {n} tool calls per message reached"));
                        out.model_text = format!("Not run: the limit of {n} tool calls for this message was reached. Answer with the information you already have.");
                        out
                    }
                    Ok(args) => {
                        calls_left -= 1;
                        yield ChatEvent::ToolCall { id: c.id.clone(), name: c.name.clone(), arguments: args.clone() };
                        let key = format!("{}\u{0}{}", c.name, args);
                        let repeat = if policy.dedupe { seen.get(&key).cloned() } else { None };
                        match repeat {
                            Some(mut out) => {
                                out.trace.id = c.id.clone();
                                out.trace.summary = format!("{} · repeated call, reused result", out.trace.summary);
                                out.model_text = format!(
                                    "This exact call was already made in this reply; its result is repeated below. Do not make it again.\n\n{}",
                                    out.model_text
                                );
                                out
                            }
                            None => {
                                let verdict = match tools.approval(&s, &c.id, &c.name).await {
                                    Some(req) => {
                                        yield ChatEvent::ToolApproval {
                                            id: req.id.clone(),
                                            call_id: c.id.clone(),
                                            name: c.name.clone(),
                                            arguments: args.clone(),
                                            server: req.server(),
                                            kind: req.kind(),
                                            workspace: req.workspace(),
                                        };
                                        req.wait().await
                                    }
                                    None => crate::approvals::Verdict::Approved,
                                };
                                match verdict {
                                    crate::approvals::Verdict::Approved => {
                                        let run = tools::execute(&s, &tools, &c.id, &c.name, &args, &mut next_source, cap);
                                        let out = match policy.timeout {
                                            // Dropping the call on timeout stops it (commands are killed with their process group).
                                            Some(limit) => match tokio::time::timeout(limit, run).await {
                                                Ok(out) => out,
                                                Err(_) => tools::failed(&c.id, &c.name, &args, format!("timed out after {}", tool_policy::human_duration(limit))),
                                            },
                                            None => run.await,
                                        };
                                        if tools.changes_state(&c.name) {
                                            seen.clear();
                                        } else if policy.dedupe && out.trace.ok && tools.is_read_only(&c.name) {
                                            seen.insert(key, out.clone());
                                        }
                                        out
                                    }
                                    crate::approvals::Verdict::Declined => tools::declined(&c.id, &c.name, &args, false),
                                    crate::approvals::Verdict::TimedOut => tools::declined(&c.id, &c.name, &args, true),
                                }
                            }
                        }
                    }
                    Err(e) => {
                        let raw = Value::String(c.arguments.clone());
                        yield ChatEvent::ToolCall { id: c.id.clone(), name: c.name.clone(), arguments: raw.clone() };
                        tools::ToolOutcome {
                            model_text: format!("Error: the arguments were not valid JSON ({e}). Call the tool again with a JSON object."),
                            trace: tools::ToolTrace {
                                id: c.id.clone(),
                                name: c.name.clone(),
                                arguments: raw.clone(),
                                ok: false,
                                summary: "invalid JSON arguments".into(),
                                sources: vec![],
                                preview: String::new(),
                            },
                        }
                    }
                };
                yield ChatEvent::ToolResult { tool: outcome.trace };
                messages.push(json!({ "role": "tool", "tool_call_id": c.id, "content": outcome.model_text }));
            }
        }
        if limit_hit {
            let n = policy.max_calls.unwrap_or_default();
            yield ChatEvent::Notice { message: format!("Reached the limit of {n} tool calls for this message (chat settings → Tools).") };
        }

        s.runtime.touch(&model.id).await;
        let ttft = ttft.unwrap_or_default();
        let gen_secs = last_round_start.elapsed().as_secs_f64();
        let tokens_per_sec = timing_tps.unwrap_or(if gen_secs > 0.0 { last_round_tokens as f64 / gen_secs } else { 0.0 });
        let tokens_per_sec = (tokens_per_sec * 10.0).round() / 10.0;
        yield ChatEvent::Done {
            message_id: None,
            stats: Stats { tokens: total_tokens, tokens_per_sec, ttft_ms: ttft.as_millis() as u64, prompt_tokens },
        };
    }
}

fn sse(stream: impl Stream<Item = ChatEvent> + Send + 'static) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let events = stream.map(|ev| Ok(SseEvent::default().data(serde_json::to_string(&ev).unwrap_or_default())));
    Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}

/// Persists the assistant reply; if the stream is dropped (client disconnect) the partial reply is saved.
struct ReplyGuard {
    s: Shared,
    chat_id: String,
    content: String,
    reasoning: String,
    tools: Vec<ToolTrace>,
    /// Assistant message this reply continues (appended to instead of inserting a new one).
    append_to: Option<String>,
    saved: bool,
}

impl ReplyGuard {
    async fn save(&mut self, stats: Option<&Stats>) -> Option<String> {
        self.saved = true;
        if self.content.is_empty() && self.reasoning.is_empty() && self.tools.is_empty() {
            return None;
        }
        let id = self.append_to.clone().unwrap_or_else(new_id);
        let r = actions::store_reply(
            &self.s,
            self.append_to.is_some(),
            &id,
            &self.chat_id,
            std::mem::take(&mut self.content),
            std::mem::take(&mut self.reasoning),
            std::mem::take(&mut self.tools),
            stats.cloned(),
        )
        .await;
        match r {
            Ok(()) => Some(id),
            Err(e) => {
                tracing::error!("failed to save assistant message: {e}");
                None
            }
        }
    }
}

impl Drop for ReplyGuard {
    fn drop(&mut self) {
        if self.saved || (self.content.is_empty() && self.reasoning.is_empty() && self.tools.is_empty()) {
            return;
        }
        let (s, chat_id) = (self.s.clone(), self.chat_id.clone());
        let (content, reasoning) = (std::mem::take(&mut self.content), std::mem::take(&mut self.reasoning));
        let tools = std::mem::take(&mut self.tools);
        let append_to = self.append_to.clone();
        // Readers of this chat (message list, send, regenerate) wait for this save, so a client that
        // aborts and immediately refetches or regenerates sees the partial reply.
        let (done_tx, done_rx) = tokio::sync::watch::channel(false);
        s.partial_saves.lock().unwrap().insert(chat_id.clone(), done_rx.clone());
        tokio::spawn(async move {
            let id = append_to.clone().unwrap_or_else(new_id);
            if let Err(e) = actions::store_reply(&s, append_to.is_some(), &id, &chat_id, content, reasoning, tools, None).await {
                tracing::error!("failed to save partial assistant message: {e}");
            }
            let _ = done_tx.send(true);
            let mut saves = s.partial_saves.lock().unwrap();
            if saves.get(&chat_id).is_some_and(|rx| rx.same_channel(&done_rx)) {
                saves.remove(&chat_id);
            }
        });
    }
}

/// Waits (briefly) for an in-flight partial-reply save of this chat to land.
async fn wait_partial_save(s: &AppState, chat_id: &str) {
    let rx = s.partial_saves.lock().unwrap().get(chat_id).cloned();
    if let Some(mut rx) = rx {
        let _ = tokio::time::timeout(Duration::from_secs(3), rx.wait_for(|done| *done)).await;
    }
}

async fn insert_assistant(
    s: &AppState,
    id: &str,
    chat_id: &str,
    content: String,
    reasoning: String,
    tools: Vec<ToolTrace>,
    stats: Option<Stats>,
) -> ApiResult<()> {
    let ts = now();
    sqlx::query(
        "INSERT INTO messages (id, chat_id, role, content, reasoning, attachments_json, stats_json, tools_json, created_at)
         VALUES (?, ?, 'assistant', ?, ?, '[]', ?, ?, ?)",
    )
    .bind(id)
    .bind(chat_id)
    .bind(content)
    .bind(Some(reasoning).filter(|r| !r.is_empty()))
    .bind(stats.map(|s| serde_json::to_string(&s).unwrap_or_default()))
    .bind(if tools.is_empty() { None } else { serde_json::to_string(&tools).ok() })
    .bind(&ts)
    .execute(&s.db)
    .await?;
    sqlx::query("UPDATE chats SET updated_at = ? WHERE id = ?").bind(&ts).bind(chat_id).execute(&s.db).await?;
    Ok(())
}

/// Announces a finished generation on the event bus (drives the UI throughput readouts).
fn emit_completed(s: &AppState, model_id: &str, stats: &Stats) {
    s.emit(crate::events::Event::ChatCompleted {
        model_id: model_id.to_string(),
        tokens: stats.tokens,
        tokens_per_sec: stats.tokens_per_sec,
    });
}

/// Wraps the completion, accumulating and persisting the reply.
fn persisted_stream(
    s: Shared,
    chat_id: String,
    model: ModelRow,
    messages: Vec<Value>,
    params: Value,
) -> impl Stream<Item = ChatEvent> + Send {
    reply_stream(s, chat_id, model, messages, params, None)
}

/// `persisted_stream`, or with `append_to` a continuation saved onto that assistant message. A
/// chat's first reply triggers its model-written title.
fn reply_stream(
    s: Shared,
    chat_id: String,
    model: ModelRow,
    messages: Vec<Value>,
    params: Value,
    append_to: Option<String>,
) -> impl Stream<Item = ChatEvent> + Send {
    async_stream::stream! {
        let model_id = model.id.clone();
        let title_model = model.clone();
        let continuing = append_to.is_some();
        let opts = RunOpts { chat_id: Some(chat_id.clone()), continuing };
        let mut guard = ReplyGuard { s: s.clone(), chat_id: chat_id.clone(), content: String::new(), reasoning: String::new(), tools: Vec::new(), append_to, saved: false };
        let inner = run_completion(s.clone(), model, messages, params, opts);
        futures::pin_mut!(inner);
        while let Some(ev) = inner.next().await {
            match ev {
                ChatEvent::Delta { ref content } => guard.content.push_str(content),
                ChatEvent::Reasoning { ref content } => guard.reasoning.push_str(content),
                ChatEvent::Done { stats, .. } => {
                    let message_id = guard.save(Some(&stats)).await;
                    emit_completed(&s, &model_id, &stats);
                    if message_id.is_some() && !continuing {
                        title::spawn(s.clone(), chat_id.clone(), title_model.clone());
                    }
                    yield ChatEvent::Done { message_id, stats };
                    continue;
                }
                ChatEvent::Error { .. } => {
                    guard.save(None).await;
                }
                ChatEvent::ToolResult { ref tool } => guard.tools.push(tool.clone()),
                ChatEvent::Status { .. } | ChatEvent::ToolCall { .. } | ChatEvent::Notice { .. } | ChatEvent::ToolApproval { .. } => {}
            }
            yield ev;
        }
    }
}

/// Builds the OpenAI message list (system + history) for a chat.
async fn build_messages(s: &AppState, chat: &ChatRow, model: &ModelRow) -> ApiResult<Vec<Value>> {
    let mut out = Vec::new();
    if !chat.system_prompt.trim().is_empty() {
        out.push(json!({ "role": "system", "content": chat.system_prompt }));
    }
    for m in chat_messages(s, &chat.id).await? {
        let refs: Vec<AttachmentRef> = serde_json::from_str(&m.attachments_json).unwrap_or_default();
        let content = if m.role == "user" && !refs.is_empty() {
            attachments::build_user_content(s, &m.content, &refs, model.has_vision).await?
        } else {
            Value::String(m.content)
        };
        if m.role == "assistant" {
            let traces: Vec<ToolTrace> = m.tools_json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
            push_tool_history(&mut out, &traces);
            if content.as_str().is_some_and(str::is_empty) {
                continue;
            }
        }
        push_message(&mut out, &m.role, content);
    }
    Ok(out)
}

/// Replays a saved reply's tool calls as an assistant `tool_calls` message plus one `tool` message
/// per call carrying its summary. Without them a later turn shows the model only its own text
/// ("I created the file…"), and models then claim actions instead of calling tools. Harness-run
/// steps (knowledge retrieval) are not model calls and are skipped.
fn push_tool_history(out: &mut Vec<Value>, traces: &[ToolTrace]) {
    const MAX_ARG_CHARS: usize = 400;
    let calls: Vec<&ToolTrace> = traces.iter().filter(|t| t.id != "knowledge").collect();
    if calls.is_empty() {
        return;
    }
    // Long argument strings (whole file contents) are shortened; the outcome is what matters later.
    let args = |v: &Value| -> String {
        let mut v = if v.is_object() { v.clone() } else { json!({}) };
        for s in v.as_object_mut().into_iter().flat_map(|o| o.values_mut()) {
            if let Some(text) = s.as_str().filter(|t| t.chars().count() > MAX_ARG_CHARS) {
                *s = Value::String(format!("{}…[shortened]", text.chars().take(MAX_ARG_CHARS).collect::<String>()));
            }
        }
        v.to_string()
    };
    out.push(json!({
        "role": "assistant",
        "content": "",
        "tool_calls": calls.iter().map(|t| json!({
            "id": t.id,
            "type": "function",
            "function": { "name": t.name, "arguments": args(&t.arguments) }
        })).collect::<Vec<_>>()
    }));
    for t in calls {
        let content = if t.ok { t.summary.clone() } else { format!("Error: {}", t.summary) };
        out.push(json!({ "role": "tool", "tool_call_id": t.id, "content": content }));
    }
}

/// Removes replayed tool calls and results for a request without native tool calling (templates
/// without tool support reject them), merging the turns left adjacent.
fn strip_tool_history(messages: &mut Vec<Value>) {
    for m in std::mem::take(messages) {
        if m["role"] == "tool" || m.get("tool_calls").is_some() {
            continue;
        }
        let role = m["role"].as_str().unwrap_or_default().to_string();
        push_message(messages, &role, m["content"].clone());
    }
}

/// Appends a message, merging it into the previous one when the role repeats (e.g. a user turn
/// whose reply was stopped before any content). Many chat templates require strict alternation.
fn push_message(out: &mut Vec<Value>, role: &str, content: Value) {
    if let Some(prev) = out.last_mut().filter(|p| p["role"] == role && role != "system") {
        let merged = match (prev["content"].take(), content) {
            (Value::String(a), Value::String(b)) => Value::String(format!("{a}\n\n{b}")),
            (a, b) => {
                let parts = |v: Value| match v {
                    Value::Array(p) => p,
                    Value::String(t) => vec![json!({ "type": "text", "text": t })],
                    other => vec![other],
                };
                Value::Array([parts(a), parts(b)].concat())
            }
        };
        prev["content"] = merged;
        return;
    }
    out.push(json!({ "role": role, "content": content }));
}

async fn chat_model(s: &AppState, chat: &ChatRow) -> ApiResult<ModelRow> {
    let mid = chat.model_id.as_deref().ok_or_else(|| ApiError::bad_request("no_model", "select a model for this chat"))?;
    let model = get_model(s, mid).await.map_err(|_| ApiError::bad_request("no_model", "the chat's model is no longer installed"))?;
    crate::knowledge::ensure_chat_model(&model)?;
    Ok(model)
}

/// Loads attachments for a user message, rejecting images the model can't see.
async fn load_refs(s: &AppState, model: &ModelRow, ids: &[String]) -> ApiResult<Vec<AttachmentRef>> {
    let mut refs = Vec::new();
    for aid in ids {
        let a = attachments::load(s, aid).await?;
        if a.kind == "image" && !model.has_vision {
            return Err(ApiError::bad_request("model_lacks_vision", format!("{} does not support images", model.display_name)));
        }
        refs.push(a.as_ref());
    }
    Ok(refs)
}

#[derive(Deserialize)]
pub struct SendReq {
    content: String,
    #[serde(default)]
    attachment_ids: Vec<String>,
}

pub async fn send_message(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<SendReq>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    wait_partial_save(&s, &id).await;
    let chat = get_chat(&s, &id).await?;
    let model = chat_model(&s, &chat).await?;
    let refs = load_refs(&s, &model, &req.attachment_ids).await?;
    if req.content.trim().is_empty() && refs.is_empty() {
        return Err(ApiError::bad_request("empty_message", "message is empty"));
    }

    let ts = now();
    sqlx::query(
        "INSERT INTO messages (id, chat_id, role, content, reasoning, attachments_json, stats_json, created_at)
         VALUES (?, ?, 'user', ?, NULL, ?, NULL, ?)",
    )
    .bind(new_id())
    .bind(&id)
    .bind(&req.content)
    .bind(serde_json::to_string(&refs)?)
    .bind(&ts)
    .execute(&s.db)
    .await?;
    let title = if chat.title == NEW_CHAT_TITLE {
        title::placeholder(&req.content, &refs).unwrap_or(chat.title.clone())
    } else {
        chat.title.clone()
    };
    sqlx::query("UPDATE chats SET title = ?, updated_at = ? WHERE id = ?")
        .bind(&title)
        .bind(&ts)
        .bind(&id)
        .execute(&s.db)
        .await?;

    let messages = build_messages(&s, &chat, &model).await?;
    let params: Value = serde_json::from_str(&chat.params_json).unwrap_or_else(|_| default_params());
    Ok(sse(persisted_stream(s.clone(), id, model, messages, params)))
}

pub async fn regenerate(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    wait_partial_save(&s, &id).await;
    let chat = get_chat(&s, &id).await?;
    let model = chat_model(&s, &chat).await?;
    let history = chat_messages(&s, &id).await?;
    let Some(last) = history.last() else {
        return Err(ApiError::bad_request("nothing_to_regenerate", "chat has no messages"));
    };
    if last.role == "assistant" {
        sqlx::query("DELETE FROM messages WHERE id = ?").bind(&last.id).execute(&s.db).await?;
    }
    let messages = build_messages(&s, &chat, &model).await?;
    if messages.last().and_then(|m| m.get("role")).and_then(Value::as_str) != Some("user") {
        return Err(ApiError::bad_request("nothing_to_regenerate", "last message is not from the user"));
    }
    let params: Value = serde_json::from_str(&chat.params_json).unwrap_or_else(|_| default_params());
    Ok(sse(persisted_stream(s.clone(), id, model, messages, params)))
}

#[derive(Deserialize)]
pub struct CompleteReq {
    model_id: String,
    messages: Vec<Value>,
    params: Option<Value>,
}

/// Stateless completion for side-by-side compare.
pub async fn complete(
    State(s): State<Shared>,
    Json(req): Json<CompleteReq>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    let model = get_model(&s, &req.model_id).await?;
    crate::knowledge::ensure_chat_model(&model)?;
    if req.messages.is_empty() {
        return Err(ApiError::bad_request("empty_message", "messages are empty"));
    }
    let params = req.params.filter(Value::is_object).unwrap_or_else(default_params);
    let model_id = model.id.clone();
    let emitter = s.clone();
    let stream = stream_completion(s.clone(), model, req.messages, params).inspect(move |ev| {
        if let ChatEvent::Done { stats, .. } = ev {
            emit_completed(&emitter, &model_id, stats);
        }
    });
    Ok(sse(stream))
}

// ---------- telemetry ----------

#[derive(Serialize)]
pub struct ThroughputSample {
    #[serde(flatten)]
    stats: Stats,
    model_id: Option<String>,
    created_at: String,
}

#[derive(Serialize)]
pub struct StatsSummary {
    /// Newest first.
    samples: Vec<ThroughputSample>,
    today_tokens: u64,
    today_replies: u64,
}

const RECENT_SAMPLES: i64 = 60;

/// Stats of the most recent completed chat replies plus today's (local day) totals.
pub async fn recent_stats(State(s): State<Shared>) -> ApiResult<Json<StatsSummary>> {
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT m.stats_json, m.created_at, c.model_id FROM messages m JOIN chats c ON c.id = m.chat_id
         WHERE m.role = 'assistant' AND m.stats_json IS NOT NULL ORDER BY m.created_at DESC LIMIT ?",
    )
    .bind(RECENT_SAMPLES)
    .fetch_all(&s.db)
    .await?;
    let samples = rows
        .into_iter()
        .filter_map(|(json, created_at, model_id)| {
            Some(ThroughputSample { stats: serde_json::from_str(&json).ok()?, model_id, created_at })
        })
        .collect();
    let (today_replies, today_tokens): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(json_extract(stats_json, '$.tokens')), 0) FROM messages
         WHERE role = 'assistant' AND stats_json IS NOT NULL AND created_at >= ?",
    )
    .bind(local_day_start())
    .fetch_one(&s.db)
    .await?;
    Ok(Json(StatsSummary { samples, today_tokens: today_tokens.max(0) as u64, today_replies: today_replies.max(0) as u64 }))
}

/// Replies per model behind its measured speed.
const SPEED_SAMPLES: i64 = 20;
/// Shorter replies time mostly overhead, not decoding.
const SPEED_MIN_TOKENS: i64 = 16;

/// Median decode tokens/s of each model's latest chat replies, with the reply count.
pub async fn measured_speeds(s: &AppState) -> ApiResult<HashMap<String, (f64, u32)>> {
    let rows: Vec<(String, f64)> = sqlx::query_as(
        "SELECT model_id, tps FROM (
           SELECT c.model_id, CAST(json_extract(m.stats_json, '$.tokens_per_sec') AS REAL) AS tps,
                  ROW_NUMBER() OVER (PARTITION BY c.model_id ORDER BY m.created_at DESC) AS n
           FROM messages m JOIN chats c ON c.id = m.chat_id
           WHERE m.role = 'assistant' AND m.stats_json IS NOT NULL AND c.model_id IS NOT NULL
             AND json_extract(m.stats_json, '$.tokens_per_sec') > 0
             AND json_extract(m.stats_json, '$.tokens') >= ?
         ) WHERE n <= ?",
    )
    .bind(SPEED_MIN_TOKENS)
    .bind(SPEED_SAMPLES)
    .fetch_all(&s.db)
    .await?;
    let mut by_model: HashMap<String, Vec<f64>> = HashMap::new();
    for (model, tps) in rows {
        by_model.entry(model).or_default().push(tps);
    }
    Ok(by_model.into_iter().map(|(model, mut v)| (model, (median(&mut v), v.len() as u32))).collect())
}

/// Median of a non-empty list (mean of the middle two for an even count), rounded to one decimal.
fn median(v: &mut [f64]) -> f64 {
    v.sort_unstable_by(f64::total_cmp);
    let mid = v.len() / 2;
    let m = if v.len() % 2 == 0 { (v[mid - 1] + v[mid]) / 2.0 } else { v[mid] };
    (m * 10.0).round() / 10.0
}

/// Start of the current local day, formatted like stored timestamps (UTC RFC 3339, millis).
fn local_day_start() -> String {
    let midnight = chrono::Local::now().date_naive().and_hms_opt(0, 0, 0).expect("valid midnight");
    midnight
        .and_local_timezone(chrono::Local)
        .earliest()
        .map(|t| t.with_timezone(&chrono::Utc))
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

// ---------- branching ----------

#[derive(Deserialize)]
pub struct BranchReq {
    message_id: String,
}

/// Copies a chat (model, system prompt, params) with its messages up to and including `message_id`
/// and its current session notes.
pub async fn branch_chat(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<BranchReq>,
) -> ApiResult<Json<Chat>> {
    wait_partial_save(&s, &id).await;
    let chat = get_chat(&s, &id).await?;
    let history = chat_messages(&s, &id).await?;
    let end = history
        .iter()
        .position(|m| m.id == req.message_id)
        .ok_or_else(|| ApiError::not_found("message"))?;
    let branch_id = new_id();
    let ts = now();
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO chats (id, title, model_id, system_prompt, params_json, created_at, updated_at, folder_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&branch_id)
    .bind(format!("{} (branch)", chat.title))
    .bind(&chat.model_id)
    .bind(&chat.system_prompt)
    .bind(&chat.params_json)
    .bind(&ts)
    .bind(&ts)
    .bind(&chat.folder_id)
    .execute(&mut *tx)
    .await?;
    for m in &history[..=end] {
        sqlx::query(
            "INSERT INTO messages (id, chat_id, role, content, reasoning, attachments_json, stats_json, tools_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(new_id())
        .bind(&branch_id)
        .bind(&m.role)
        .bind(&m.content)
        .bind(&m.reasoning)
        .bind(&m.attachments_json)
        .bind(&m.stats_json)
        .bind(&m.tools_json)
        .bind(&m.created_at)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO chat_notes (chat_id, n, kind, text, author, created_at, updated_at)
         SELECT ?, n, kind, text, author, created_at, updated_at FROM chat_notes WHERE chat_id = ?",
    )
    .bind(&branch_id)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(get_chat(&s, &branch_id).await?.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts_query_quotes_terms() {
        assert_eq!(fts_query("rust own\"ership").as_deref(), Some("\"rust\"* \"ownership\"*"));
        assert_eq!(fts_query("   "), None);
    }

    #[test]
    fn consecutive_user_turns_are_merged() {
        let mut out = vec![json!({"role": "system", "content": "sys"})];
        push_message(&mut out, "user", json!("first"));
        push_message(&mut out, "user", json!([{"type": "image_url", "image_url": {"url": "data:x"}}]));
        push_message(&mut out, "assistant", json!("ok"));
        assert_eq!(out.len(), 3);
        assert_eq!(out[1]["content"][0], json!({"type": "text", "text": "first"}));
        assert_eq!(out[1]["content"][1]["type"], "image_url");
        let mut out = vec![];
        push_message(&mut out, "user", json!("a"));
        push_message(&mut out, "user", json!("b"));
        assert_eq!(out, vec![json!({"role": "user", "content": "a\n\nb"})]);
    }

    #[test]
    fn body_omits_unlimited_max_tokens() {
        let b = completion_body(vec![], &default_params());
        assert!(b.get("max_tokens").is_none());
        assert_eq!(b["temperature"], json!(0.7));
        let b = completion_body(vec![], &json!({"max_tokens": 128}));
        assert_eq!(b["max_tokens"], json!(128));
    }

    #[test]
    fn tool_outputs_are_shortened_oldest_first() {
        let big = "x".repeat(5000);
        let mut msgs = vec![
            json!({"role": "user", "content": "q"}),
            json!({"role": "tool", "tool_call_id": "a", "content": big}),
            json!({"role": "tool", "tool_call_id": "b", "content": big}),
        ];
        // Room for one full output: only the older one is shortened.
        compact_tool_outputs(&mut msgs, 6500);
        assert!(msgs[1]["content"].as_str().unwrap().len() < 1000);
        assert_eq!(msgs[2]["content"].as_str().unwrap().len(), 5000);
    }

    #[test]
    fn system_text_is_appended_or_inserted() {
        let mut msgs = vec![json!({"role": "user", "content": "hi"})];
        append_system(&mut msgs, "tools");
        assert_eq!(msgs[0], json!({"role": "system", "content": "tools"}));
        append_system(&mut msgs, "more");
        assert_eq!(msgs[0]["content"], "tools\n\nmore");
        assert_eq!(last_user_text(&msgs), "hi");
    }

    #[test]
    fn tool_history_is_replayed_and_stripped() {
        let trace = |id: &str, name: &str, ok: bool, args: Value| ToolTrace {
            id: id.into(),
            name: name.into(),
            arguments: args,
            ok,
            summary: format!("{name} done"),
            sources: vec![],
            preview: String::new(),
        };
        let mut out = vec![json!({"role": "user", "content": "make it"})];
        push_tool_history(
            &mut out,
            &[
                trace("knowledge", "knowledge_search", true, json!({})),
                trace("c1", "write_file", true, json!({"path": "a.txt", "content": "x".repeat(1000)})),
                trace("c2", "run_command", false, json!({"command": "ls"})),
            ],
        );
        assert_eq!(out.len(), 4);
        let calls = out[1]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        let args: Value = serde_json::from_str(calls[0]["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(args["path"], "a.txt");
        assert!(args["content"].as_str().unwrap().ends_with("…[shortened]"));
        assert_eq!(out[2], json!({"role": "tool", "tool_call_id": "c1", "content": "write_file done"}));
        assert_eq!(out[3]["content"], "Error: run_command done");
        // A reply that ended right after its tool calls: stripping leaves two user turns, merged.
        push_message(&mut out, "user", json!("again"));
        strip_tool_history(&mut out);
        assert_eq!(out, vec![json!({"role": "user", "content": "make it\n\nagain"})]);
    }
}
