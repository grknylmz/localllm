//! Terminal sessions owned by the daemon: a PTY per session, an output ring for replay, and a
//! WebSocket that streams it to the renderer's xterm.js.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as UrlPath, State};
use axum::response::Response;
use portable_pty::{CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use tokio::sync::{broadcast, watch};

use crate::error::{ApiError, ApiResult};
use crate::state::{now, Shared};

/// Output kept for replay when a terminal (re)attaches.
const RING_BYTES: usize = 2 * 1024 * 1024;

/// Output this soon after input is the terminal echoing it, not the agent working.
const ECHO_WINDOW: Duration = Duration::from_millis(300);
/// Work is judged by the output of the last `WORK_WINDOW`: at least `WORK_BYTES` means busy.
const WORK_WINDOW: Duration = Duration::from_millis(2500);
const WORK_BYTES: usize = 256;
/// Startup ends after this much quiet once the harness enabled bracketed paste (its input is
/// ready), or after `SETTLE_BRACKET_GRACE` without it, or at `SETTLE_MAX` regardless.
const SETTLE_QUIET: Duration = Duration::from_millis(1500);
const SETTLE_BRACKET_GRACE: Duration = Duration::from_secs(5);
const SETTLE_MAX: Duration = Duration::from_secs(15);
/// A turn shorter than this ending is not worth flagging.
const MIN_WORK: Duration = Duration::from_secs(4);

const PASTE_ON: &[u8] = b"\x1b[?2004h";
const PASTE_OFF: &[u8] = b"\x1b[?2004l";
/// Bytes kept from the previous chunk to find a paste-mode sequence split across chunks.
const SEAM: usize = PASTE_ON.len() - 1;

/// Escape-sequence parser state, enough to tell a real BEL from an OSC/DCS terminator.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Esc {
    Normal,
    Esc,
    /// Inside an OSC, DCS, APC or PM string.
    Str,
    /// ESC inside a string (maybe the `ESC \` terminator).
    StrEsc,
}

/// What a session's terminal traffic says about its agent: starting, working, idle, or waiting
/// on the user. Pure timing logic; every method takes `now` so tests drive the clock.
pub struct Activity {
    started: Instant,
    last_output: Option<Instant>,
    last_input: Instant,
    /// Output chunks counted as work (after startup, not echo): (when, bytes).
    window: VecDeque<(Instant, usize)>,
    work_since: Option<Instant>,
    last_work: Option<Instant>,
    settled: bool,
    attention: bool,
    bell: bool,
    bracketed: bool,
    esc: Esc,
    tail: Vec<u8>,
    /// Typed in once startup settles.
    prompt: Option<String>,
    reported: &'static str,
}

impl Activity {
    pub fn new(now: Instant, prompt: Option<String>) -> Self {
        Activity {
            started: now,
            last_output: None,
            last_input: now,
            window: VecDeque::new(),
            work_since: None,
            last_work: None,
            settled: false,
            attention: false,
            bell: false,
            bracketed: false,
            esc: Esc::Normal,
            tail: Vec::with_capacity(SEAM * 2),
            prompt,
            reported: "starting",
        }
    }

    pub fn on_output(&mut self, chunk: &[u8], now: Instant) {
        self.last_output = Some(now);
        for &b in chunk {
            self.esc = match (self.esc, b) {
                (Esc::Normal, 0x07) => {
                    self.bell = true;
                    Esc::Normal
                }
                (Esc::Normal, 0x1b) => Esc::Esc,
                (Esc::Normal, _) => Esc::Normal,
                (Esc::Esc, b']' | b'P' | b'_' | b'^') => Esc::Str,
                (Esc::Esc, _) => Esc::Normal,
                (Esc::Str, 0x07) => Esc::Normal,
                (Esc::Str, 0x1b) => Esc::StrEsc,
                (Esc::Str, _) => Esc::Str,
                (Esc::StrEsc, b'\\') => Esc::Normal,
                (Esc::StrEsc, _) => Esc::Str,
            };
        }
        // A sequence wholly inside `chunk` is later than one straddling the seam (they can't overlap).
        let mut seam = [0u8; SEAM * 2];
        let n = self.tail.len();
        let m = chunk.len().min(SEAM);
        seam[..n].copy_from_slice(&self.tail);
        seam[n..n + m].copy_from_slice(&chunk[..m]);
        if let Some(on) = last_paste_mode(chunk).or_else(|| last_paste_mode(&seam[..n + m])) {
            self.bracketed = on;
        }
        if chunk.len() >= SEAM {
            self.tail.clear();
            self.tail.extend_from_slice(&chunk[chunk.len() - SEAM..]);
        } else {
            self.tail.extend_from_slice(chunk);
            let excess = self.tail.len().saturating_sub(SEAM);
            self.tail.drain(..excess);
        }
        if self.settled && now.saturating_duration_since(self.last_input) > ECHO_WINDOW {
            self.window.push_back((now, chunk.len()));
            self.last_work = Some(now);
        }
    }

