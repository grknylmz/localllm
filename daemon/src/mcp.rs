//! Minimal Model Context Protocol client with two transports:
//! - Streamable HTTP (JSON-RPC POSTs whose reply is either `application/json` or a short
//!   `text/event-stream`): the keyless Exa web tools, rly browser sessions and user HTTP servers.
//! - stdio (a child process speaking newline-delimited JSON-RPC): user-configured local servers
//!   such as `npx -y @modelcontextprotocol/server-everything`.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex};

const PROTOCOL_VERSION: &str = "2025-06-18";
const HTTP_INIT_TIMEOUT: Duration = Duration::from_secs(20);
/// The first start of an `npx -y …` / `uvx …` server may download packages.
const STDIO_INIT_TIMEOUT: Duration = Duration::from_secs(90);
const LIST_TIMEOUT: Duration = Duration::from_secs(30);
const STDERR_LINES: usize = 40;

pub struct McpClient {
    transport: Transport,
    next_id: AtomicU64,
}

enum Transport {
    Http(HttpTransport),
    Stdio(StdioTransport),
}

/// Text and error flag of a `tools/call` result. Image parts are counted, not returned.
pub struct ToolReply {
    pub text: String,
    pub is_error: bool,
    pub images: usize,
}

impl McpClient {
    /// Streamable HTTP server; `headers` are sent with every request (e.g. `Authorization`).
    pub fn http(url: String, headers: Vec<(String, String)>, http: reqwest::Client) -> Self {
        Self {
            transport: Transport::Http(HttpTransport { url, headers, http, session: Mutex::new(None) }),
            next_id: AtomicU64::new(1),
        }
    }

    /// Local server process, started on first use and restarted on the next use after it exits.
    pub fn stdio(config: StdioConfig) -> Self {
        Self {
            transport: Transport::Stdio(StdioTransport { config, proc: Mutex::new(None), stderr: Default::default() }),
            next_id: AtomicU64::new(1),
        }
    }

    fn id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        match &self.transport {
            Transport::Http(t) => t.request(&self.next_id, method, params, timeout).await,
            Transport::Stdio(t) => t.request(self, method, params, timeout).await,
        }
    }

    pub async fn list_tools(&self) -> Result<Vec<Value>, String> {
        let result = self.request("tools/list", json!({}), LIST_TIMEOUT).await?;
        Ok(result.get("tools").and_then(Value::as_array).cloned().unwrap_or_default())
    }

    pub async fn call_tool(&self, name: &str, arguments: Value, timeout: Duration) -> Result<ToolReply, String> {
        let result = self.request("tools/call", json!({ "name": name, "arguments": arguments }), timeout).await?;
        let mut text = String::new();
        let mut images = 0;
        for part in result.get("content").and_then(Value::as_array).into_iter().flatten() {
            let piece = match part.get("type").and_then(Value::as_str) {
                Some("text") => part.get("text").and_then(Value::as_str).unwrap_or_default().to_string(),
                Some("image") => {
                    images += 1;
                    continue;
                }
                Some("resource") => match part.pointer("/resource/text").and_then(Value::as_str) {
                    Some(t) => t.to_string(),
                    None => continue,
                },
                Some("resource_link") => {
                    format!("[resource: {}]", part.get("uri").and_then(Value::as_str).unwrap_or_default())
                }
                _ => continue,
            };
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&piece);
        }
        if text.is_empty() {
            if let Some(structured) = result.get("structuredContent") {
                text = structured.to_string();
            }
        }
        Ok(ToolReply { text, is_error: result.get("isError").and_then(Value::as_bool).unwrap_or(false), images })
    }

    /// Whether the server is connected: an initialized HTTP session or a live process.
    pub fn is_running(&self) -> bool {
        match &self.transport {
            Transport::Http(t) => t.session.try_lock().is_ok_and(|g| g.is_some()),
            Transport::Stdio(t) => t.proc.try_lock().is_ok_and(|mut g| g.as_mut().is_some_and(StdioProc::is_alive)),
        }
    }

    /// Stops a stdio server process (TERM, then KILL after a grace period) or forgets the HTTP session.
    pub async fn shutdown(&self) {
        match &self.transport {
            Transport::Http(t) => *t.session.lock().await = None,
            Transport::Stdio(t) => {
                let proc = t.proc.lock().await.take();
                if let Some(p) = proc {
                    p.shutdown().await;
                }
            }
        }
    }
}

