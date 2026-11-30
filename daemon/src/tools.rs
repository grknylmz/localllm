//! Tools the chat harness can hand to a model: keyless web search / page fetch (Exa's public MCP,
//! with DuckDuckGo and direct-HTTP fallbacks), the user's Chrome through an rly session, the
//! tools of user-configured MCP servers, and file / shell tools in the chat's workspace folder.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::extract::State;
use axum::Json;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::approvals::{self, Kind};
use crate::error::{ApiError, ApiResult};
use crate::mcp::McpClient;
use crate::mcp_servers;
use crate::settings::{delete_setting, get_setting, set_setting};
use crate::state::{AppState, Shared};

const EXA_MCP_URL: &str = "https://mcp.exa.ai/mcp";
const RLY_KEY: &str = "rly_session";
const WEB_TIMEOUT: Duration = Duration::from_secs(45);
const BROWSER_TIMEOUT: Duration = Duration::from_secs(150);
const MCP_TIMEOUT: Duration = Duration::from_secs(120);
/// Summary of an approval the user turned down (the UI keys on these).
pub const DECLINED_SUMMARY: &str = "Declined by user";
pub const TIMED_OUT_SUMMARY: &str = "Approval timed out";
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/// A cited web page, numbered per reply so `[n]` in the answer maps to it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Source {
    pub n: usize,
    pub title: String,
    pub url: String,
}

/// One executed tool call as shown in the UI and saved with the reply.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolTrace {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    pub ok: bool,
    pub summary: String,
    #[serde(default)]
    pub sources: Vec<Source>,
    /// Start of the tool output, for the expandable trace row.
    #[serde(default)]
    pub preview: String,
}

/// A user MCP server tool, exposed to the model as `mcp__<server>__<tool>`.
struct McpTool {
    server_id: String,
    server: String,
    /// The server's own tool name.
    tool: String,
    client: Arc<McpClient>,
}

/// Tools enabled for one request.
pub struct ToolSet {
    pub defs: Vec<Value>,
    pub web: bool,
    browser: Option<Arc<McpClient>>,
    browser_names: Vec<String>,
    /// MCP tools by exposed name.
    mcp: HashMap<String, McpTool>,
    /// Connected MCP servers and their tool counts, for the preamble.
    mcp_servers: Vec<(String, usize)>,
    /// The chat's workspace folder, when set.
    workspace: Option<crate::workspace::Workspace>,
    /// Chat whose session notes the note tools edit, when they are offered.
    notes: Option<String>,
    /// The chat's own approval policy (param `tool_approval`); None follows the setting.
    approval_mode: Option<approvals::Mode>,
}

impl ToolSet {
    pub fn is_empty(&self) -> bool {
        self.defs.is_empty()
    }

    pub fn has_browser(&self) -> bool {
        self.browser.is_some()
    }

    pub fn has_mcp(&self) -> bool {
        !self.mcp.is_empty()
    }

    pub fn has_workspace(&self) -> bool {
        self.workspace.is_some()
    }

    pub fn has_notes(&self) -> bool {
        self.notes.is_some()
    }

    /// Names of the offered tools.
    pub fn names(&self) -> Vec<&str> {
        self.defs.iter().filter_map(|d| d.pointer("/function/name").and_then(Value::as_str)).collect()
    }

    /// Read-only calls whose repeat within one reply can reuse the first result: web search /
    /// page reads and workspace reads.
    pub fn is_read_only(&self, name: &str) -> bool {
        matches!(self.approval_kind(name), Some(Kind::Web | Kind::Workspace { mutating: false, .. }))
    }

    /// Calls that may change what read-only calls return: workspace writes and commands, the
    /// browser, MCP tools.
    pub fn changes_state(&self, name: &str) -> bool {
        matches!(self.approval_kind(name), Some(Kind::Browser | Kind::Mcp { .. } | Kind::Workspace { mutating: true, .. }))
    }

