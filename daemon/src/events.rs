use std::convert::Infallible;
use std::time::Duration;

use axum::extract::State;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::Json;
use futures::Stream;
use serde::Serialize;
use tokio::sync::broadcast::error::RecvError;

use crate::state::{now, Shared};

/// Events kept for `GET /api/events/recent`.
const RECENT_MAX: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum Event {
    #[serde(rename = "download.progress")]
    DownloadProgress { id: String, done_bytes: u64, total_bytes: u64, bytes_per_sec: u64 },
    #[serde(rename = "download.status")]
    DownloadStatus { id: String, status: String, error: Option<String> },
    #[serde(rename = "model.added")]
    ModelAdded { id: String },
    #[serde(rename = "model.removed")]
    ModelRemoved { id: String },
    #[serde(rename = "runtime.status")]
    RuntimeStatus {
        model_id: String,
        state: String,
        error: Option<String>,
        /// Why an instance went away (`unloaded`) or failed: `idle`, `evicted`, `user`, `crash`.
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "chat.completed")]
    ChatCompleted { model_id: String, tokens: u64, tokens_per_sec: f64 },
    /// A chat changed outside a request of the renderer (e.g. its model-written title).
    #[serde(rename = "chat.updated")]
    ChatUpdated { id: String, title: String },
    /// MLX engine install progress: one output `line` each, then a final `done` with `ok`/`error`.
    #[serde(rename = "mlx.install")]
    MlxInstall {
        #[serde(skip_serializing_if = "Option::is_none")]
        line: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        done: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ok: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Indexing of a knowledge document: `chunks` embedded of `total` while `indexing`.
    #[serde(rename = "knowledge.document")]
    KnowledgeDocument { collection_id: String, document_id: String, status: String, chunks: u32, total: u32, error: Option<String> },
    /// A linked collection's folder sync changed its documents or its sync error.
    #[serde(rename = "knowledge.collection")]
    KnowledgeCollection { collection_id: String },
    /// Whole-Mac resource sample, every 2 s.
    #[serde(rename = "system.sample")]
    SystemSample { sample: crate::metrics::Sample },
    /// Resource alert transition: `kind` is `low_disk`, `memory_pressure` or `thermal`; `level`
    /// is `ok` when the condition cleared.
    #[serde(rename = "system.alert")]
    SystemAlert { kind: String, level: String, message: String },
    /// An agent terminal session started or exited (`status`: `running` | `exited`).
    #[serde(rename = "agent.session")]
    AgentSession { id: String, status: String, exit_code: Option<i32> },
    /// Harness detection or connection state changed.
    #[serde(rename = "agent.harnesses")]
    AgentHarnesses {},
    /// An agent session's activity changed: `starting` | `working` | `idle` | `attention`.
    #[serde(rename = "agent.activity")]
    AgentActivity { id: String, activity: String },
}

#[derive(Debug, Clone, Serialize)]
pub struct LoggedEvent {
    ts: String,
    #[serde(flatten)]
    event: Event,
}

/// Records every non-progress event into the state's ring so a renderer that (re)connects can
/// show what happened before it subscribed.
pub fn spawn_recorder(s: &Shared) {
    let mut rx = s.events.subscribe();
    let s = s.clone();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(Event::DownloadProgress { .. })
                | Ok(Event::MlxInstall { line: Some(_), .. })
                | Ok(Event::KnowledgeDocument { .. })
                | Ok(Event::KnowledgeCollection { .. })
                | Ok(Event::SystemSample { .. })
                | Ok(Event::AgentHarnesses {})
                | Ok(Event::AgentActivity { .. }) => {}
                Ok(event) => {
                    let mut ring = s.recent_events.lock().unwrap();
                    // Download status repeats while a transfer runs; keep transitions only.
                    let repeat = matches!(
                        (ring.back().map(|l| &l.event), &event),
                        (Some(Event::DownloadStatus { id: a, status: sa, .. }), Event::DownloadStatus { id: b, status: sb, .. })
                            if a == b && sa == sb
                    );
                    if repeat {
                        continue;
                    }
                    if ring.len() >= RECENT_MAX {
                        ring.pop_front();
                    }
                    ring.push_back(LoggedEvent { ts: now(), event });
                }
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            }
        }
    });
}

pub async fn recent(State(s): State<Shared>) -> Json<Vec<LoggedEvent>> {
    Json(s.recent_events.lock().unwrap().iter().cloned().collect())
}

pub async fn events(State(s): State<Shared>) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let mut rx = s.events.subscribe();
    let stream = async_stream::stream! {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if let Ok(json) = serde_json::to_string(&ev) {
                        yield Ok(SseEvent::default().data(json));
                    }
                }
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            }
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}