// ---------- Streamable HTTP ----------

struct HttpTransport {
    url: String,
    headers: Vec<(String, String)>,
    http: reqwest::Client,
    /// `None` until initialized; `Some(None)` when the server issued no session id.
    session: Mutex<Option<Option<String>>>,
}

impl HttpTransport {
    async fn post(&self, body: &Value, session: Option<&str>, timeout: Duration) -> Result<(Option<String>, Option<Value>), String> {
        let mut req = self
            .http
            .post(&self.url)
            .timeout(timeout)
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", PROTOCOL_VERSION)
            .json(body);
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(sid) = session {
            req = req.header("Mcp-Session-Id", sid);
        }
        let resp = req.send().await.map_err(|e| format!("request failed: {e}"))?;
        let status = resp.status();
        let sid = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(String::from);
        let is_sse = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|c| c.starts_with("text/event-stream"));
        let text = resp.text().await.map_err(|e| format!("reading reply failed: {e}"))?;
        if !status.is_success() {
            let detail: String = text.chars().take(300).collect();
            return Err(format!("HTTP {status}: {}", detail.trim()));
        }
        let id = body.get("id").cloned();
        if id.is_none() || text.trim().is_empty() {
            return Ok((sid, None));
        }
        let reply = if is_sse {
            text.lines()
                .filter_map(|l| l.strip_prefix("data:"))
                .filter_map(|d| serde_json::from_str::<Value>(d.trim()).ok())
                .find(|m| m.get("id") == id.as_ref())
        } else {
            serde_json::from_str::<Value>(&text).ok()
        };
        let reply = reply.ok_or_else(|| "no JSON-RPC reply in response".to_string())?;
        if let Some(err) = reply.get("error") {
            return Err(rpc_error_message(err));
        }
        Ok((sid, reply.get("result").cloned()))
    }

    /// Initializes once; servers that need no session keep working without one.
    async fn session(&self, ids: &AtomicU64) -> Result<Option<String>, String> {
        let mut guard = self.session.lock().await;
        if let Some(s) = guard.as_ref() {
            return Ok(s.clone());
        }
        let init = initialize_request(ids.fetch_add(1, Ordering::Relaxed));
        let (sid, _) = self.post(&init, None, HTTP_INIT_TIMEOUT).await?;
        // Best effort: some servers answer notifications with 202 and no body.
        let _ = self.post(&initialized_notification(), sid.as_deref(), Duration::from_secs(10)).await;
        *guard = Some(sid.clone());
        Ok(sid)
    }

    async fn request(&self, ids: &AtomicU64, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let sid = self.session(ids).await?;
        let body = json!({ "jsonrpc": "2.0", "id": ids.fetch_add(1, Ordering::Relaxed), "method": method, "params": params });
        match self.post(&body, sid.as_deref(), timeout).await {
            Ok((_, Some(result))) => Ok(result),
            Ok((_, None)) => Err("empty reply".into()),
            Err(e) if e.contains("HTTP 404") && sid.is_some() => {
                // Session expired: re-initialize once and retry.
                *self.session.lock().await = None;
                let sid = self.session(ids).await?;
                self.post(&body, sid.as_deref(), timeout).await?.1.ok_or_else(|| "empty reply".into())
            }
            Err(e) => Err(e),
        }
    }
}

fn initialize_request(id: u64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "LocalLLM", "version": env!("CARGO_PKG_VERSION") }
        }
    })
}

fn initialized_notification() -> Value {
    json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
}

