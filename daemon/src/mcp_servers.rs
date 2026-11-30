//! User-configured MCP servers (Settings → MCP servers): CRUD, the connection registry that owns
//! their clients (and stdio processes), and the Claude-Desktop style JSON import.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock};

use axum::extract::{Path, State};
use axum::Json;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};
use crate::mcp::{McpClient, StdioConfig};
use crate::state::{new_id, now, AppState, Shared};

static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,32}$").unwrap());

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ServerRow {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args_json: String,
    pub env_json: String,
    pub url: Option<String>,
    pub headers_json: String,
    pub enabled: bool,
    pub auto_approve: bool,
    pub created_at: String,
}

impl ServerRow {
    fn args(&self) -> Vec<String> {
        serde_json::from_str(&self.args_json).unwrap_or_default()
    }

    fn env(&self) -> BTreeMap<String, String> {
        serde_json::from_str(&self.env_json).unwrap_or_default()
    }

    fn headers(&self) -> BTreeMap<String, String> {
        serde_json::from_str(&self.headers_json).unwrap_or_default()
    }

    /// Everything that determines the connection; a change means a new client.
    fn fingerprint(&self) -> String {
        format!(
            "{}\0{}\0{}\0{}\0{}\0{}",
            self.transport,
            self.command.as_deref().unwrap_or_default(),
            self.args_json,
            self.env_json,
            self.url.as_deref().unwrap_or_default(),
            self.headers_json
        )
    }

    fn new_client(&self, http: &reqwest::Client) -> McpClient {
        if self.transport == "stdio" {
            McpClient::stdio(StdioConfig {
                command: self.command.clone().unwrap_or_default(),
                args: self.args(),
                env: self.env().into_iter().collect(),
            })
        } else {
            McpClient::http(self.url.clone().unwrap_or_default(), self.headers().into_iter().collect(), http.clone())
        }
    }
}

struct Entry {
    fingerprint: String,
    client: Arc<McpClient>,
    /// Tools from the last successful `tools/list`.
    tools: Option<Vec<Value>>,
    error: Option<String>,
}

/// Live clients of user servers by server id.
#[derive(Default)]
pub struct Registry {
    entries: std::sync::Mutex<HashMap<String, Entry>>,
}

impl Registry {
    fn client(&self, row: &ServerRow, http: &reqwest::Client) -> Arc<McpClient> {
        let fingerprint = row.fingerprint();
        let mut entries = self.entries.lock().unwrap();
        if let Some(e) = entries.get(&row.id).filter(|e| e.fingerprint == fingerprint) {
            return e.client.clone();
        }
        let client = Arc::new(row.new_client(http));
        let old = entries.insert(row.id.clone(), Entry { fingerprint, client: client.clone(), tools: None, error: None });
        if let Some(old) = old {
            tokio::spawn(async move { old.client.shutdown().await });
        }
        client
    }

    fn record(&self, id: &str, result: &Result<Vec<Value>, String>) {
        if let Some(e) = self.entries.lock().unwrap().get_mut(id) {
            match result {
                Ok(tools) => {
                    e.tools = Some(tools.clone());
                    e.error = None;
                }
                Err(err) => e.error = Some(err.clone()),
            }
        }
    }

    /// Notes a failed tool call so Settings shows the server in error.
    pub fn record_error(&self, id: &str, error: &str) {
        if let Some(e) = self.entries.lock().unwrap().get_mut(id) {
            e.error = Some(error.to_string());
        }
    }

    fn snapshot(&self, id: &str) -> (&'static str, Option<String>, Option<Vec<ToolInfo>>) {
        let entries = self.entries.lock().unwrap();
        let Some(e) = entries.get(id) else { return ("idle", None, None) };
        let tools = e.tools.as_ref().map(|ts| {
            ts.iter()
                .filter_map(|t| {
                    Some(ToolInfo {
                        name: t.get("name")?.as_str()?.to_string(),
                        description: t.get("description").and_then(Value::as_str).unwrap_or_default().to_string(),
                    })
                })
                .collect()
        });
        let status = if e.error.is_some() {
            "error"
        } else if e.tools.is_some() && e.client.is_running() {
            "connected"
        } else {
            "idle"
        };
        (status, e.error.clone(), tools)
    }

    /// Drops the server's client, stopping its process.
    pub async fn remove(&self, id: &str) {
        let entry = self.entries.lock().unwrap().remove(id);
        if let Some(e) = entry {
            e.client.shutdown().await;
        }
    }