    /// What a call reaches, for the approval policy; `None` for unknown tools.
    fn approval_kind(&self, name: &str) -> Option<Kind> {
        if let Some(ws) = &self.workspace {
            if ws.offers(name) {
                return Some(Kind::Workspace {
                    root: ws.root.to_string_lossy().into_owned(),
                    mutating: crate::workspace::is_mutating(name),
                });
            }
        }
        if self.web && matches!(name, "web_search" | "web_fetch") {
            Some(Kind::Web)
        } else if self.browser_names.iter().any(|b| b == name) {
            Some(Kind::Browser)
        } else {
            self.mcp.get(name).map(|t| Kind::Mcp { server_id: t.server_id.clone(), server: t.server.clone() })
        }
    }

    /// Registers an approval prompt when this call needs the user's go-ahead.
    pub async fn approval(&self, s: &Shared, call_id: &str, name: &str) -> Option<approvals::Request> {
        approvals::request(s, self.approval_kind(name), call_id, self.approval_mode).await
    }
}

/// `mcp__<server>__<tool>` limited to `[A-Za-z0-9_-]` and 64 characters (the OpenAI function name
/// rules), with a numeric suffix when that collides with a name in `taken`.
fn mcp_alias(server: &str, tool: &str, taken: &HashSet<String>) -> String {
    let clean = |s: &str| -> String { s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect() };
    let base: String = format!("mcp__{}__{}", clean(server), clean(tool)).chars().take(64).collect();
    if !taken.contains(&base) {
        return base;
    }
    (2..)
        .map(|n| {
            let suffix = format!("_{n}");
            format!("{}{suffix}", base.chars().take(64 - suffix.len()).collect::<String>())
        })
        .find(|c| !taken.contains(c))
        .expect("unbounded")
}

fn exa_url() -> String {
    std::env::var("LOCALLLM_EXA_MCP_URL").unwrap_or_else(|_| EXA_MCP_URL.to_string())
}

fn client(s: &AppState, url: &str) -> Arc<McpClient> {
    s.mcp_clients
        .lock()
        .unwrap()
        .entry(url.to_string())
        .or_insert_with(|| Arc::new(McpClient::http(url.to_string(), vec![], s.http.clone())))
        .clone()
}

fn web_defs() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the web. Use it for anything recent, factual or that you are not sure about. Returns numbered results with title, URL and highlights; cite them as [n].",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "What to look for, written like a description of the ideal page." },
                        "num_results": { "type": "integer", "description": "1-8, default 5" }
                    },
                    "required": ["query"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "web_fetch",
                "description": "Read the main text of a web page. Use it when search highlights are not enough or the user gives a URL.",
                "parameters": {
                    "type": "object",
                    "properties": { "url": { "type": "string", "description": "Absolute http(s) URL" } },
                    "required": ["url"]
                }
            }
        }),
    ]
}

/// Builds the tool set from chat params (`notes`, `workspace`, `web_search`, `browser`,
/// `mcp_servers`, `tool_approval`); the note tools need `chat_id`. Returns notices for tools that
/// were requested but are unavailable.
pub async fn toolset(s: &AppState, params: &Value, chat_id: Option<&str>) -> (ToolSet, Vec<String>) {
    let mut set = ToolSet {
        defs: Vec::new(),
        web: false,
        browser: None,
        browser_names: Vec::new(),
        mcp: HashMap::new(),
        mcp_servers: Vec::new(),
        workspace: None,
        notes: None,
        approval_mode: params.get("tool_approval").and_then(Value::as_str).and_then(approvals::Mode::parse),
    };
    let mut notices = Vec::new();
    if let Some(chat_id) = chat_id.filter(|_| crate::notes::enabled(params)) {
        set.defs.extend(crate::notes::defs());
        set.notes = Some(chat_id.to_string());
    }
    match crate::workspace::open(params) {
        Ok(Some(ws)) => {
            set.defs.extend(ws.defs());
            set.workspace = Some(ws);
        }
        Ok(None) => {}
        Err(msg) => notices.push(msg),
    }
    if params.get("web_search").and_then(Value::as_bool).unwrap_or(false) {
        set.web = true;
        set.defs.extend(web_defs());
    }
    if params.get("browser").and_then(Value::as_bool).unwrap_or(false) {
        match get_setting(s, RLY_KEY).await.ok().flatten() {
            None => notices.push("Browser is on but no rly session is connected (Settings → Browser).".into()),
            Some(url) => {
                let c = client(s, &url);
                match c.list_tools().await {
                    Ok(tools) if !tools.is_empty() => {
                        for t in tools {
                            let Some(name) = t.get("name").and_then(Value::as_str) else { continue };
                            set.browser_names.push(name.to_string());
                            set.defs.push(json!({
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "description": t.get("description").cloned().unwrap_or(json!("")),
                                    "parameters": t.get("inputSchema").cloned().unwrap_or(json!({"type": "object"}))
                                }
                            }));
                        }
                        set.browser = Some(c);
                    }
                    Ok(_) => notices.push("The rly session exposes no tools.".into()),
                    Err(e) => notices.push(format!(
                        "The rly session is not reachable ({e}). Start a new session in the rly extension and reconnect it in Settings."
                    )),
                }
            }
        }
    }
    let ids: Vec<String> =
        params.get("mcp_servers").and_then(Value::as_array).into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect();
    if !ids.is_empty() {
        add_mcp_tools(s, &ids, &mut set, &mut notices).await;
    }
    (set, notices)
}

