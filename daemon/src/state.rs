use std::path::PathBuf;
use std::sync::Arc;

use sqlx::SqlitePool;
use tokio::sync::{broadcast, Mutex, RwLock};

use crate::downloads::DownloadManager;
use crate::events::Event;
use crate::openai::OpenAiServer;
use crate::runtime::RuntimeManager;

pub type Shared = Arc<AppState>;

pub struct AppState {
    pub db: SqlitePool,
    pub data_dir: PathBuf,
    pub token: String,
    pub http: reqwest::Client,
    pub events: broadcast::Sender<Event>,
    pub hf_token: RwLock<Option<String>>,
    pub total_ram: u64,
    /// GPU memory budget (Metal working-set limit); refreshed when the user changes the limit.
    pub gpu_budget: std::sync::RwLock<crate::system::GpuBudget>,
    /// Unified memory bandwidth (GB/s) for decode speed estimates; `None` off known Apple Silicon.
    pub mem_bandwidth_gbps: Option<f64>,
    /// Hugging Face benchmark leaderboards, cached per benchmark.
    pub leaderboards: crate::catalog::bench::LeaderboardCache,
    /// Base-model configs and parameter counts behind catalog estimates.
    pub model_shapes: crate::catalog::shape::ShapeCache,
    pub runtime: RuntimeManager,
    pub downloads: DownloadManager,
    pub openai: Mutex<Option<OpenAiServer>>,
    /// Chats with an in-flight save of a reply interrupted by client disconnect.
    pub partial_saves: std::sync::Mutex<std::collections::HashMap<String, tokio::sync::watch::Receiver<bool>>>,
    pub started: std::time::Instant,
    /// Ring of recent daemon events (excluding download progress) for the UI event log.
    pub recent_events: std::sync::Mutex<std::collections::VecDeque<crate::events::LoggedEvent>>,
    /// KV-cache bytes per context token by model file path; `None` when the GGUF lacks the metadata.
    pub kv_estimates: std::sync::Mutex<std::collections::HashMap<String, Option<u64>>>,
    /// MCP clients by server URL (Exa web tools, rly sessions), reused across requests.
    pub mcp_clients: std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<crate::mcp::McpClient>>>,
    /// MLX engine probe cache and install state.
    pub mlx: crate::mlx::MlxState,
    /// User-configured MCP servers' live clients (and stdio processes).
    pub mcp_servers: crate::mcp_servers::Registry,
    /// Tool calls waiting for the user's approval.
    pub approvals: crate::approvals::Approvals,
    /// Knowledge indexing workers by collection.
    pub knowledge: crate::knowledge::Indexer,
    /// Whole-Mac resource sampler (live ring, process table, alerts).
    pub metrics: crate::metrics::Metrics,
    /// Deletable items registered by the last cleanup and largest-folder scans.
    pub cleanup: crate::cleanup::Registry,
    /// Agent terminal sessions, harness detection and config writes.
    pub agents: crate::agents::AgentManager,
}

impl AppState {
    pub fn emit(&self, ev: Event) {
        let _ = self.events.send(ev);
    }

    pub fn models_dir(&self) -> PathBuf {
        self.data_dir.join("models")
    }

    pub fn attachments_dir(&self) -> PathBuf {
        self.data_dir.join("attachments")
    }

    pub async fn hf_token(&self) -> Option<String> {
        self.hf_token.read().await.clone()
    }

    pub fn free_disk(&self) -> u64 {
        fs2::available_space(&self.data_dir).unwrap_or(0)
    }

    pub fn gpu_budget(&self) -> u64 {
        self.gpu_budget.read().unwrap().bytes
    }
}

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
