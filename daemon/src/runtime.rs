//! llama-server process manager: spawn, health polling, leases, LRU eviction, idle unload, shutdown.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{watch, Mutex, OnceCell};

use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::logs::ModelLog;
use crate::state::{AppState, Shared};

pub const MAX_INSTANCES: usize = 2;
const LOG_LINES: usize = 200;
const LOAD_TIMEOUT: Duration = Duration::from_secs(180);
const REAP_TICK: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq)]
enum Phase {
    Loading,
    Ready,
    Error(String),
}

impl Phase {
    fn name(&self) -> &'static str {
        match self {
            Phase::Loading => "loading",
            Phase::Ready => "ready",
            Phase::Error(_) => "error",
        }
    }
}

struct Instance {
    child: Arc<Mutex<Child>>,
    port: u16,
    usage: Arc<Usage>,
    phase: watch::Receiver<Phase>,
    log: LogRing,
    /// Server process id (`None` if the OS did not report one).
    pid: Option<u32>,
    /// `model` that requests to this server must name (mlx_vlm.server serves only that model).
    request_model: Option<String>,
}

/// In-flight requests and last activity of an instance; shared with its [`Lease`]s and monitor.
struct Usage {
    leases: AtomicUsize,
    last_used: StdMutex<Instant>,
    /// Set before the daemon stops the server (unload, eviction), so its exit is not a crash.
    removed: AtomicBool,
}

impl Usage {
    fn new() -> Arc<Self> {
        Arc::new(Self { leases: AtomicUsize::new(0), last_used: StdMutex::new(Instant::now()), removed: AtomicBool::new(false) })
    }

    fn touch(&self) {
        *self.last_used.lock().unwrap() = Instant::now();
    }

    fn last_used(&self) -> Instant {
        *self.last_used.lock().unwrap()
    }

    fn leases(&self) -> usize {
        self.leases.load(Ordering::SeqCst)
    }
}

/// Marks a model instance as in use: it is not unloaded for idleness while any lease is held, and
/// LRU eviction prefers instances without leases. Dropping it refreshes the idle timer.
pub struct Lease(Arc<Usage>);

impl Lease {
    fn new(usage: Arc<Usage>) -> Self {
        usage.leases.fetch_add(1, Ordering::SeqCst);
        usage.touch();
        Self(usage)
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.0.leases.fetch_sub(1, Ordering::SeqCst);
        self.0.touch();
    }
}

pub struct LoadSpec {
    pub model_id: String,
    pub primary_path: String,
    pub mmproj_path: Option<String>,
    pub ctx: i64,
    pub ngl: i64,
    /// `gguf` or `mlx`.
    pub format: String,
    /// Start llama-server in embedding mode (`/v1/embeddings` only).
    pub embedding: bool,
    /// MLX: run with mlx_vlm.server (image input) instead of mlx_lm.server.
    pub vision: bool,
    /// Model weight bytes, for the GPU-memory fit check before spawning.
    pub size_bytes: u64,
}

#[derive(Serialize)]
pub struct RuntimeInfo {
    pub model_id: String,
    pub state: &'static str,
    pub port: u16,
    pub error: Option<String>,
    /// Seconds since the last request finished (0 while one is in flight).
    pub idle_seconds: u64,
    pub leases: usize,
    pub pid: Option<u32>,
}

pub struct RuntimeManager {
    llama_server: PathBuf,
    instances: Mutex<HashMap<String, Instance>>,
    supports_no_webui: OnceCell<bool>,
}

/// Output of one server process: recent lines (for load errors) plus the persistent log file.
struct ServerLog {
    ring: StdMutex<VecDeque<String>>,
    file: ModelLog,
    /// Set when the engine logs a GPU command-buffer failure (out of GPU memory in practice).
    gpu_fault: AtomicBool,
}

type LogRing = Arc<ServerLog>;

/// Log lines that mean Metal could not run a command buffer; llama-server keeps serving after
/// these, but every later request fails with "Compute error". MLX reports "Insufficient Memory".
fn is_gpu_fault(line: &str) -> bool {
    const PATTERNS: [&str; 5] = [
        "backend is in error state",
        "kIOGPUCommandBufferCallbackErrorOutOfMemory",
        "Insufficient Memory",
        "ggml_backend_sched_graph_compute_async failed",
        "decode: Compute error",
    ];
    PATTERNS.iter().any(|p| line.contains(p))
}