async fn add_mcp_tools(s: &AppState, ids: &[String], set: &mut ToolSet, notices: &mut Vec<String>) {
    let rows = match mcp_servers::rows_by_ids(s, ids).await {
        Ok(rows) => rows,
        Err(e) => {
            notices.push(format!("MCP servers could not be loaded: {}", e.message));
            return;
        }
    };
    let mut connects = Vec::new();
    for row in rows {
        if !row.enabled {
            notices.push(format!("MCP server {} is disabled (Settings → MCP servers).", row.name));
            continue;
        }
        connects.push(async move {
            let result = mcp_servers::connect(s, &row).await;
            (row, result)
        });
    }
    let mut taken: HashSet<String> =
        set.defs.iter().filter_map(|d| d.pointer("/function/name").and_then(Value::as_str).map(String::from)).collect();
    for (row, result) in futures::future::join_all(connects).await {
        match result {
            Ok((client, tools)) if !tools.is_empty() => {
                let mut count = 0;
                for t in tools {
                    let Some(tool) = t.get("name").and_then(Value::as_str) else { continue };
                    let alias = mcp_alias(&row.name, tool, &taken);
                    taken.insert(alias.clone());
                    let description = t.get("description").and_then(Value::as_str).unwrap_or_default().trim();
                    let mut schema = t.get("inputSchema").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
                    if schema.get("type").is_none() {
                        schema["type"] = json!("object");
                    }
                    set.defs.push(json!({
                        "type": "function",
                        "function": {
                            "name": alias,
                            "description": format!("[{} MCP server] {description}", row.name).trim_end().to_string(),
                            "parameters": schema
                        }
                    }));
                    set.mcp.insert(
                        alias,
                        McpTool { server_id: row.id.clone(), server: row.name.clone(), tool: tool.to_string(), client: client.clone() },
                    );
                    count += 1;
                }
                set.mcp_servers.push((row.name.clone(), count));
            }
            Ok(_) => notices.push(format!("MCP server {} exposes no tools.", row.name)),
            Err(e) => notices.push(format!("MCP server {} is not available ({e}). Check it in Settings → MCP servers.", row.name)),
        }
    }
}

/// "Today is …" line; local models have no clock and need it to judge recency.
pub fn today_line() -> String {
    format!("Today is {}.\n", chrono::Local::now().format("%A %-d %B %Y"))
}

/// System instructions appended when tools are available.
pub fn preamble(set: &ToolSet) -> String {
    let mut p = today_line();
    if set.web {
        p.push_str(
            "You can search the web with web_search and read pages with web_fetch. Search before answering questions about \
             current events, prices, versions, people or anything you are unsure of. Base the answer on the results, cite \
             them inline as [1], [2] using the result numbers, and never invent URLs. If the results do not answer the \
             question, say so.\n",
        );
    }
    if set.browser.is_some() {
        p.push_str(
            "You can operate the user's own Chrome browser (signed-in sites) with the browser tool. Batch many steps per \
             call, read pages with text or extract, and report what you did. Ask before submitting forms, buying, \
             sending or deleting anything.\n",
        );
    }
    if !set.mcp_servers.is_empty() {
        let list: Vec<String> = set.mcp_servers.iter().map(|(name, n)| format!("{name} ({n} tools, named mcp__{name}__…)")).collect();
        p.push_str(&format!(
            "You also have tools from the user's MCP servers: {}. Use them when the request calls for what they do.\n",
            list.join(", ")
        ));
    }
    if let Some(ws) = &set.workspace {
        p.push_str(&ws.preamble());
        p.push('\n');
    }
    p
}