    pub fn on_input(&mut self, now: Instant) {
        self.last_input = now;
        self.attention = false;
    }

    /// A resize makes TUIs redraw; that output is not work.
    pub fn on_resize(&mut self, now: Instant) {
        self.last_input = now;
    }

    pub fn seen(&mut self) {
        self.attention = false;
    }

    /// Advances the clock: returns the activity if it changed since the last report, and the
    /// starting prompt once startup settles.
    pub fn tick(&mut self, now: Instant) -> (Option<&'static str>, Option<String>) {
        let mut inject = None;
        if !self.settled {
            let age = now.saturating_duration_since(self.started);
            let quiet = self.last_output.is_some_and(|t| now.saturating_duration_since(t) >= SETTLE_QUIET);
            if (quiet && (self.bracketed || age >= SETTLE_BRACKET_GRACE)) || age >= SETTLE_MAX {
                self.settled = true;
                inject = self.prompt.take();
            }
        }
        while self.window.front().is_some_and(|(t, _)| now.saturating_duration_since(*t) > WORK_WINDOW) {
            self.window.pop_front();
        }
        let mut state = if !self.settled {
            if self.attention {
                "attention"
            } else {
                "starting"
            }
        } else if self.window.iter().map(|w| w.1).sum::<usize>() >= WORK_BYTES {
            self.work_since.get_or_insert(now);
            "working"
        } else {
            if let Some(ws) = self.work_since.take() {
                if self.last_work.is_some_and(|lw| lw.saturating_duration_since(ws) >= MIN_WORK) {
                    self.attention = true;
                }
            }
            if self.attention {
                "attention"
            } else {
                "idle"
            }
        };
        if self.bell {
            self.bell = false;
            self.attention = true;
            if state != "working" {
                state = "attention";
            }
        }
        let changed = (state != self.reported).then(|| {
            self.reported = state;
            state
        });
        (changed, inject)
    }
}

/// Whether the last bracketed-paste mode sequence in `hay` turns it on (`None`: no sequence).
fn last_paste_mode(hay: &[u8]) -> Option<bool> {
    hay.windows(PASTE_ON.len()).rev().find_map(|w| {
        if w == PASTE_ON {
            Some(true)
        } else if w == PASTE_OFF {
            Some(false)
        } else {
            None
        }
    })
}

pub struct Session {
    pub id: String,
    /// `agent` | `install`.
    pub kind: &'static str,
    pub harness: String,
    pub model_id: Option<String>,
    pub model_name: Option<String>,
    pub cwd: String,
    pub title: String,
    pub started_at: String,
    pub pid: u32,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    out: Mutex<VecDeque<u8>>,
    tx: broadcast::Sender<Bytes>,
    /// `None` while running, then `Some(exit code)` (`None` code when killed by a signal).
    exit: watch::Sender<Option<Option<i32>>>,
    ended_at: Mutex<Option<String>>,
    activity: Mutex<Activity>,
    /// Arena id and lane number when this session runs an Arena lane.
    pub arena: Option<(String, u32)>,
    /// Commit the session's git changes are measured against.
    pub base_sha: Option<String>,
}