fn rpc_error_message(err: &Value) -> String {
    let msg = err.get("message").and_then(Value::as_str).unwrap_or("unknown error");
    match err.get("data").and_then(Value::as_str) {
        Some(data) if !data.is_empty() && data != msg => format!("{msg}: {data}"),
        _ => msg.to_string(),
    }
}

// ---------- stdio ----------

/// How to launch a stdio server. `env` is applied over the daemon's own environment.
#[derive(Debug, Clone, PartialEq)]
pub struct StdioConfig {
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

struct StdioTransport {
    config: StdioConfig,
    proc: Mutex<Option<StdioProc>>,
    /// Recent stderr lines of the current process, quoted in error messages.
    stderr: Arc<std::sync::Mutex<VecDeque<String>>>,
}

type Reply = Result<Value, String>;
type PendingMap = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Reply>>>>;

/// A running, initialized server process. Its process group is killed when this is dropped.
struct StdioProc {
    child: Child,
    pid: Option<u32>,
    out: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    alive: Arc<AtomicBool>,
}

/// One newline-delimited JSON-RPC message from a server.
#[derive(Debug, PartialEq)]
enum Frame {
    Response { id: u64, result: Reply },
    /// Server-to-client request (e.g. `ping`), which needs an answer.
    Request { id: Value, method: String },
    /// Notifications, logging written to stdout, and anything unparseable.
    Other,
}

fn parse_frame(line: &str) -> Frame {
    let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { return Frame::Other };
    if let Some(method) = v.get("method").and_then(Value::as_str) {
        return match v.get("id") {
            Some(id) if !id.is_null() => Frame::Request { id: id.clone(), method: method.to_string() },
            _ => Frame::Other,
        };
    }
    let id = match v.get("id") {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(s)) => s.parse().ok(),
        _ => None,
    };
    let Some(id) = id else { return Frame::Other };
    if let Some(err) = v.get("error") {
        return Frame::Response { id, result: Err(rpc_error_message(err)) };
    }
    match v.get("result") {
        Some(result) => Frame::Response { id, result: Ok(result.clone()) },
        None => Frame::Other,
    }
}

/// `PATH` for server processes: the given one plus the usual tool directories, which a GUI app's
/// environment lacks (so `npx`, `uvx`, `docker` resolve).
pub(crate) fn search_path(base: Option<&str>) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs: Vec<String> = base
        .unwrap_or("/usr/bin:/bin:/usr/sbin:/sbin")
        .split(':')
        .filter(|d| !d.is_empty())
        .map(String::from)
        .collect();
    for extra in ["/opt/homebrew/bin".to_string(), "/usr/local/bin".into(), format!("{home}/.local/bin"), format!("{home}/.cargo/bin")] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs.join(":")
}

fn expand_home(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(rest),
        None => PathBuf::from(p),
    }
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Resolves a bare command name against `path`; paths are taken as given.
pub(crate) fn resolve_command(command: &str, path: &str) -> Option<PathBuf> {
    if command.contains('/') {
        let p = expand_home(command);
        return is_executable(&p).then_some(p);
    }
    path.split(':').map(|d| expand_home(d).join(command)).find(|p| is_executable(p))
}

impl StdioTransport {
    fn stderr_tail(&self, lines: usize) -> String {
        let ring = self.stderr.lock().unwrap();
        let skip = ring.len().saturating_sub(lines);
        ring.iter().skip(skip).cloned().collect::<Vec<_>>().join("\n")
    }

    fn exited(&self) -> String {
        let tail = self.stderr_tail(6);
        if tail.is_empty() {
            "the server process exited".into()
        } else {
            format!("the server process exited: {tail}")
        }
    }