#[derive(Clone)]
pub struct ToolOutcome {
    pub trace: ToolTrace,
    /// Tool message content handed back to the model.
    pub model_text: String,
}

pub(crate) fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push_str("\n…[truncated]");
    out
}

pub(crate) fn failed(id: &str, name: &str, args: &Value, message: String) -> ToolOutcome {
    ToolOutcome {
        model_text: format!("Error: {message}"),
        trace: ToolTrace {
            id: id.into(),
            name: name.into(),
            arguments: args.clone(),
            ok: false,
            summary: message,
            sources: vec![],
            preview: String::new(),
        },
    }
}

/// Outcome of a call the user declined or did not answer in time.
pub fn declined(id: &str, name: &str, args: &Value, timed_out: bool) -> ToolOutcome {
    ToolOutcome {
        model_text: if timed_out {
            "The user did not approve this tool call in time; it was not run.".into()
        } else {
            "The user declined this tool call.".into()
        },
        trace: ToolTrace {
            id: id.into(),
            name: name.into(),
            arguments: args.clone(),
            ok: false,
            summary: if timed_out { TIMED_OUT_SUMMARY } else { DECLINED_SUMMARY }.into(),
            sources: vec![],
            preview: String::new(),
        },
    }
}

/// Runs one tool call. `next_source` numbers citations across the whole reply; `cap` bounds the
/// characters returned to the model.
pub async fn execute(s: &AppState, set: &ToolSet, id: &str, name: &str, args: &Value, next_source: &mut usize, cap: usize) -> ToolOutcome {
    match name {
        _ if set.notes.is_some() && crate::notes::TOOL_NAMES.contains(&name) => {
            crate::notes::execute(s, set.notes.as_deref().unwrap(), id, name, args).await
        }
        _ if set.workspace.is_some() && crate::workspace::TOOL_NAMES.contains(&name) => {
            set.workspace.as_ref().unwrap().execute(id, name, args, cap).await
        }
        "web_search" if set.web => {
            let Some(query) = args.get("query").and_then(Value::as_str).map(str::trim).filter(|q| !q.is_empty()) else {
                return failed(id, name, args, "web_search needs a non-empty \"query\"".into());
            };
            let n = args.get("num_results").and_then(Value::as_u64).unwrap_or(5).clamp(1, 8) as usize;
            search_outcome(s, id, args, query, n, next_source, cap).await
        }
        "web_fetch" if set.web => {
            let Some(url) = args.get("url").and_then(Value::as_str).map(str::trim).filter(|u| u.starts_with("http")) else {
                return failed(id, name, args, "web_fetch needs an absolute http(s) \"url\"".into());
            };
            match fetch_page(s, url, cap).await {
                Ok((title, text)) => {
                    let n = *next_source;
                    *next_source += 1;
                    ToolOutcome {
                        model_text: format!("[{n}] {title}\nURL: {url}\n\n{text}"),
                        trace: ToolTrace {
                            id: id.into(),
                            name: name.into(),
                            arguments: args.clone(),
                            ok: true,
                            summary: format!("Read {} ({} chars)", host(url), text.chars().count()),
                            sources: vec![Source { n, title, url: url.into() }],
                            preview: truncate(&text, 600),
                        },
                    }
                }
                Err(e) => failed(id, name, args, format!("could not read {url}: {e}")),
            }
        }
        _ if set.browser_names.iter().any(|b| b == name) => {
            let c = set.browser.as_ref().expect("browser tools imply a client");
            match c.call_tool(name, args.clone(), BROWSER_TIMEOUT).await {
                Ok(reply) => {
                    let parsed: Option<Value> = serde_json::from_str(&reply.text).ok();
                    let ok = !reply.is_error && parsed.as_ref().and_then(|v| v.get("ok")).and_then(Value::as_bool) != Some(false);
                    let mut text = reply.text.clone();
                    if reply.images > 0 {
                        text.push_str(&format!("\n[{} screenshot(s) omitted: this model cannot see images]", reply.images));
                    }
                    let error = parsed
                        .as_ref()
                        .and_then(|v| v.pointer("/error/message"))
                        .and_then(Value::as_str)
                        .map(String::from);
                    ToolOutcome {
                        model_text: truncate(&text, cap),
                        trace: ToolTrace {
                            id: id.into(),
                            name: name.into(),
                            arguments: args.clone(),
                            ok,
                            summary: error.unwrap_or_else(|| browser_summary(args)),
                            sources: vec![],
                            preview: truncate(&reply.text, 600),
                        },
                    }
                }
                Err(e) => failed(id, name, args, format!("browser session error: {e}")),
            }
        }
        _ if set.mcp.contains_key(name) => {
            let t = &set.mcp[name];
            match t.client.call_tool(&t.tool, args.clone(), MCP_TIMEOUT).await {
                Ok(reply) => {
                    let mut text = reply.text.clone();
                    if reply.images > 0 {
                        text.push_str(&format!("\n[{} image(s) omitted: this model cannot see images]", reply.images));
                    }
                    if text.trim().is_empty() {
                        text = "(no output)".into();
                    }
                    // One line: JSON and multi-line output collapse to their first ~140 characters.
                    let flat = reply.text.split_whitespace().collect::<Vec<_>>().join(" ");
                    let mut summary = if flat.is_empty() {
                        if reply.is_error { "the tool reported an error".to_string() } else { "no text output".to_string() }
                    } else {
                        truncate(&flat, 140).replace("\n…[truncated]", "…")
                    };
                    if reply.images > 0 {
                        summary.push_str(&format!(" · {} image(s)", reply.images));
                    }
                    ToolOutcome {
                        model_text: truncate(&text, cap),
                        trace: ToolTrace {
                            id: id.into(),
                            name: name.into(),
                            arguments: args.clone(),
                            ok: !reply.is_error,
                            summary,
                            sources: vec![],
                            preview: truncate(&reply.text, 600),
                        },
                    }
                }
                Err(e) => {
                    s.mcp_servers.record_error(&t.server_id, &e);
                    failed(id, name, args, format!("MCP server {} error: {e}", t.server))
                }
            }
        }
        _ => failed(id, name, args, format!("unknown tool \"{name}\"")),
    }
}