/// What to run and how to label it.
pub struct Spec {
    pub id: String,
    pub kind: &'static str,
    pub harness: String,
    pub model_id: Option<String>,
    pub model_name: Option<String>,
    pub cwd: PathBuf,
    pub title: String,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    /// Typed into the harness once it has started.
    pub prompt: Option<String>,
    pub arena: Option<(String, u32)>,
    pub base_sha: Option<String>,
}

impl Session {
    /// Starts `spec` on a new PTY; `on_exit` runs on the waiter thread once the process exits.
    pub fn spawn(spec: Spec, on_exit: impl FnOnce(Option<i32>) + Send + 'static) -> std::io::Result<Arc<Session>> {
        let io = |e: anyhow::Error| std::io::Error::other(e.to_string());
        let pair = portable_pty::native_pty_system()
            .openpty(PtySize { rows: spec.rows.max(1), cols: spec.cols.max(1), pixel_width: 0, pixel_height: 0 })
            .map_err(io)?;
        let mut cmd = CommandBuilder::new(&spec.program);
        cmd.args(&spec.args);
        cmd.cwd(&spec.cwd);
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        let mut child = pair.slave.spawn_command(cmd).map_err(io)?;
        // The child holds the only slave handle now, so reads hit EOF when it (and its group) exits.
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(io)?;
        let writer = pair.master.take_writer().map_err(io)?;
        let (tx, _) = broadcast::channel(256);
        let (exit, _) = watch::channel(None);
        let session = Arc::new(Session {
            id: spec.id,
            kind: spec.kind,
            harness: spec.harness,
            model_id: spec.model_id,
            model_name: spec.model_name,
            cwd: spec.cwd.to_string_lossy().into_owned(),
            title: spec.title,
            started_at: now(),
            pid: child.process_id().unwrap_or(0),
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            out: Mutex::new(VecDeque::new()),
            tx,
            exit,
            ended_at: Mutex::new(None),
            activity: Mutex::new(Activity::new(Instant::now(), spec.prompt)),
            arena: spec.arena,
            base_sha: spec.base_sha,
        });

        let (drained_tx, drained_rx) = std::sync::mpsc::channel::<()>();
        let r = session.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => r.push(&buf[..n]),
                }
            }
            let _ = drained_tx.send(());
        });
        let w = session.clone();
        std::thread::spawn(move || {
            let code = match child.wait() {
                Ok(st) if st.signal().is_none() => Some(st.exit_code() as i32),
                _ => None,
            };
            // Let the reader flush the final output first (a lingering grandchild may keep it open).
            let _ = drained_rx.recv_timeout(Duration::from_millis(500));
            *w.ended_at.lock().unwrap() = Some(now());
            w.exit.send_replace(Some(code));
            on_exit(code);
        });
        Ok(session)
    }

    fn push(&self, chunk: &[u8]) {
        self.activity.lock().unwrap().on_output(chunk, Instant::now());
        let mut out = self.out.lock().unwrap();
        out.extend(chunk);
        let excess = out.len().saturating_sub(RING_BYTES);
        out.drain(..excess);
        // Sent under the lock so an attach's snapshot + subscribe sees each chunk exactly once.
        let _ = self.tx.send(Bytes::copy_from_slice(chunk));
    }

    pub fn running(&self) -> bool {
        self.exit.borrow().is_none()
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.exit.borrow().flatten()
    }

    pub fn ended_at(&self) -> Option<String> {
        self.ended_at.lock().unwrap().clone()
    }

    #[cfg(test)]
    pub fn output(&self) -> Vec<u8> {
        self.out.lock().unwrap().iter().copied().collect()
    }

    /// Signals the session's process group (the PTY child leads its own session).
    pub fn signal(&self, sig: i32) {
        if self.pid > 0 && self.running() {
            unsafe {
                libc::kill(-(self.pid as i32), sig);
            }
        }
    }

    /// SIGHUP now, SIGKILL after 2 s if the process is still running.
    pub fn kill(self: &Arc<Self>) {
        if !self.running() {
            return;
        }
        self.signal(libc::SIGHUP);
        let me = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            me.signal(libc::SIGKILL);
        });
    }

    fn write_input(&self, data: &[u8]) {
        self.activity.lock().unwrap().on_input(Instant::now());
        let mut w = self.writer.lock().unwrap();
        let _ = w.write_all(data).and_then(|_| w.flush());
    }

    fn resize(&self, cols: u16, rows: u16) {
        self.activity.lock().unwrap().on_resize(Instant::now());
        let size = PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 };
        let _ = self.master.lock().unwrap().resize(size);
    }

    /// `starting` | `working` | `idle` | `attention` | `exited`.
    pub fn activity(&self) -> &'static str {
        if !self.running() {
            return "exited";
        }
        self.activity.lock().unwrap().reported
    }

    /// See [`Activity::tick`].
    pub fn tick(&self, now: Instant) -> (Option<&'static str>, Option<String>) {
        self.activity.lock().unwrap().tick(now)
    }

    /// The user looked at the session: clears its attention flag.
    pub fn seen(&self) {
        self.activity.lock().unwrap().seen();
    }

    /// Types `text` into the harness as one paste (bracketed when the harness enabled it, else
    /// flattened to one line), then presses Enter.
    pub fn send_text(self: &Arc<Self>, text: &str) {
        let clean: String = text.chars().filter(|c| *c != '\x1b').collect();
        let bracketed = self.activity.lock().unwrap().bracketed;
        if bracketed {
            self.write_input(format!("\x1b[200~{clean}\x1b[201~").as_bytes());
        } else {
            self.write_input(clean.replace(['\r', '\n'], " ").as_bytes());
        }
        // A separate, later Enter: TUIs treat an Enter inside the same read as part of the paste.
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            me.write_input(b"\r");
        });
    }

    /// Subscribes to output, returning the replay snapshot taken atomically with the subscription.
    fn subscribe(&self) -> (Vec<u8>, broadcast::Receiver<Bytes>) {
        let out = self.out.lock().unwrap();
        (out.iter().copied().collect(), self.tx.subscribe())
    }
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum Inbound {
    #[serde(rename = "in")]
    Input { d: String },
    #[serde(rename = "resize")]
    Resize { cols: u16, rows: u16 },
}