    /// Stops every server process (daemon shutdown).
    pub async fn shutdown_all(&self) {
        let entries: Vec<Entry> = self.entries.lock().unwrap().drain().map(|(_, e)| e).collect();
        futures::future::join_all(entries.iter().map(|e| e.client.shutdown())).await;
    }
}

/// Connects (starting the process if needed) and lists the server's tools.
pub async fn connect(s: &AppState, row: &ServerRow) -> Result<(Arc<McpClient>, Vec<Value>), String> {
    let client = s.mcp_servers.client(row, &s.http);
    let result = client.list_tools().await;
    s.mcp_servers.record(&row.id, &result);
    result.map(|tools| (client, tools))
}

pub async fn all_rows(s: &AppState) -> ApiResult<Vec<ServerRow>> {
    Ok(sqlx::query_as("SELECT * FROM mcp_servers ORDER BY created_at, name").fetch_all(&s.db).await?)
}

async fn get_row(s: &AppState, id: &str) -> ApiResult<ServerRow> {
    sqlx::query_as("SELECT * FROM mcp_servers WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("MCP server"))
}

/// Rows for the given ids, in that order; unknown ids are skipped.
pub async fn rows_by_ids(s: &AppState, ids: &[String]) -> ApiResult<Vec<ServerRow>> {
    let mut rows: HashMap<String, ServerRow> = all_rows(s).await?.into_iter().map(|r| (r.id.clone(), r)).collect();
    Ok(ids.iter().filter_map(|id| rows.remove(id)).collect())
}

/// Whether the user allowed this server's tools to run without asking.
pub async fn auto_approved(s: &AppState, id: &str) -> bool {
    sqlx::query_scalar::<_, bool>("SELECT auto_approve FROM mcp_servers WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await
        .ok()
        .flatten()
        .unwrap_or(false)
}

pub async fn set_auto_approve(s: &AppState, id: &str) -> ApiResult<()> {
    sqlx::query("UPDATE mcp_servers SET auto_approve = 1 WHERE id = ?").bind(id).execute(&s.db).await?;
    Ok(())
}

#[derive(Serialize)]
pub struct ToolInfo {
    name: String,
    description: String,
}

#[derive(Serialize)]
pub struct ServerView {
    id: String,
    name: String,
    transport: String,
    command: Option<String>,
    args: Vec<String>,
    env: BTreeMap<String, String>,
    url: Option<String>,
    headers: BTreeMap<String, String>,
    enabled: bool,
    auto_approve: bool,
    created_at: String,
    /// `connected` | `error` | `idle` (not started or stopped).
    status: &'static str,
    error: Option<String>,
    /// Known once the server was reached.
    tools: Option<Vec<ToolInfo>>,
}

fn view(s: &AppState, row: ServerRow) -> ServerView {
    let (status, error, tools) = s.mcp_servers.snapshot(&row.id);
    ServerView {
        args: row.args(),
        env: row.env(),
        headers: row.headers(),
        id: row.id,
        name: row.name,
        transport: row.transport,
        command: row.command,
        url: row.url,
        enabled: row.enabled,
        auto_approve: row.auto_approve,
        created_at: row.created_at,
        status,
        error,
        tools,
    }
}

#[derive(Deserialize, Default)]
pub struct ServerInput {
    name: Option<String>,
    transport: Option<String>,
    command: Option<String>,
    args: Option<Vec<String>>,
    env: Option<BTreeMap<String, String>>,
    url: Option<String>,
    headers: Option<BTreeMap<String, String>>,
    enabled: Option<bool>,
    auto_approve: Option<bool>,
}

impl ServerInput {
    fn apply(self, row: &mut ServerRow) {
        if let Some(v) = self.name {
            row.name = v.trim().to_string();
        }
        if let Some(v) = self.transport {
            row.transport = v;
        }
        if let Some(v) = self.command {
            row.command = Some(v.trim().to_string());
        }
        if let Some(v) = self.args {
            row.args_json = serde_json::to_string(&v).unwrap_or_else(|_| "[]".into());
        }
        if let Some(v) = self.env {
            row.env_json = serde_json::to_string(&v).unwrap_or_else(|_| "{}".into());
        }
        if let Some(v) = self.url {
            row.url = Some(v.trim().to_string());
        }
        if let Some(v) = self.headers {
            row.headers_json = serde_json::to_string(&v).unwrap_or_else(|_| "{}".into());
        }
        if let Some(v) = self.enabled {
            row.enabled = v;
        }
        if let Some(v) = self.auto_approve {
            row.auto_approve = v;
        }
    }
}

/// Validates a row and clears the fields of the other transport.
fn normalize(row: &mut ServerRow) -> ApiResult<()> {
    if !NAME.is_match(&row.name) {
        return Err(ApiError::bad_request("invalid_name", "name must be 1-32 letters, digits, '-' or '_'"));
    }
    match row.transport.as_str() {
        "stdio" => {
            if row.command.as_deref().is_none_or(|c| c.trim().is_empty()) {
                return Err(ApiError::bad_request("invalid_command", "a stdio server needs a command"));
            }
            for k in row.env().keys() {
                if k.is_empty() || k.contains('=') || k.contains(char::is_whitespace) || k.contains('\0') {
                    return Err(ApiError::bad_request("invalid_env", format!("invalid environment variable name “{k}”")));
                }
            }
            row.url = None;
            row.headers_json = "{}".into();
        }
        "http" => {
            let url = row.url.as_deref().unwrap_or_default();
            let ok = reqwest::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some());
            if !ok {
                return Err(ApiError::bad_request("invalid_url", "an HTTP server needs an http(s) URL"));
            }
            for (k, v) in row.headers() {
                let valid = reqwest::header::HeaderName::from_bytes(k.as_bytes()).is_ok()
                    && reqwest::header::HeaderValue::from_str(&v).is_ok();
                if !valid {
                    return Err(ApiError::bad_request("invalid_header", format!("invalid header “{k}”")));
                }
            }
            row.command = None;
            row.args_json = "[]".into();
            row.env_json = "{}".into();
        }
        _ => return Err(ApiError::bad_request("invalid_transport", "transport must be \"stdio\" or \"http\"")),
    }
    Ok(())
}

async fn ensure_unique(s: &AppState, name: &str, id: &str) -> ApiResult<()> {
    let taken: Option<(String,)> =
        sqlx::query_as("SELECT id FROM mcp_servers WHERE name = ? AND id != ?").bind(name).bind(id).fetch_optional(&s.db).await?;
    match taken {
        Some(_) => Err(ApiError::conflict("name_taken", format!("an MCP server named “{name}” already exists"))),
        None => Ok(()),
    }
}

async fn insert(s: &AppState, row: &ServerRow) -> ApiResult<()> {
    sqlx::query(
        "INSERT INTO mcp_servers (id, name, transport, command, args_json, env_json, url, headers_json, enabled, auto_approve, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.id)
    .bind(&row.name)
    .bind(&row.transport)
    .bind(&row.command)
    .bind(&row.args_json)
    .bind(&row.env_json)
    .bind(&row.url)
    .bind(&row.headers_json)
    .bind(row.enabled)
    .bind(row.auto_approve)
    .bind(&row.created_at)
    .execute(&s.db)
    .await?;
    Ok(())
}

fn blank_row(name: String, transport: String) -> ServerRow {
    ServerRow {
        id: new_id(),
        name,
        transport,
        command: None,
        args_json: "[]".into(),
        env_json: "{}".into(),
        url: None,
        headers_json: "{}".into(),
        enabled: true,
        auto_approve: false,
        created_at: now(),
    }
}

pub async fn list(State(s): State<Shared>) -> ApiResult<Json<Vec<ServerView>>> {
    Ok(Json(all_rows(&s).await?.into_iter().map(|r| view(&s, r)).collect()))
}

pub async fn create(State(s): State<Shared>, Json(req): Json<ServerInput>) -> ApiResult<Json<ServerView>> {
    let mut row = blank_row(String::new(), String::new());
    req.apply(&mut row);
    normalize(&mut row)?;
    ensure_unique(&s, &row.name, &row.id).await?;
    insert(&s, &row).await?;
    Ok(Json(view(&s, row)))
}

pub async fn update(State(s): State<Shared>, Path(id): Path<String>, Json(req): Json<ServerInput>) -> ApiResult<Json<ServerView>> {
    let old = get_row(&s, &id).await?;
    let mut row = old.clone();
    req.apply(&mut row);
    normalize(&mut row)?;
    ensure_unique(&s, &row.name, &row.id).await?;
    sqlx::query(
        "UPDATE mcp_servers SET name = ?, transport = ?, command = ?, args_json = ?, env_json = ?, url = ?, headers_json = ?,
         enabled = ?, auto_approve = ? WHERE id = ?",
    )
    .bind(&row.name)
    .bind(&row.transport)
    .bind(&row.command)
    .bind(&row.args_json)
    .bind(&row.env_json)
    .bind(&row.url)
    .bind(&row.headers_json)
    .bind(row.enabled)
    .bind(row.auto_approve)
    .bind(&row.id)
    .execute(&s.db)
    .await?;
    // Edited or disabled: stop the running connection; the next use starts the new configuration.
    if old.fingerprint() != row.fingerprint() || old.name != row.name || !row.enabled {
        s.mcp_servers.remove(&id).await;
    }
    Ok(Json(view(&s, row)))
}

pub async fn remove(State(s): State<Shared>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let r = sqlx::query("DELETE FROM mcp_servers WHERE id = ?").bind(&id).execute(&s.db).await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("MCP server"));
    }
    s.mcp_servers.remove(&id).await;
    Ok(Json(json!({ "ok": true })))
}