/// Searches for `query` and formats numbered results (used by the tool and the no-tool fallback).
pub async fn search_outcome(s: &AppState, id: &str, args: &Value, query: &str, n: usize, next_source: &mut usize, cap: usize) -> ToolOutcome {
    match search(s, query, n).await {
        Ok(results) if !results.is_empty() => {
            let per = (cap / results.len()).clamp(300, 1500);
            let mut text = String::new();
            let mut sources = Vec::new();
            for r in results {
                let k = *next_source;
                *next_source += 1;
                text.push_str(&format!("[{k}] {}\nURL: {}\n{}\n\n", r.title, r.url, truncate(r.body.trim(), per)));
                sources.push(Source { n: k, title: r.title, url: r.url });
            }
            ToolOutcome {
                trace: ToolTrace {
                    id: id.into(),
                    name: "web_search".into(),
                    arguments: args.clone(),
                    ok: true,
                    summary: format!("{} results for “{query}”", sources.len()),
                    sources,
                    preview: truncate(&text, 600),
                },
                model_text: text,
            }
        }
        Ok(_) => failed(id, "web_search", args, format!("no results for “{query}”")),
        Err(e) => failed(id, "web_search", args, format!("web search failed: {e}")),
    }
}

fn host(url: &str) -> String {
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string())).unwrap_or_else(|| url.into())
}