    fn spawn(&self) -> Result<StdioProc, String> {
        let cfg = &self.config;
        let base = cfg.env.iter().rev().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone()).or_else(|| std::env::var("PATH").ok());
        let path = search_path(base.as_deref());
        let program = resolve_command(cfg.command.trim(), &path)
            .ok_or_else(|| format!("command not found: {0}; enter its full path (see `which {0}` in a terminal)", cfg.command.trim()))?;
        let mut cmd = Command::new(&program);
        cmd.args(&cfg.args)
            .envs(cfg.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .env("PATH", &path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            // Own process group, so `npx`/`uvx` wrappers and their children are stopped together.
            .process_group(0);
        let mut child = cmd.spawn().map_err(|e| format!("could not start {}: {e}", program.display()))?;
        let pid = child.id();
        let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            return Err("could not open the server's stdio pipes".into());
        };
        self.stderr.lock().unwrap().clear();
        let alive = Arc::new(AtomicBool::new(true));
        let pending: PendingMap = Default::default();
        let (out, mut rx) = mpsc::unbounded_channel::<String>();

        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = rx.recv().await {
                let mut bytes = line.into_bytes();
                bytes.push(b'\n');
                if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        {
            let (pending, alive, out) = (pending.clone(), alive.clone(), out.clone());
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    match parse_frame(&String::from_utf8_lossy(&buf)) {
                        Frame::Response { id, result } => {
                            if let Some(tx) = pending.lock().unwrap().remove(&id) {
                                let _ = tx.send(result);
                            }
                        }
                        Frame::Request { id, method } => {
                            let reply = if method == "ping" {
                                json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                            } else {
                                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("method not supported: {method}") } })
                            };
                            let _ = out.send(reply.to_string());
                        }
                        Frame::Other => {}
                    }
                }
                alive.store(false, Ordering::SeqCst);
                // Fails every waiter at once instead of letting them run into their timeouts.
                pending.lock().unwrap().clear();
            });
        }

        {
            let ring = self.stderr.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let line = String::from_utf8_lossy(&buf).trim_end().to_string();
                    if line.is_empty() {
                        continue;
                    }
                    let mut ring = ring.lock().unwrap();
                    if ring.len() >= STDERR_LINES {
                        ring.pop_front();
                    }
                    ring.push_back(line);
                }
            });
        }

        Ok(StdioProc { child, pid, out, pending, alive })
    }

    /// Spawns the process and runs the initialize handshake.
    async fn start(&self, client: &McpClient) -> Result<StdioProc, String> {
        let proc = self.spawn()?;
        let id = client.id();
        let reply = match proc.send(id, &initialize_request(id)) {
            Ok(rx) => self.wait(&proc.pending, &proc.out, id, rx, STDIO_INIT_TIMEOUT).await,
            Err(e) => Err(e),
        };
        if let Err(e) = reply {
            proc.shutdown().await;
            return Err(format!("initialize failed: {e}"));
        }
        let _ = proc.out.send(initialized_notification().to_string());
        Ok(proc)
    }

    async fn wait(
        &self,
        pending: &PendingMap,
        out: &mpsc::UnboundedSender<String>,
        id: u64,
        rx: oneshot::Receiver<Reply>,
        timeout: Duration,
    ) -> Reply {
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(self.exited()),
            Err(_) => {
                pending.lock().unwrap().remove(&id);
                let cancel = json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": id, "reason": "timeout" } });
                let _ = out.send(cancel.to_string());
                Err(format!("no reply within {}s", timeout.as_secs()))
            }
        }
    }

    async fn request(&self, client: &McpClient, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let (rx, id, pending, out) = {
            let mut guard = self.proc.lock().await;
            if !guard.as_mut().is_some_and(StdioProc::is_alive) {
                // Dropping a dead process kills what is left of its group.
                guard.take();
                *guard = Some(self.start(client).await?);
            }
            let proc = guard.as_ref().expect("started above");
            let id = client.id();
            let rx = proc.send(id, &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
            (rx, id, proc.pending.clone(), proc.out.clone())
        };
        self.wait(&pending, &out, id, rx, timeout).await
    }
}

impl StdioProc {
    fn is_alive(&mut self) -> bool {
        self.alive.load(Ordering::SeqCst) && matches!(self.child.try_wait(), Ok(None))
    }