fn exit_frame(code: Option<i32>) -> Message {
    Message::Text(serde_json::json!({ "t": "exit", "code": code }).to_string().into())
}

/// `GET /api/agents/sessions/{id}/attach`: replays the output ring, then streams live output and
/// accepts input and resize frames.
pub async fn attach(State(s): State<Shared>, UrlPath(id): UrlPath<String>, ws: WebSocketUpgrade) -> ApiResult<Response> {
    let session = s.agents.session(&id).ok_or_else(|| ApiError::not_found("session"))?;
    Ok(ws.on_upgrade(move |socket| serve(socket, session)))
}

async fn serve(mut socket: WebSocket, session: Arc<Session>) {
    let (snapshot, mut rx) = session.subscribe();
    if !snapshot.is_empty() && socket.send(Message::Binary(snapshot.into())).await.is_err() {
        return;
    }
    let mut exit_rx = session.exit.subscribe();
    let exited = *exit_rx.borrow_and_update();
    if let Some(code) = exited {
        if socket.send(exit_frame(code)).await.is_err() {
            return;
        }
    }
    loop {
        tokio::select! {
            biased;
            chunk = rx.recv() => match chunk {
                Ok(chunk) => {
                    if socket.send(Message::Binary(chunk)).await.is_err() {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    // The client reconnects and gets a full replay.
                    let frame = CloseFrame { code: 4000, reason: "lagged".into() };
                    let _ = socket.send(Message::Close(Some(frame))).await;
                    return;
                }
                Err(broadcast::error::RecvError::Closed) => return,
            },
            changed = exit_rx.changed() => {
                if changed.is_err() {
                    return;
                }
                let exited = *exit_rx.borrow_and_update();
                if let Some(code) = exited {
                    if socket.send(exit_frame(code)).await.is_err() {
                        return;
                    }
                }
            }
            msg = socket.recv() => match msg {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                Some(Ok(Message::Text(text))) => match serde_json::from_str::<Inbound>(&text) {
                    Ok(Inbound::Input { d }) => session.write_input(d.as_bytes()),
                    Ok(Inbound::Resize { cols, rows }) => session.resize(cols, rows),
                    Err(_) => {}
                },
                Some(Ok(_)) => {}
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawns_echoes_and_kills() {
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let spec = Spec {
            id: "t".into(),
            kind: "agent",
            harness: "omp".into(),
            model_id: None,
            model_name: None,
            cwd: std::env::temp_dir(),
            title: "test".into(),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "printf ready; cat".into()],
            env: vec![],
            cols: 80,
            rows: 24,
            prompt: None,
            arena: None,
            base_sha: None,
        };
        let session = Session::spawn(spec, move |code| done_tx.send(code).unwrap()).unwrap();
        let wait_for = |needle: &str| {
            for _ in 0..100 {
                if String::from_utf8_lossy(&session.output()).contains(needle) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            panic!("no {needle:?} in {:?}", String::from_utf8_lossy(&session.output()));
        };
        wait_for("ready");
        session.write_input(b"hi\n");
        wait_for("hi");
        assert!(session.running());
        session.kill();
        done_rx.recv_timeout(Duration::from_secs(5)).expect("session exited");
        assert!(!session.running());
        assert!(session.ended_at().is_some());
    }

    const MS: fn(u64) -> Duration = Duration::from_millis;

    /// An activity that settled at `t0 + 2 s` with bracketed paste on.
    fn settled() -> (Activity, Instant) {
        let t0 = Instant::now();
        let mut a = Activity::new(t0, None);
        a.on_output(b"banner\x1b[?2004h", t0);
        assert_eq!(a.tick(t0 + MS(2000)).0, Some("idle"));
        (a, t0 + MS(2000))
    }

    #[test]
    fn osc_bel_is_not_a_bell() {
        let (mut a, t) = settled();
        a.on_output(b"\x1b]0;title\x07", t + MS(1000));
        assert_eq!(a.tick(t + MS(1100)).0, None);
        a.on_output(b"\x07", t + MS(1200));
        assert_eq!(a.tick(t + MS(1300)).0, Some("attention"));
    }

    #[test]
    fn split_paste_mode_sequence() {
        let t0 = Instant::now();
        let mut a = Activity::new(t0, None);
        a.on_output(b"hello \x1b[?20", t0);
        assert!(!a.bracketed);
        a.on_output(b"04h", t0);
        assert!(a.bracketed);
        a.on_output(b"\x1b[?2004l", t0);
        assert!(!a.bracketed);
    }

    #[test]
    fn prompt_is_injected_once_after_settling() {
        let t0 = Instant::now();
        let mut a = Activity::new(t0, Some("hi".into()));
        a.on_output(b"\x1b[?2004h> ", t0 + MS(500));
        assert_eq!(a.tick(t0 + MS(1000)), (None, None));
        assert_eq!(a.tick(t0 + MS(2100)), (Some("idle"), Some("hi".into())));
        assert_eq!(a.tick(t0 + MS(2600)), (None, None));
    }

    #[test]
    fn long_work_then_quiet_needs_attention() {
        let (mut a, t) = settled();
        let mut seen = Vec::new();
        for i in 0..25 {
            let at = t + MS(200 * i);
            a.on_output(&[b'x'; 300], at);
            if let (Some(s), _) = a.tick(at) {
                seen.push(s);
            }
        }
        let end = t + MS(200 * 24);
        for i in 1..=6 {
            if let (Some(s), _) = a.tick(end + MS(500 * i)) {
                seen.push(s);
            }
        }
        assert_eq!(seen, ["working", "attention"]);
        a.on_input(end + MS(3100));
        assert_eq!(a.tick(end + MS(3200)).0, Some("idle"));
    }

    #[test]
    fn echo_after_input_is_not_work() {
        let (mut a, t) = settled();
        for i in 0..20 {
            let at = t + MS(400 * i);
            a.on_input(at);
            a.on_output(&[b'x'; 1000], at + MS(100));
            assert_ne!(a.tick(at + MS(200)).0, Some("working"));
        }
    }
}