fn browser_summary(args: &Value) -> String {
    let steps = args.get("steps").and_then(Value::as_array).cloned().unwrap_or_default();
    let parts: Vec<String> = steps
        .iter()
        .take(4)
        .map(|st| {
            let op = st.get("do").and_then(Value::as_str).unwrap_or("?");
            let target = st
                .get("url")
                .and_then(Value::as_str)
                .map(host)
                .or_else(|| st.get("text").and_then(Value::as_str).map(|t| format!("“{}”", truncate(t, 30))));
            match target {
                Some(t) => format!("{op} {t}"),
                None => op.to_string(),
            }
        })
        .collect();
    let more = if steps.len() > 4 { format!(" +{}", steps.len() - 4) } else { String::new() };
    format!("{} step{} · {}{more}", steps.len(), if steps.len() == 1 { "" } else { "s" }, parts.join(", "))
}

struct SearchResult {
    title: String,
    url: String,
    body: String,
}

static EXA_BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^Title: ").unwrap());

/// Parses Exa's `Title: / URL: / … / Highlights:` text blocks.
fn parse_exa(text: &str) -> Vec<SearchResult> {
    let starts: Vec<usize> = EXA_BLOCK.find_iter(text).map(|m| m.start()).collect();
    let mut out = Vec::new();
    for (i, &start) in starts.iter().enumerate() {
        let block = &text[start..starts.get(i + 1).copied().unwrap_or(text.len())];
        let mut title = String::new();
        let mut url = String::new();
        let mut body = String::new();
        let mut in_body = false;
        for line in block.lines() {
            if in_body {
                body.push_str(line);
                body.push('\n');
            } else if let Some(t) = line.strip_prefix("Title: ") {
                title = t.trim().to_string();
            } else if let Some(u) = line.strip_prefix("URL: ") {
                url = u.trim().to_string();
            } else if line.starts_with("Highlights:") || line.starts_with("Text:") || line.starts_with("Summary:") {
                in_body = true;
            }
        }
        if !url.is_empty() {
            let body = body.replace("\n...\n", "\n").trim().to_string();
            out.push(SearchResult { title: if title.is_empty() { url.clone() } else { title }, url, body });
        }
    }
    out
}

async fn search(s: &AppState, query: &str, n: usize) -> Result<Vec<SearchResult>, String> {
    let exa = client(s, &exa_url());
    let primary = exa
        .call_tool("web_search_exa", json!({ "query": query, "objective": query, "numResults": n }), WEB_TIMEOUT)
        .await
        .and_then(|r| if r.is_error { Err(truncate(&r.text, 200)) } else { Ok(parse_exa(&r.text)) });
    match primary {
        Ok(results) if !results.is_empty() => Ok(results.into_iter().take(n).collect()),
        other => {
            let reason = match other {
                Err(e) => e,
                _ => "no results".into(),
            };
            tracing::warn!("exa search failed ({reason}); trying DuckDuckGo");
            duckduckgo(s, query, n).await.map_err(|e| format!("{reason}; fallback: {e}"))
        }
    }
}

/// DuckDuckGo's no-JS "lite" page (rate-limited, so only a fallback).
async fn duckduckgo(s: &AppState, query: &str, n: usize) -> Result<Vec<SearchResult>, String> {
    let resp = s
        .http
        .get("https://lite.duckduckgo.com/lite/")
        .query(&[("q", query)])
        .header("User-Agent", USER_AGENT)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if resp.status() != reqwest::StatusCode::OK {
        return Err(format!("HTTP {}", resp.status()));
    }
    let html = resp.text().await.map_err(|e| e.to_string())?;
    let doc = scraper::Html::parse_document(&html);
    let link = scraper::Selector::parse("a.result-link").unwrap();
    let snippet = scraper::Selector::parse("td.result-snippet").unwrap();
    let snippets: Vec<String> = doc.select(&snippet).map(|e| e.text().collect::<String>().trim().to_string()).collect();
    let mut out = Vec::new();
    for (i, a) in doc.select(&link).enumerate().take(n) {
        let href = a.value().attr("href").unwrap_or_default();
        let url = reqwest::Url::parse(&format!("https:{href}"))
            .ok()
            .and_then(|u| u.query_pairs().find(|(k, _)| k == "uddg").map(|(_, v)| v.into_owned()))
            .unwrap_or_else(|| href.to_string());
        out.push(SearchResult { title: a.text().collect::<String>().trim().to_string(), url, body: snippets.get(i).cloned().unwrap_or_default() });
    }
    Ok(out)
}