    fn send(&self, id: u64, msg: &Value) -> Result<oneshot::Receiver<Reply>, String> {
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if !self.alive.load(Ordering::SeqCst) || self.out.send(msg.to_string()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err("the server process is not running".into());
        }
        Ok(rx)
    }

    fn signal_group(&self, sig: i32) {
        if let Some(pid) = self.pid {
            // SAFETY: plain kill(2) on the process group this process leads.
            unsafe {
                libc::kill(-(pid as i32), sig);
            }
        }
    }

    async fn shutdown(mut self) {
        self.signal_group(libc::SIGTERM);
        if tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await.is_err() {
            self.signal_group(libc::SIGKILL);
            let _ = self.child.kill().await;
        } else {
            // Children of the server (npx → node) may outlive it.
            self.signal_group(libc::SIGKILL);
        }
        self.pid = None;
    }
}

impl Drop for StdioProc {
    fn drop(&mut self) {
        self.signal_group(libc::SIGKILL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_parse() {
        assert_eq!(
            parse_frame(r#"{"jsonrpc":"2.0","id":3,"result":{"tools":[]}}"#),
            Frame::Response { id: 3, result: Ok(json!({ "tools": [] })) }
        );
        assert_eq!(
            parse_frame(r#"{"jsonrpc":"2.0","id":"7","error":{"code":-32602,"message":"bad args","data":"x is required"}}"#),
            Frame::Response { id: 7, result: Err("bad args: x is required".into()) }
        );
        assert_eq!(
            parse_frame(r#"{"jsonrpc":"2.0","id":"srv-1","method":"ping"}"#),
            Frame::Request { id: json!("srv-1"), method: "ping".into() }
        );
        assert_eq!(parse_frame(r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#), Frame::Other);
        assert_eq!(parse_frame("Starting server on stdio...\n"), Frame::Other);
        assert_eq!(parse_frame(""), Frame::Other);
    }

    #[test]
    fn search_path_adds_tool_dirs_once() {
        let p = search_path(Some("/usr/bin:/opt/homebrew/bin"));
        let dirs: Vec<&str> = p.split(':').collect();
        assert_eq!(dirs[0], "/usr/bin");
        assert_eq!(dirs.iter().filter(|d| **d == "/opt/homebrew/bin").count(), 1);
        assert!(dirs.contains(&"/usr/local/bin"));
        assert!(dirs.iter().any(|d| d.ends_with("/.cargo/bin")));
    }

    #[test]
    fn resolves_commands_on_path() {
        assert_eq!(resolve_command("sh", "/nonexistent:/bin"), Some(PathBuf::from("/bin/sh")));
        assert_eq!(resolve_command("/bin/sh", ""), Some(PathBuf::from("/bin/sh")));
        assert_eq!(resolve_command("definitely-not-a-command-xyz", "/bin:/usr/bin"), None);
    }

    #[tokio::test]
    async fn stdio_round_trip_and_restart() {
        // A tiny line-oriented server: answers initialize, tools/list, and exits on tools/call.
        let script = r#"while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"initialize"'*) echo "log line on stdout"; printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}\n' "$id" ;;
    *'"tools/list"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}}]}}\n' "$id" ;;
    *'"tools/call"'*) echo "bye" >&2; exit 1 ;;
  esac
done"#;
        let client = McpClient::stdio(StdioConfig { command: "sh".into(), args: vec!["-c".into(), script.into()], env: vec![] });
        let tools = client.list_tools().await.unwrap();
        assert_eq!(tools[0]["name"], "echo");
        assert!(client.is_running());
        let err = client.call_tool("echo", json!({}), Duration::from_secs(5)).await.err().unwrap();
        assert!(err.contains("exited"), "{err}");
        // The next use restarts the process.
        assert_eq!(client.list_tools().await.unwrap().len(), 1);
        client.shutdown().await;
        assert!(!client.is_running());
    }
}
