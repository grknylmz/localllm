//! Approval prompts before tool calls run. The setting `tool_approval` picks the policy; a chat
//! stream that needs a decision registers a waiter here and the UI answers it through
//! `POST /api/tool-approvals/{id}`.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::error::{ApiError, ApiResult};
use crate::settings::get_setting;
use crate::state::{AppState, Shared};

pub const SETTING_KEY: &str = "tool_approval";
const TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Mode {
    /// Ask for browser, MCP tools and workspace writes/commands; web search / fetch and workspace
    /// reads run freely.
    Ask,
    /// Ask for every tool.
    Always,
    Never,
}

impl Mode {
    pub fn parse(s: &str) -> Option<Mode> {
        match s {
            "ask" => Some(Mode::Ask),
            "always" => Some(Mode::Always),
            "never" => Some(Mode::Never),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Ask => "ask",
            Mode::Always => "always",
            Mode::Never => "never",
        }
    }
}

pub async fn mode(s: &AppState) -> Mode {
    get_setting(s, SETTING_KEY).await.ok().flatten().and_then(|v| Mode::parse(&v)).unwrap_or(Mode::Ask)
}

/// What a tool call reaches.
#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    Web,
    Browser,
    Mcp { server_id: String, server: String },
    /// A workspace tool; `root` is the canonical folder, `mutating` for writes, edits and commands.
    Workspace { root: String, mutating: bool },
}

impl Kind {
    fn as_str(&self) -> &'static str {
        match self {
            Kind::Web => "web",
            Kind::Browser => "browser",
            Kind::Mcp { .. } => "mcp",
            Kind::Workspace { .. } => "workspace",
        }
    }
}

/// Whether a call needs the user's go-ahead; `allowed` is a standing permission (server
/// auto-approve, or "always allow" for the browser or a workspace this session).
fn needs_approval(mode: Mode, kind: &Kind, allowed: bool) -> bool {
    match mode {
        Mode::Never => false,
        _ if allowed => false,
        Mode::Always => true,
        Mode::Ask => !matches!(kind, Kind::Web | Kind::Workspace { mutating: false, .. }),
    }
}

struct Waiter {
    tx: oneshot::Sender<bool>,
    kind: Kind,
}

/// Pending decisions by approval id.
#[derive(Default)]
pub struct Approvals {
    pending: std::sync::Mutex<HashMap<String, Waiter>>,
    /// "Always allow" given for the browser; lasts until the daemon restarts.
    browser_allowed: AtomicBool,
    /// Workspace roots given "always allow"; lasts until the daemon restarts.
    workspace_allowed: std::sync::Mutex<HashSet<String>>,
}

pub enum Verdict {
    Approved,
    Declined,
    TimedOut,
}

/// A registered prompt. Dropping it (e.g. the chat stream was dropped) withdraws the prompt.
pub struct Request {
    pub id: String,
    kind: Kind,
    rx: oneshot::Receiver<bool>,
    s: Shared,
}

impl Request {
    /// MCP server name for MCP tools.
    pub fn server(&self) -> Option<String> {
        match &self.kind {
            Kind::Mcp { server, .. } => Some(server.clone()),
            _ => None,
        }
    }

    /// Workspace folder for workspace tools.
    pub fn workspace(&self) -> Option<String> {
        match &self.kind {
            Kind::Workspace { root, .. } => Some(root.clone()),
            _ => None,
        }
    }

    pub fn kind(&self) -> &'static str {
        self.kind.as_str()
    }

    pub async fn wait(mut self) -> Verdict {
        match tokio::time::timeout(TIMEOUT, &mut self.rx).await {
            Ok(Ok(true)) => Verdict::Approved,
            Ok(_) => Verdict::Declined,
            Err(_) => Verdict::TimedOut,
        }
    }
}

impl Drop for Request {
    fn drop(&mut self) {
        self.s.approvals.pending.lock().unwrap().remove(&self.id);
    }
}

/// Approval id: the tool call id (made URL-safe) plus a random suffix.
fn approval_id(call_id: &str) -> String {
    let base: String = call_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').take(48).collect();
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    format!("{base}-{}", &suffix[..12])
}

/// Registers a prompt when the call of `kind` needs approval under the policy: the chat's own
/// `mode` when it sets one, else the `tool_approval` setting.
pub async fn request(s: &Shared, kind: Option<Kind>, call_id: &str, mode: Option<Mode>) -> Option<Request> {
    let kind = kind?;
    let mode = match mode {
        Some(m) => m,
        None => self::mode(s).await,
    };
    if mode == Mode::Never {
        return None;
    }
    let allowed = match &kind {
        Kind::Web => false,
        Kind::Browser => s.approvals.browser_allowed.load(Ordering::Relaxed),
        Kind::Mcp { server_id, .. } => crate::mcp_servers::auto_approved(s, server_id).await,
        Kind::Workspace { root, .. } => {
            let allowed = s.approvals.workspace_allowed.lock().unwrap().contains(root);
            allowed
        }
    };
    if !needs_approval(mode, &kind, allowed) {
        return None;
    }
    let id = approval_id(call_id);
    let (tx, rx) = oneshot::channel();
    s.approvals.pending.lock().unwrap().insert(id.clone(), Waiter { tx, kind: kind.clone() });
    Some(Request { id, kind, rx, s: s.clone() })
}

#[derive(Deserialize)]
pub struct Decision {
    approve: bool,
    /// Approve future calls too: sets the MCP server's auto-approve, or allows the browser or the
    /// workspace folder for this daemon session.
    #[serde(default)]
    always: bool,
}

pub async fn decide(State(s): State<Shared>, Path(id): Path<String>, Json(d): Json<Decision>) -> ApiResult<Json<Value>> {
    let waiter = s
        .approvals
        .pending
        .lock()
        .unwrap()
        .remove(&id)
        .ok_or_else(|| ApiError::not_found("pending tool approval"))?;
    if d.approve && d.always {
        match &waiter.kind {
            Kind::Mcp { server_id, .. } => crate::mcp_servers::set_auto_approve(&s, server_id).await?,
            Kind::Browser => s.approvals.browser_allowed.store(true, Ordering::Relaxed),
            Kind::Workspace { root, .. } => {
                s.approvals.workspace_allowed.lock().unwrap().insert(root.clone());
            }
            Kind::Web => {}
        }
    }
    let _ = waiter.tx.send(d.approve);
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy() {
        let mcp = Kind::Mcp { server_id: "1".into(), server: "fs".into() };
        assert!(!needs_approval(Mode::Ask, &Kind::Web, false));
        assert!(needs_approval(Mode::Ask, &Kind::Browser, false));
        assert!(needs_approval(Mode::Ask, &mcp, false));
        assert!(!needs_approval(Mode::Ask, &mcp, true));
        assert!(needs_approval(Mode::Always, &Kind::Web, false));
        assert!(!needs_approval(Mode::Always, &Kind::Browser, true));
        assert!(!needs_approval(Mode::Never, &mcp, false));
        let read = Kind::Workspace { root: "/p".into(), mutating: false };
        let write = Kind::Workspace { root: "/p".into(), mutating: true };
        assert!(!needs_approval(Mode::Ask, &read, false));
        assert!(needs_approval(Mode::Ask, &write, false));
        assert!(!needs_approval(Mode::Ask, &write, true));
        assert!(needs_approval(Mode::Always, &read, false));
    }

    #[test]
    fn approval_ids_are_url_safe_and_unique() {
        let a = approval_id("call/0 x");
        let b = approval_id("call/0 x");
        assert_ne!(a, b);
        assert!(a.starts_with("call0x-"));
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }
}