/// Main text of a page: Exa's fetch first, then a direct GET with HTML-to-text.
async fn fetch_page(s: &AppState, url: &str, cap: usize) -> Result<(String, String), String> {
    let exa = client(s, &exa_url());
    if let Ok(r) = exa.call_tool("web_fetch_exa", json!({ "urls": [url], "maxCharacters": cap }), WEB_TIMEOUT).await {
        let text = r.text.trim();
        if !r.is_error && text.len() > 80 {
            let mut lines = text.lines();
            let title = lines.next().unwrap_or_default().trim_start_matches('#').trim().to_string();
            let body: String = text.lines().skip_while(|l| !l.trim().is_empty()).collect::<Vec<_>>().join("\n");
            let body = if body.trim().is_empty() { text.to_string() } else { body };
            return Ok((if title.is_empty() { host(url) } else { title }, truncate(body.trim(), cap)));
        }
    }
    let resp = s
        .http
        .get(url)
        .header("User-Agent", USER_AGENT)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let html = resp.text().await.map_err(|e| e.to_string())?;
    let (title, text) = html_to_text(&html);
    if text.trim().is_empty() {
        return Err("page has no readable text".into());
    }
    Ok((title.unwrap_or_else(|| host(url)), truncate(&text, cap)))
}

fn html_to_text(html: &str) -> (Option<String>, String) {
    let doc = scraper::Html::parse_document(html);
    let title = scraper::Selector::parse("title")
        .ok()
        .and_then(|sel| doc.select(&sel).next())
        .map(|t| t.text().collect::<String>().trim().to_string())
        .filter(|t| !t.is_empty());
    let body_sel = scraper::Selector::parse("body").unwrap();
    let Some(body) = doc.select(&body_sel).next() else { return (title, String::new()) };
    let mut out = String::new();
    for node in body.descendants() {
        let Some(text) = node.value().as_text() else { continue };
        let hidden = node.ancestors().any(|a| {
            a.value().as_element().is_some_and(|e| matches!(e.name(), "script" | "style" | "noscript" | "svg" | "template"))
        });
        if hidden {
            continue;
        }
        let t = text.trim();
        if !t.is_empty() {
            out.push_str(t);
            out.push(if t.len() > 60 { '\n' } else { ' ' });
        }
    }
    (title, out)
}

// ---------- rly session (Settings → Browser) ----------