const OOM_HINT: &str = "Lower the context length (the CTX control under the chat box, or Library → Settings), unload other models, or raise the GPU memory limit in Settings.";

impl RuntimeManager {
    pub fn llama_server(&self) -> &std::path::Path {
        &self.llama_server
    }

    pub fn new(llama_server: PathBuf) -> Self {
        Self {
            llama_server,
            instances: Mutex::new(HashMap::new()),
            supports_no_webui: OnceCell::new(),
        }
    }

    async fn no_webui(&self) -> bool {
        *self
            .supports_no_webui
            .get_or_init(|| async {
                match Command::new(&self.llama_server).arg("--help").output().await {
                    Ok(o) => {
                        let text = [o.stdout, o.stderr].concat();
                        String::from_utf8_lossy(&text).contains("--no-webui")
                    }
                    Err(_) => false,
                }
            })
            .await
    }

    pub async fn list(&self) -> Vec<RuntimeInfo> {
        let map = self.instances.lock().await;
        map.iter()
            .map(|(id, inst)| {
                let phase = inst.phase.borrow().clone();
                let (idle_seconds, leases) = usage_info(&inst.usage);
                RuntimeInfo {
                    model_id: id.clone(),
                    state: phase.name(),
                    port: inst.port,
                    error: match phase {
                        Phase::Error(e) => Some(e),
                        _ => None,
                    },
                    idle_seconds,
                    leases,
                    pid: inst.pid,
                }
            })
            .collect()
    }

    /// `(model_id, pid)` of every instance whose server process id is known.
    pub async fn pids(&self) -> Vec<(String, u32)> {
        let map = self.instances.lock().await;
        map.iter().filter_map(|(id, i)| i.pid.map(|p| (id.clone(), p))).collect()
    }

    /// The model `load(model_id)` would evict right now to stay within `MAX_INSTANCES`, if any.
    pub async fn eviction_victim(&self, model_id: &str) -> Option<String> {
        let map = self.instances.lock().await;
        if map.contains_key(model_id) || map.len() < MAX_INSTANCES {
            return None;
        }
        lru_victim(&map)
    }

    pub async fn state_of(&self, model_id: &str) -> Option<(&'static str, Option<String>)> {
        let map = self.instances.lock().await;
        map.get(model_id).map(|i| {
            let p = i.phase.borrow().clone();
            let name = p.name();
            (name, if let Phase::Error(e) = p { Some(e) } else { None })
        })
    }

    /// `(idle_seconds, leases)` of a loaded model.
    pub async fn usage_of(&self, model_id: &str) -> Option<(u64, usize)> {
        self.instances.lock().await.get(model_id).map(|i| usage_info(&i.usage))
    }