/// Connects and lists tools; a disabled server is stopped again afterwards.
pub async fn test(State(s): State<Shared>, Path(id): Path<String>) -> ApiResult<Json<ServerView>> {
    let row = get_row(&s, &id).await?;
    let result = connect(&s, &row).await;
    let v = view(&s, row.clone());
    if !row.enabled {
        s.mcp_servers.remove(&id).await;
    }
    match result {
        Ok(_) => Ok(Json(v)),
        Err(e) => Err(ApiError::upstream(format!("{}: {e}", row.name))),
    }
}

// ---------- import ----------

/// One server of a pasted config.
#[derive(Debug, PartialEq)]
struct Imported {
    name: String,
    transport: &'static str,
    command: Option<String>,
    args: Vec<String>,
    env: BTreeMap<String, String>,
    url: Option<String>,
    headers: BTreeMap<String, String>,
    enabled: bool,
}

fn sanitize_name(name: &str) -> String {
    let clean: String =
        name.trim().chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' }).take(32).collect();
    clean.trim_matches('-').to_string()
}

fn string_map(v: Option<&Value>) -> BTreeMap<String, String> {
    v.and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .map(|(k, v)| (k.clone(), v.as_str().map(String::from).unwrap_or_else(|| v.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

/// Parses `{"mcpServers": {name: {command, args, env} | {url, headers}}}` (also `servers` or the bare
/// map). Each entry is the server or `(name, reason)` when it cannot be imported.
fn parse_import(v: &Value) -> Result<Vec<Result<Imported, (String, String)>>, String> {
    let map = v
        .get("mcpServers")
        .or_else(|| v.get("servers"))
        .unwrap_or(v)
        .as_object()
        .filter(|m| m.values().all(Value::is_object))
        .ok_or_else(|| "expected {\"mcpServers\": {\"name\": {…}}}".to_string())?;
    if map.is_empty() {
        return Err("no servers in the pasted JSON".into());
    }
    Ok(map
        .iter()
        .map(|(raw, cfg)| {
            let name = sanitize_name(raw);
            if name.is_empty() {
                return Err((raw.clone(), "invalid name".into()));
            }
            let kind = cfg.get("type").or_else(|| cfg.get("transport")).and_then(Value::as_str).unwrap_or_default();
            if kind == "sse" {
                return Err((name, "the legacy SSE transport is not supported; use the server's Streamable HTTP URL".into()));
            }
            let enabled = !cfg.get("disabled").and_then(Value::as_bool).unwrap_or(false);
            let str_of = |key: &str| cfg.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from);
            if let Some(command) = str_of("command") {
                let args = cfg
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string())).collect())
                    .unwrap_or_default();
                return Ok(Imported {
                    name,
                    transport: "stdio",
                    command: Some(command),
                    args,
                    env: string_map(cfg.get("env")),
                    url: None,
                    headers: BTreeMap::new(),
                    enabled,
                });
            }
            if let Some(url) = str_of("url").or_else(|| str_of("serverUrl")) {
                return Ok(Imported {
                    name,
                    transport: "http",
                    command: None,
                    args: vec![],
                    env: BTreeMap::new(),
                    url: Some(url),
                    headers: string_map(cfg.get("headers")),
                    enabled,
                });
            }
            Err((name, "needs a \"command\" or a \"url\"".into()))
        })
        .collect())
}