static RLY_LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(https?://[^\s"'<>]+?)/(?:api|mcp)/(rly_[A-Za-z0-9_-]+)"#).unwrap());

/// Accepts the session link, its MCP URL, or the whole prompt the extension copies; returns the MCP
/// URL. `?agent=localllm` gives LocalLLM its own current tab when other agents share the session.
pub fn normalize_rly_link(input: &str) -> Option<String> {
    RLY_LINK.captures(input).map(|c| format!("{}/mcp/{}?agent=localllm", &c[1], &c[2]))
}

#[derive(Serialize)]
pub struct RlyStatus {
    connected: bool,
    /// Relay host and a shortened token, safe to display.
    session: Option<String>,
    tools: Vec<String>,
    error: Option<String>,
}

fn display_session(url: &str) -> String {
    let token = url.split('?').next().unwrap_or_default().rsplit('/').next().unwrap_or_default();
    format!("{} · {}…", host(url), token.chars().take(12).collect::<String>())
}

async fn rly_status(s: &AppState) -> ApiResult<RlyStatus> {
    let Some(url) = get_setting(s, RLY_KEY).await? else {
        return Ok(RlyStatus { connected: false, session: None, tools: vec![], error: None });
    };
    let session = Some(display_session(&url));
    Ok(match client(s, &url).list_tools().await {
        Ok(tools) => RlyStatus {
            connected: !tools.is_empty(),
            session,
            tools: tools.iter().filter_map(|t| t.get("name").and_then(Value::as_str).map(String::from)).collect(),
            error: None,
        },
        Err(e) => RlyStatus { connected: false, session, tools: vec![], error: Some(e) },
    })
}

pub async fn get_rly(State(s): State<Shared>) -> ApiResult<Json<RlyStatus>> {
    Ok(Json(rly_status(&s).await?))
}

#[derive(Deserialize)]
pub struct PutRly {
    link: String,
}

pub async fn put_rly(State(s): State<Shared>, Json(req): Json<PutRly>) -> ApiResult<Json<RlyStatus>> {
    let url = normalize_rly_link(&req.link).ok_or_else(|| {
        ApiError::bad_request("invalid_rly_link", "paste the session link from the rly extension (https://…/api/rly_…)")
    })?;
    // Drop a cached client so a re-pasted link starts a fresh MCP session.
    s.mcp_clients.lock().unwrap().remove(&url);
    let tools = client(&s, &url).list_tools().await.map_err(|e| {
        ApiError::bad_request("rly_unreachable", format!("could not reach this rly session: {e}. Is the session still active?"))
    })?;
    if tools.is_empty() {
        return Err(ApiError::bad_request("rly_unreachable", "this rly session exposes no tools"));
    }
    set_setting(&s, RLY_KEY, &url).await?;
    Ok(Json(rly_status(&s).await?))
}

pub async fn delete_rly(State(s): State<Shared>) -> ApiResult<Json<RlyStatus>> {
    delete_setting(&s, RLY_KEY).await?;
    Ok(Json(rly_status(&s).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rly_links_normalize_to_mcp_url() {
        let prompt = "Use rly to control my Chrome browser and do this: …\nSession: https://rly.ems.works/api/rly_abc123_XY-z\nGET it first.";
        assert_eq!(normalize_rly_link(prompt).as_deref(), Some("https://rly.ems.works/mcp/rly_abc123_XY-z?agent=localllm"));
        assert_eq!(
            normalize_rly_link("http://127.0.0.1:8787/mcp/rly_k").as_deref(),
            Some("http://127.0.0.1:8787/mcp/rly_k?agent=localllm")
        );
        assert_eq!(normalize_rly_link("https://example.com/api/other"), None);
    }

    #[test]
    fn parses_exa_blocks() {
        let text = "Title: A\nURL: https://a.example\nPublished: N/A\nHighlights:\nfirst\n...\nmore\n\nTitle: B\nURL: https://b.example\nHighlights:\nsecond";
        let r = parse_exa(text);
        assert_eq!(r.len(), 2);
        assert_eq!((r[0].title.as_str(), r[0].url.as_str()), ("A", "https://a.example"));
        assert!(r[0].body.contains("first") && r[0].body.contains("more"));
        assert_eq!(r[1].body, "second");
    }

    #[test]
    fn html_text_skips_scripts() {
        let (title, text) = html_to_text("<html><head><title>T</title></head><body><script>var x=1</script><p>Hello</p><style>p{}</style><p>World</p></body></html>");
        assert_eq!(title.as_deref(), Some("T"));
        assert!(text.contains("Hello") && text.contains("World") && !text.contains("var x"));
    }

    #[test]
    fn browser_summary_lists_steps() {
        let s = browser_summary(&json!({"steps":[{"do":"open","url":"https://www.example.com/x"},{"do":"click","text":"Sign in"},{"do":"text"}]}));
        assert_eq!(s, "3 steps · open example.com, click “Sign in”, text");
    }

    #[test]
    fn mcp_aliases_are_sanitized_bounded_and_unique() {
        let mut taken = HashSet::new();
        assert_eq!(mcp_alias("everything", "get-sum", &taken), "mcp__everything__get-sum");
        assert_eq!(mcp_alias("fs", "read.file/v2 ö", &taken), "mcp__fs__read_file_v2__");
        let long = mcp_alias("server", &"x".repeat(100), &taken);
        assert_eq!(long.len(), 64);
        taken.insert(long.clone());
        let second = mcp_alias("server", &"x".repeat(120), &taken);
        assert_eq!(second.len(), 64);
        assert!(second.ends_with("_2"));
        taken.insert(second);
        assert!(mcp_alias("server", &"x".repeat(100), &taken).ends_with("_3"));
        assert!(long.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    }
}