    /// Starts loading the model if it is not already loading or ready. Returns immediately.
    pub async fn load(&self, s: &AppState, spec: &LoadSpec) -> ApiResult<()> {
        let no_webui = self.no_webui().await;
        // Adapters (LoRA GGUFs) installed before they were rejected at download: llama-server
        // fails on them with a missing-hyperparameter error, so explain instead of spawning it.
        if spec.format != "mlx" {
            let path = std::path::PathBuf::from(&spec.primary_path);
            if tokio::task::spawn_blocking(move || crate::gguf::is_adapter_file(&path)).await.unwrap_or(false) {
                return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "unsupported_model", crate::gguf::ADAPTER_MESSAGE));
            }
        }
        // llama-server allocates the whole context up front, so a context that cannot fit fails on
        // the first request; refuse it with the largest size that fits (measured by llama.cpp).
        // MLX grows its cache lazily and embedding models use small contexts.
        if spec.format != "mlx" && !spec.embedding {
            let mem = crate::models::memory_model(s, &spec.primary_path, spec.mmproj_path.as_deref(), &spec.format, spec.size_bytes, None).await;
            crate::context::check_fits(mem, s.gpu_budget(), None, spec.ctx)
                .map_err(|msg| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "context_too_large", msg))?;
        }
        if let Err(e) = sqlx::query("UPDATE models SET last_used_at = ? WHERE id = ?")
            .bind(crate::state::now())
            .bind(&spec.model_id)
            .execute(&s.db)
            .await
        {
            tracing::warn!(model = %spec.model_id, "could not record last use: {e}");
        }
        let mlx = match spec.format.as_str() {
            "mlx" => Some(crate::mlx::require_engine(s, if spec.vision { crate::mlx::Kind::Vlm } else { crate::mlx::Kind::Lm }).await?),
            _ => None,
        };
        let (engine_name, engine_path) = match &mlx {
            Some(e) => (e.kind.server_bin(), e.path.clone()),
            None => ("llama-server", self.llama_server.clone()),
        };
        let display_name: Option<String> = sqlx::query_scalar("SELECT display_name FROM models WHERE id = ?")
            .bind(&spec.model_id)
            .fetch_optional(&s.db)
            .await
            .ok()
            .flatten();
        let mut evicted = Vec::new();
        {
            let mut map = self.instances.lock().await;
            if let Some(inst) = map.get_mut(&spec.model_id) {
                if !matches!(*inst.phase.borrow(), Phase::Error(_)) {
                    inst.usage.touch();
                    return Ok(());
                }
                evicted.push((spec.model_id.clone(), map.remove(&spec.model_id).unwrap(), "crash"));
            }
            while map.len() >= MAX_INSTANCES {
                let lru = lru_victim(&map).unwrap();
                tracing::info!(model = %lru, "evicting least recently used model");
                evicted.push((lru.clone(), map.remove(&lru).unwrap(), "evicted"));
            }

            let log: LogRing = Arc::new(ServerLog {
                ring: StdMutex::new(VecDeque::with_capacity(LOG_LINES)),
                file: ModelLog::open(&s.data_dir, &spec.model_id, display_name.as_deref().unwrap_or(&spec.model_id)),
                gpu_fault: AtomicBool::new(false),
            });

            let port = free_port()?;
            let mut cmd = match &mlx {
                // mlx_lm sizes its KV cache dynamically: the context setting only caps reply length.
                Some(engine) => engine.command(&spec.primary_path, port, spec.ctx),
                None => {
                    let mut cmd = Command::new(&self.llama_server);
                    cmd.arg("-m")
                        .arg(&spec.primary_path)
                        .args(["--host", "127.0.0.1", "--port", &port.to_string()])
                        .args(["-c", &spec.ctx.to_string(), "-ngl", &spec.ngl.to_string(), "--jinja"]);
                    if no_webui {
                        cmd.arg("--no-webui");
                    }
                    if let Some(mm) = &spec.mmproj_path {
                        cmd.arg("--mmproj").arg(mm);
                    }
                    if spec.embedding {
                        // A whole chunk must fit one physical batch for pooled embeddings.
                        let batch = spec.ctx.to_string();
                        cmd.args(["--embedding", "-b", &batch, "-ub", &batch]);
                    }
                    if let Some(dir) = self.llama_server.parent() {
                        cmd.current_dir(dir);
                    }
                    cmd
                }
            };
            cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
            let mut child = cmd.spawn().map_err(|e| {
                let msg = format!("failed to start {engine_name} at {}: {e}", engine_path.display());
                log.file.marker(&msg);
                ApiError::internal(msg)
            })?;
            tracing::info!(model = %spec.model_id, port, pid = child.id(), "spawned {engine_name}");
            log.file.marker(&format!("launch pid={} {:?}", child.id().unwrap_or(0), cmd.as_std()));

            let logs = log.clone();
            if let Some(out) = child.stdout.take() {
                spawn_log_reader(out, logs.clone());
            }
            if let Some(err) = child.stderr.take() {
                spawn_log_reader(err, logs.clone());
            }

            let (tx, rx) = watch::channel(Phase::Loading);
            let pid = child.id();
            let child = Arc::new(Mutex::new(child));
            let usage = Usage::new();
            map.insert(
                spec.model_id.clone(),
                Instance {
                    child: child.clone(),
                    port,
                    usage: usage.clone(),
                    phase: rx,
                    log,
                    pid,
                    request_model: mlx.as_ref().filter(|e| e.kind == crate::mlx::Kind::Vlm).map(|_| spec.primary_path.clone()),
                },
            );
            s.emit(Event::RuntimeStatus {
                model_id: spec.model_id.clone(),
                state: "loading".into(),
                error: None,
                reason: None,
            });

            let http = s.http.clone();
            let events = s.events.clone();
            let model_id = spec.model_id.clone();
            tokio::spawn(monitor(http, events, model_id, port, child, tx, logs, usage, mlx.as_ref().map(|e| e.kind)));
        }
        for (id, inst, reason) in evicted {
            inst.usage.removed.store(true, Ordering::SeqCst);
            inst.log.file.marker(&format!("unloaded ({reason})"));
            s.emit(Event::RuntimeStatus { model_id: id, state: "unloaded".into(), error: None, reason: Some(reason.into()) });
            tokio::spawn(terminate(inst.child));
        }
        Ok(())
    }

    /// Loads the model if needed, waits until it is ready and returns its port with a [`Lease`]:
    /// hold it for as long as requests to the instance are in flight (e.g. until a streamed
    /// response finishes).
    pub async fn acquire(&self, s: &AppState, spec: &LoadSpec) -> ApiResult<(u16, Lease)> {
        self.load(s, spec).await?;
        let (mut rx, port, lease) = {
            let map = self.instances.lock().await;
            let inst = map.get(&spec.model_id).ok_or_else(|| ApiError::internal("model instance disappeared"))?;
            (inst.phase.clone(), inst.port, Lease::new(inst.usage.clone()))
        };
        let phase = rx
            .wait_for(|p| *p != Phase::Loading)
            .await
            .map(|p| p.clone())
            .map_err(|_| ApiError::conflict("model_unloaded", "the model was unloaded while loading"))?;
        match phase {
            Phase::Ready => Ok((port, lease)),
            Phase::Error(e) => Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "load_failed", e)),
            Phase::Loading => unreachable!(),
        }
    }

    pub async fn touch(&self, model_id: &str) {
        if let Some(i) = self.instances.lock().await.get(model_id) {
            i.usage.touch();
        }
    }

    pub async fn is_loaded(&self, model_id: &str) -> bool {
        self.instances.lock().await.contains_key(model_id)
    }

    /// Names the instance's model in a request body when its server requires it (mlx_vlm.server
    /// rejects requests without `model` and would load any other name as a new model).
    pub async fn name_model(&self, port: u16, body: &mut serde_json::Value) {
        let model = self.instances.lock().await.values().find(|i| i.port == port).and_then(|i| i.request_model.clone());
        if let (Some(m), Some(obj)) = (model, body.as_object_mut()) {
            obj.insert("model".into(), serde_json::Value::String(m));
        }
    }

    pub async fn unload(&self, s: &AppState, model_id: &str) {
        self.unload_with(s, model_id, "user").await;
    }

    async fn unload_with(&self, s: &AppState, model_id: &str, reason: &str) {
        let inst = self.instances.lock().await.remove(model_id);
        if let Some(inst) = inst {
            finish(s, model_id, inst, reason).await;
        }
    }

    /// Unloads instances idle longer than `ttl` (see [`idle_victims`]).
    async fn reap(&self, s: &AppState, ttl: Duration) {
        let victims: Vec<(String, Instance, &'static str)> = {
            let mut map = self.instances.lock().await;
            let candidates: Vec<Candidate> = map
                .iter()
                .map(|(id, i)| Candidate {
                    id: id.clone(),
                    state: i.phase.borrow().name(),
                    leases: i.usage.leases(),
                    idle: i.usage.last_used().elapsed(),
                })
                .collect();
            idle_victims(&candidates, ttl)
                .into_iter()
                .filter_map(|(id, reason)| map.remove(&id).map(|i| (id, i, reason)))
                .collect()
        };
        for (id, inst, reason) in victims {
            tracing::info!(model = %id, reason, "unloading idle model");
            finish(s, &id, inst, reason).await;
        }
    }

    pub async fn shutdown(&self) {
        let all: Vec<Instance> = self.instances.lock().await.drain().map(|(_, i)| i).collect();
        futures::future::join_all(all.into_iter().map(|i| async move {
            terminate(i.child).await;
            i.log.file.marker("stopped (daemon shutdown)");
        }))
        .await;
    }
}