#[derive(Serialize)]
pub struct Skipped {
    name: String,
    reason: String,
}

#[derive(Serialize)]
pub struct ImportResult {
    created: Vec<ServerView>,
    skipped: Vec<Skipped>,
}

pub async fn import(State(s): State<Shared>, Json(body): Json<Value>) -> ApiResult<Json<ImportResult>> {
    let entries = parse_import(&body).map_err(|e| ApiError::bad_request("invalid_import", e))?;
    let mut out = ImportResult { created: vec![], skipped: vec![] };
    for entry in entries {
        let imp = match entry {
            Ok(imp) => imp,
            Err((name, reason)) => {
                out.skipped.push(Skipped { name, reason });
                continue;
            }
        };
        let mut row = blank_row(imp.name.clone(), imp.transport.into());
        row.command = imp.command;
        row.args_json = serde_json::to_string(&imp.args)?;
        row.env_json = serde_json::to_string(&imp.env)?;
        row.url = imp.url;
        row.headers_json = serde_json::to_string(&imp.headers)?;
        row.enabled = imp.enabled;
        if let Err(e) = normalize(&mut row) {
            out.skipped.push(Skipped { name: imp.name, reason: e.message });
            continue;
        }
        if ensure_unique(&s, &row.name, &row.id).await.is_err() {
            out.skipped.push(Skipped { name: imp.name, reason: "a server with this name already exists".into() });
            continue;
        }
        insert(&s, &row).await?;
        out.created.push(view(&s, row));
    }
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_desktop_config() {
        let v = json!({
            "mcpServers": {
                "everything": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"], "env": { "DEBUG": "1", "PORT": 3000 } },
                "remote api": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer x" } },
                "old": { "type": "sse", "url": "https://example.com/sse" },
                "broken": { "args": [] },
                "off": { "command": "uvx", "args": ["mcp-server-time"], "disabled": true }
            }
        });
        let entries = parse_import(&v).unwrap();
        assert_eq!(entries.len(), 5);
        let by_name = |n: &str| {
            entries
                .iter()
                .find(|e| match e {
                    Ok(i) => i.name == n,
                    Err((name, _)) => name == n,
                })
                .unwrap()
        };
        let everything = by_name("everything").as_ref().unwrap();
        assert_eq!(everything.transport, "stdio");
        assert_eq!(everything.command.as_deref(), Some("npx"));
        assert_eq!(everything.args, vec!["-y", "@modelcontextprotocol/server-everything"]);
        assert_eq!(everything.env.get("PORT").map(String::as_str), Some("3000"));
        let remote = by_name("remote-api").as_ref().unwrap();
        assert_eq!((remote.transport, remote.url.as_deref()), ("http", Some("https://example.com/mcp")));
        assert_eq!(remote.headers.get("Authorization").map(String::as_str), Some("Bearer x"));
        assert!(by_name("old").is_err());
        assert!(by_name("broken").is_err());
        assert!(!by_name("off").as_ref().unwrap().enabled);
    }

    #[test]
    fn import_accepts_bare_map_and_rejects_garbage() {
        let entries = parse_import(&json!({ "time": { "command": "uvx", "args": ["mcp-server-time"] } })).unwrap();
        assert_eq!(entries[0].as_ref().unwrap().name, "time");
        assert!(parse_import(&json!({ "mcpServers": {} })).is_err());
        assert!(parse_import(&json!([1, 2])).is_err());
        assert!(parse_import(&json!({ "mcpServers": { "x": "npx" } })).is_err());
    }

    #[test]
    fn sanitizes_names() {
        assert_eq!(sanitize_name(" brave search "), "brave-search");
        assert_eq!(sanitize_name("@scope/pkg"), "scope-pkg");
        assert_eq!(sanitize_name("a".repeat(40).as_str()).len(), 32);
        assert_eq!(sanitize_name("!!!"), "");
    }

    #[test]
    fn validates_rows() {
        let mut row = blank_row("fs".into(), "stdio".into());
        assert!(normalize(&mut row).is_err());
        row.command = Some("npx".into());
        row.url = Some("https://x".into());
        normalize(&mut row).unwrap();
        assert_eq!(row.url, None);

        let mut row = blank_row("web".into(), "http".into());
        row.url = Some("ftp://example.com".into());
        assert!(normalize(&mut row).is_err());
        row.url = Some("http://127.0.0.1:3001/mcp".into());
        normalize(&mut row).unwrap();

        let mut row = blank_row("bad name".into(), "stdio".into());
        row.command = Some("x".into());
        assert!(normalize(&mut row).is_err());
    }
}