impl Drop for RuntimeManager {
    fn drop(&mut self) {
        if let Ok(mut map) = self.instances.try_lock() {
            for (_, inst) in map.drain() {
                if let Ok(mut c) = inst.child.try_lock() {
                    let _ = c.start_kill();
                }
            }
        }
    }
}

fn free_port() -> ApiResult<u16> {
    let l = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(l.local_addr()?.port())
}

/// The instance to evict: preferably one nobody is using; among those, the least recently used.
fn lru_victim(map: &HashMap<String, Instance>) -> Option<String> {
    map.iter().min_by_key(|(_, i)| (i.usage.leases() > 0, i.usage.last_used())).map(|(k, _)| k.clone())
}

fn usage_info(u: &Usage) -> (u64, usize) {
    let leases = u.leases();
    (if leases > 0 { 0 } else { u.last_used().elapsed().as_secs() }, leases)
}

async fn finish(s: &AppState, model_id: &str, inst: Instance, reason: &str) {
    inst.usage.removed.store(true, Ordering::SeqCst);
    terminate(inst.child).await;
    inst.log.file.marker(&format!("unloaded ({reason})"));
    s.emit(Event::RuntimeStatus {
        model_id: model_id.into(),
        state: "unloaded".into(),
        error: None,
        reason: Some(reason.into()),
    });
}

struct Candidate {
    id: String,
    state: &'static str,
    leases: usize,
    idle: Duration,
}

/// Instances to unload with their reason: ready ones without leases idle longer than `ttl`
/// (`idle`), and failed ones left longer than `ttl` (`crash`). Loading instances are kept.
fn idle_victims(candidates: &[Candidate], ttl: Duration) -> Vec<(String, &'static str)> {
    candidates
        .iter()
        .filter(|c| c.idle > ttl)
        .filter_map(|c| match c.state {
            "ready" if c.leases == 0 => Some((c.id.clone(), "idle")),
            "error" => Some((c.id.clone(), "crash")),
            _ => None,
        })
        .collect()
}

/// Every tick, unloads models idle longer than the `idle_unload_minutes` setting (0 = never).
/// `LOCALLLM_IDLE_TICK_SECS` shortens the tick for tests.
pub fn spawn_reaper(s: &Shared) {
    let tick = std::env::var("LOCALLLM_IDLE_TICK_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|v| Duration::from_secs(v.max(1)))
        .unwrap_or(REAP_TICK);
    let s = s.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(tick).await;
            let minutes = crate::settings::idle_unload_minutes(&s).await;
            if minutes > 0 {
                s.runtime.reap(&s, Duration::from_secs(minutes * 60)).await;
            }
        }
    });
}

fn spawn_log_reader(r: impl AsyncRead + Unpin + Send + 'static, logs: LogRing) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(r).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            tracing::debug!(target: "llama_server", "{line}");
            if is_gpu_fault(&line) {
                logs.gpu_fault.store(true, Ordering::Relaxed);
            }
            logs.file.line(&line);
            let mut l = logs.ring.lock().unwrap();
            if l.len() >= LOG_LINES {
                l.pop_front();
            }
            l.push_back(line);
        }
    });
}

fn tail(logs: &LogRing, n: usize) -> String {
    let l = logs.ring.lock().unwrap();
    let skip = l.len().saturating_sub(n);
    l.iter().skip(skip).cloned().collect::<Vec<_>>().join("\n")
}

#[allow(clippy::too_many_arguments)]
async fn monitor(
    http: reqwest::Client,
    events: tokio::sync::broadcast::Sender<Event>,
    model_id: String,
    port: u16,
    child: Arc<Mutex<Child>>,
    tx: watch::Sender<Phase>,
    logs: LogRing,
    usage: Arc<Usage>,
    mlx: Option<crate::mlx::Kind>,
) {
    let emit = |state: &str, error: Option<String>, reason: Option<&str>| {
        let _ = events.send(Event::RuntimeStatus {
            model_id: model_id.clone(),
            state: state.into(),
            error,
            reason: reason.map(Into::into),
        });
    };
    let started = Instant::now();
    let engine_name = mlx.map_or("llama-server", crate::mlx::Kind::server_bin);
    let url = format!("http://127.0.0.1:{port}/health");
    let fail = |msg: String, reason: Option<&str>| {
        // Stopped on purpose (unload, eviction, cancelled load): not a crash.
        if usage.removed.load(Ordering::SeqCst) {
            return;
        }
        logs.file.marker(&msg);
        // The error state stays visible for one idle period from now.
        usage.touch();
        let err = format!("{msg}\n{}", tail(&logs, 20));
        tracing::warn!(model = %model_id, "{engine_name} failed: {err}");
        let _ = tx.send(Phase::Error(err.clone()));
        emit("error", Some(err), reason);
    };

    if let Some(kind) = mlx {
        match crate::mlx::wait_ready(&http, kind, port, &child, || tx.is_closed()).await {
            Ok(true) => {}
            Ok(false) => return, // instance removed (unloaded)
            Err(msg) => {
                let exited = matches!(child.lock().await.try_wait(), Ok(Some(_)));
                fail(msg, exited.then_some("crash"));
                terminate(child).await;
                return;
            }
        }
    }
    while mlx.is_none() {
        if tx.is_closed() {
            return; // instance removed (unloaded)
        }
        if let Ok(Some(status)) = child.lock().await.try_wait() {
            if logs.gpu_fault.load(Ordering::Relaxed) {
                fail(format!("Out of GPU memory while loading the model. {OOM_HINT}"), Some("oom"));
            } else {
                fail(format!("llama-server exited during load ({status})"), Some("crash"));
            }
            return;
        }
        if started.elapsed() > LOAD_TIMEOUT {
            fail("llama-server did not become ready within 180s".into(), None);
            terminate(child).await;
            return;
        }
        if let Ok(r) = http.get(&url).timeout(Duration::from_secs(2)).send().await {
            if r.status().is_success() {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    tracing::info!(model = %model_id, port, "{engine_name} ready in {:?}", started.elapsed());
    logs.file.marker(&format!("ready in {:.1}s", started.elapsed().as_secs_f64()));
    let _ = tx.send(Phase::Ready);
    emit("ready", None, None);

    // Watch for crashes and GPU faults while the instance is registered.
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if tx.is_closed() {
            return;
        }
        if logs.gpu_fault.load(Ordering::Relaxed) {
            fail(format!("Out of GPU memory while generating (Metal command buffer failed). {OOM_HINT}"), Some("oom"));
            terminate(child).await;
            return;
        }
        if let Ok(Some(status)) = child.lock().await.try_wait() {
            fail(format!("{engine_name} exited unexpectedly ({status})"), Some("crash"));
            return;
        }
    }
}

/// Stops a model server with SIGKILL. Model servers keep no state worth flushing, and llama.cpp
/// b12774 aborts inside its Metal teardown when it exits on SIGTERM (`ggml_metal_rsets_free` →
/// `ggml_abort`), which leaves a macOS crash report behind on every unload.
async fn terminate(child: Arc<Mutex<Child>>) {
    let mut c = child.lock().await;
    if let Ok(Some(_)) = c.try_wait() {
        return;
    }
    let _ = c.kill().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_metal_out_of_memory_lines_from_a_real_failure() {
        // Captured from llama-server when Inkling-2-Mini Q8_0 ran with an 877k context.
        for line in [
            "0.45.498.449 E graph_compute: ggml_backend_sched_graph_compute_async failed with error -1",
            "0.45.498.501 E srv        decode: Compute error. off = 0, n_batch = 2048, ret = -3",
            "0.52.932.354 E ggml_metal_graph_compute: backend is in error state from a previous command buffer failure - recreate the backend to recover",
            "[METAL] Command buffer execution failed: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)",
        ] {
            assert!(is_gpu_fault(line), "{line}");
        }
        for line in [
            "0.00.012.000 I llama_context: n_ctx = 8192",
            "0.45.498.511 I slot      release: id  0 | task 0 | stop processing: n_tokens = 72, truncated = 0",
        ] {
            assert!(!is_gpu_fault(line), "{line}");
        }
    }

    fn c(id: &str, state: &'static str, leases: usize, idle_secs: u64) -> Candidate {
        Candidate { id: id.into(), state, leases, idle: Duration::from_secs(idle_secs) }
    }

    #[test]
    fn selects_idle_victims() {
        let ttl = Duration::from_secs(60);
        let all = [
            c("idle", "ready", 0, 61),
            c("streaming", "ready", 1, 3600),
            c("fresh", "ready", 0, 59),
            c("loading", "loading", 0, 3600),
            c("crashed", "error", 0, 120),
            c("crashed-leased", "error", 2, 120),
            c("crashed-recent", "error", 0, 10),
        ];
        let got = idle_victims(&all, ttl);
        assert_eq!(
            got,
            vec![("idle".to_string(), "idle"), ("crashed".to_string(), "crash"), ("crashed-leased".to_string(), "crash")]
        );
    }

    #[test]
    fn lease_counts_and_touches() {
        let usage = Usage::new();
        *usage.last_used.lock().unwrap() = Instant::now() - Duration::from_secs(100);
        let a = Lease::new(usage.clone());
        let b = Lease::new(usage.clone());
        assert_eq!(usage_info(&usage), (0, 2));
        drop(a);
        assert_eq!(usage.leases(), 1);
        *usage.last_used.lock().unwrap() = Instant::now() - Duration::from_secs(100);
        drop(b);
        assert_eq!(usage_info(&usage), (0, 0));
    }
}
