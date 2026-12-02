//! Resumable, checksum-verified download manager.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use futures::StreamExt;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::catalog::{self, quant};
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::gguf;
use crate::state::{new_id, now, AppState, Shared};

const MAX_ACTIVE: usize = 2;
const GIB: u64 = 1024 * 1024 * 1024;
const MAX_RETRIES: u32 = 5;
const ACTIVE_STATUSES: &str = "('queued','downloading','paused','verifying')";

#[derive(Default)]
pub struct DownloadManager {
    active: Mutex<HashMap<String, Active>>,
    wake: Notify,
}

struct Active {
    cancel: CancellationToken,
    handle: JoinHandle<()>,
}

impl DownloadManager {
    /// Stops running jobs without changing their status, so they are requeued on next start.
    pub async fn shutdown(&self) {
        let all: Vec<Active> = self.active.lock().await.drain().map(|(_, a)| a).collect();
        for a in &all {
            a.cancel.cancel();
        }
        let handles = futures::future::join_all(all.into_iter().map(|a| a.handle));
        let _ = tokio::time::timeout(Duration::from_secs(5), handles).await;
    }
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Download {
    id: String,
    source: String,
    repo: String,
    variant: String,
    status: String,
    total_bytes: i64,
    done_bytes: i64,
    error: Option<String>,
    created_at: String,
}

/// Persisted in `downloads.files_json`: everything needed to run the job and register the model.
#[derive(Debug, Serialize, Deserialize)]
struct JobSpec {
    dir: PathBuf,
    files: Vec<JobFile>,
    mmproj: Option<String>,
    quant: Option<String>,
    display_name: String,
    ctx_max: Option<u64>,
    arch: Option<String>,
    params: Option<serde_json::Value>,
    /// `gguf` or `mlx`; MLX files keep their repo subpaths under `dir`, which becomes the model path.
    #[serde(default = "gguf_format")]
    format: String,
}

fn gguf_format() -> String {
    "gguf".into()
}

#[derive(Debug, Serialize, Deserialize)]
struct JobFile {
    name: String,
    url: String,
    size: u64,
    sha256: Option<String>,
}

#[derive(Deserialize)]
pub struct CreateReq {
    source: String,
    id: String,
    variant_key: String,
    /// The detail's `format`, so a repo with both GGUF and MLX files downloads the one shown.
    format: Option<String>,
}

const SELECT: &str = "SELECT id, source, repo, variant, status, total_bytes, done_bytes, error, created_at FROM downloads";

async fn get_row(s: &AppState, id: &str) -> ApiResult<Download> {
    sqlx::query_as::<_, Download>(&format!("{SELECT} WHERE id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("download"))
}

async fn set_status(s: &AppState, id: &str, status: &str, error: Option<&str>) -> ApiResult<()> {
    sqlx::query("UPDATE downloads SET status = ?, error = ? WHERE id = ?")
        .bind(status)
        .bind(error)
        .bind(id)
        .execute(&s.db)
        .await?;
    s.emit(Event::DownloadStatus { id: id.into(), status: status.into(), error: error.map(String::from) });
    Ok(())
}

fn safe_component(s: &str) -> String {
    quant::dir_name(&s.replace('/', "__"))
}

fn model_dir(s: &AppState, source: &str, repo: &str, variant: &str) -> PathBuf {
    let base = s.models_dir().join(source);
    match source {
        "ollama" => base.join(format!("{}__{}", safe_component(repo), safe_component(variant))),
        _ => base.join(safe_component(repo)).join(quant::dir_name(variant)),
    }
}

fn file_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

pub async fn list(State(s): State<Shared>) -> ApiResult<Json<Vec<Download>>> {
    let rows = sqlx::query_as::<_, Download>(&format!("{SELECT} ORDER BY created_at DESC")).fetch_all(&s.db).await?;
    Ok(Json(rows))
}

pub async fn create(State(s): State<Shared>, Json(req): Json<CreateReq>) -> ApiResult<Json<Download>> {
    let exists: Option<(String,)> = sqlx::query_as(&format!(
        "SELECT id FROM models WHERE source = ?1 AND repo = ?2 AND variant = ?3
         UNION ALL SELECT id FROM downloads WHERE source = ?1 AND repo = ?2 AND variant = ?3 AND status IN {ACTIVE_STATUSES}"
    ))
    .bind(&req.source)
    .bind(&req.id)
    .bind(&req.variant_key)
    .fetch_optional(&s.db)
    .await?;
    if exists.is_some() {
        return Err(ApiError::conflict("already_exists", "this model variant is already downloaded or downloading"));
    }

    let detail = catalog::resolve_detail(&s, &req.source, &req.id, req.format.as_deref() == Some("mlx")).await?;
    if let Some(reason) = &detail.unsupported {
        return Err(ApiError::bad_request("unsupported_model", reason.clone()));
    }
    let mlx = detail.format == "mlx";
    if mlx {
        let kind = if detail.engine == Some(crate::mlx::Kind::Vlm.name()) { crate::mlx::Kind::Vlm } else { crate::mlx::Kind::Lm };
        crate::mlx::require_engine(&s, kind).await?;
    }
    let v = detail
        .variants
        .iter()
        .find(|v| v.key == req.variant_key)
        .ok_or_else(|| ApiError::not_found("variant"))?;

    let mut files: Vec<JobFile> = v
        .files
        .iter()
        .map(|f| JobFile {
            name: if mlx { f.path.clone() } else { file_name(&f.path) },
            url: f.url.clone(),
            size: f.size,
            sha256: f.sha256.clone(),
        })
        .collect();
    let mmproj = v.mmproj.as_ref().map(|m| {
        let name = file_name(&m.path);
        files.push(JobFile { name: name.clone(), url: m.url.clone(), size: m.size, sha256: m.sha256.clone() });
        name
    });
    let total: u64 = files.iter().map(|f| f.size).sum();
    let free = s.free_disk();
    if free < total + GIB {
        return Err(ApiError::conflict(
            "insufficient_disk",
            format!("needs {:.1} GB free (+1 GB headroom), {:.1} GB available", total as f64 / 1e9, free as f64 / 1e9),
        ));
    }

    let base_name = match req.source.as_str() {
        "ollama" => req.id.clone(),
        _ => req.id.rsplit('/').next().unwrap_or(&req.id).to_string(),
    };
    let label = match req.source.as_str() {
        "ollama" => format!("{}:{}", base_name, v.key),
        _ => base_name,
    };
    let display_name = match &v.quant {
        // MLX repo names usually carry the quantization already ("Qwen3-0.6B-4bit").
        Some(_) if mlx && (label.to_ascii_lowercase().contains("bit") || label.to_ascii_lowercase().contains("mlx")) => label,
        Some(q) if q != "default" => format!("{label} {q}"),
        _ => label,
    };
    let spec = JobSpec {
        dir: model_dir(&s, &req.source, &req.id, &v.key),
        files,
        mmproj,
        quant: if mlx { None } else { v.quant.clone().filter(|q| q != "default") },
        display_name,
        ctx_max: detail.ctx_max,
        arch: detail.arch.clone(),
        params: v.params.clone(),
        format: detail.format.into(),
    };

    let id = new_id();
    sqlx::query(
        "INSERT INTO downloads (id, source, repo, variant, status, total_bytes, done_bytes, error, files_json, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, 0, NULL, ?, ?)",
    )
    .bind(&id)
    .bind(&req.source)
    .bind(&req.id)
    .bind(&req.variant_key)
    .bind(total as i64)
    .bind(serde_json::to_string(&spec)?)
    .bind(now())
    .execute(&s.db)
    .await?;
    s.emit(Event::DownloadStatus { id: id.clone(), status: "queued".into(), error: None });
    s.downloads.wake.notify_one();
    Ok(Json(get_row(&s, &id).await?))
}

/// Sets the status under the scheduler lock (so a concurrent `schedule` cannot restart the job),
/// then stops the running job (if any) and waits until it has released its files.
async fn stop_job(s: &AppState, id: &str, status: &str) -> ApiResult<()> {
    let active = {
        let mut map = s.downloads.active.lock().await;
        set_status(s, id, status, None).await?;
        map.remove(id)
    };
    if let Some(a) = active {
        a.cancel.cancel();
        let _ = a.handle.await;
    }
    s.downloads.wake.notify_one();
    Ok(())
}

pub async fn pause(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Download>> {
    let row = get_row(&s, &id).await?;
    if !matches!(row.status.as_str(), "queued" | "downloading" | "verifying") {
        return Err(ApiError::conflict("invalid_state", format!("cannot pause a {} download", row.status)));
    }
    stop_job(&s, &id, "paused").await?;
    Ok(Json(get_row(&s, &id).await?))
}

pub async fn resume(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Download>> {
    let row = get_row(&s, &id).await?;
    if !matches!(row.status.as_str(), "paused" | "failed") {
        return Err(ApiError::conflict("invalid_state", format!("cannot resume a {} download", row.status)));
    }
    set_status(&s, &id, "queued", None).await?;
    s.downloads.wake.notify_one();
    Ok(Json(get_row(&s, &id).await?))
}

pub async fn cancel(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Download>> {
    let row = get_row(&s, &id).await?;
    if matches!(row.status.as_str(), "completed" | "cancelled") {
        return Err(ApiError::conflict("invalid_state", format!("cannot cancel a {} download", row.status)));
    }
    stop_job(&s, &id, "cancelled").await?;
    remove_job_files(&s, &id).await;
    Ok(Json(get_row(&s, &id).await?))
}

pub async fn remove(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    let row = get_row(&s, &id).await?;
    if !matches!(row.status.as_str(), "completed" | "failed" | "cancelled") {
        return Err(ApiError::conflict("invalid_state", "only finished downloads can be removed"));
    }
    if row.status == "failed" {
        remove_job_files(&s, &id).await;
    }
    sqlx::query("DELETE FROM downloads WHERE id = ?").bind(&id).execute(&s.db).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn load_spec(s: &AppState, id: &str) -> ApiResult<JobSpec> {
    let (json,): (String,) =
        sqlx::query_as("SELECT files_json FROM downloads WHERE id = ?").bind(id).fetch_one(&s.db).await?;
    Ok(serde_json::from_str(&json)?)
}

async fn remove_job_files(s: &AppState, id: &str) {
    let Ok(spec) = load_spec(s, id).await else { return };
    remove_model_dir(s, &spec.dir).await;
}

/// Removes a model directory and its now-empty parent (e.g. `models/hf/<owner>__<repo>`).
pub async fn remove_model_dir(s: &AppState, dir: &Path) {
    if !dir.starts_with(s.models_dir()) {
        tracing::warn!("refusing to delete {} outside models dir", dir.display());
        return;
    }
    if let Err(e) = tokio::fs::remove_dir_all(dir).await {
        if e.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!("failed to remove {}: {e}", dir.display());
        }
    }
    if let Some(parent) = dir.parent() {
        if parent != s.models_dir() && parent.parent() != Some(&s.models_dir()) {
            let _ = tokio::fs::remove_dir(parent).await; // only succeeds when empty
        }
    }
}

/// Target directories of queued, running, paused and verifying downloads.
pub async fn active_dirs(s: &AppState) -> ApiResult<Vec<PathBuf>> {
    let rows: Vec<String> = sqlx::query_scalar(&format!("SELECT files_json FROM downloads WHERE status IN {ACTIVE_STATUSES}"))
        .fetch_all(&s.db)
        .await?;
    Ok(rows.iter().filter_map(|j| serde_json::from_str::<JobSpec>(j).ok()).map(|spec| spec.dir).collect())
}

/// Requeues interrupted jobs and starts the scheduler loop.
pub async fn recover(s: &Shared) -> anyhow::Result<()> {
    sqlx::query("UPDATE downloads SET status = 'queued' WHERE status IN ('downloading', 'verifying')")
        .execute(&s.db)
        .await?;
    let s = s.clone();
    tokio::spawn(async move {
        loop {
            if let Err(e) = schedule(&s).await {
                tracing::error!("download scheduler: {e}");
            }
            s.downloads.wake.notified().await;
        }
    });
    Ok(())
}

async fn schedule(s: &Shared) -> ApiResult<()> {
    let mut active = s.downloads.active.lock().await;
    active.retain(|_, a| !a.handle.is_finished());
    let slots = MAX_ACTIVE.saturating_sub(active.len());
    if slots == 0 {
        return Ok(());
    }
    let queued: Vec<(String,)> =
        sqlx::query_as("SELECT id FROM downloads WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?")
            .bind(slots as i64)
            .fetch_all(&s.db)
            .await?;
    for (id,) in queued {
        set_status(s, &id, "downloading", None).await?;
        let cancel = CancellationToken::new();
        let handle = {
            let (s, id, cancel) = (s.clone(), id.clone(), cancel.clone());
            tokio::spawn(async move {
                let result = run_job(&s, &id, &cancel).await;
                if !cancel.is_cancelled() {
                    let (status, error) = match &result {
                        Ok(()) => ("completed", None),
                        Err(JobError::Fatal(m)) => ("failed", Some(m.as_str())),
                        Err(JobError::Cancelled) => ("paused", None),
                        Err(JobError::Retryable(m)) => ("failed", Some(m.as_str())),
                    };
                    if let Some(e) = error {
                        tracing::warn!(download = %id, "download failed: {e}");
                    }
                    let _ = set_status(&s, &id, status, error).await;
                }
                s.downloads.active.lock().await.remove(&id);
                s.downloads.wake.notify_one();
            })
        };
        active.insert(id, Active { cancel, handle });
    }
    Ok(())
}

#[derive(Debug)]
enum JobError {
    Cancelled,
    Retryable(String),
    Fatal(String),
}

impl From<ApiError> for JobError {
    fn from(e: ApiError) -> Self {
        JobError::Fatal(e.message)
    }
}

impl From<std::io::Error> for JobError {
    fn from(e: std::io::Error) -> Self {
        JobError::Fatal(format!("io error: {e}"))
    }
}

struct Progress<'a> {
    s: &'a AppState,
    id: &'a str,
    total: u64,
    done: u64,
    last_emit: Instant,
    last_emit_bytes: u64,
    last_persist: Instant,
    speed: f64,
}

impl Progress<'_> {
    async fn add(&mut self, n: u64) {
        self.done += n;
        let since = self.last_emit.elapsed();
        if since >= Duration::from_millis(250) {
            let inst = (self.done.saturating_sub(self.last_emit_bytes)) as f64 / since.as_secs_f64();
            self.speed = if self.speed == 0.0 { inst } else { self.speed * 0.7 + inst * 0.3 };
            self.last_emit = Instant::now();
            self.last_emit_bytes = self.done;
            self.emit();
        }
        if self.last_persist.elapsed() >= Duration::from_secs(1) {
            self.last_persist = Instant::now();
            self.persist().await;
        }
    }
    fn reset_to(&mut self, done: u64) {
        self.done = done;
        self.last_emit_bytes = done;
    }
    fn emit(&self) {
        self.s.emit(Event::DownloadProgress {
            id: self.id.into(),
            done_bytes: self.done,
            total_bytes: self.total,
            bytes_per_sec: self.speed as u64,
        });
    }
    async fn persist(&self) {
        let _ = sqlx::query("UPDATE downloads SET done_bytes = ? WHERE id = ?")
            .bind(self.done as i64)
            .bind(self.id)
            .execute(&self.s.db)
            .await;
    }
}

async fn run_job(s: &Shared, id: &str, cancel: &CancellationToken) -> Result<(), JobError> {
    let row = get_row(s, id).await?;
    let spec = load_spec(s, id).await?;
    tokio::fs::create_dir_all(&spec.dir).await?;

    let total: u64 = spec.files.iter().map(|f| f.size).sum();
    let mut done = 0u64;
    for f in &spec.files {
        let dest = spec.dir.join(&f.name);
        if let Ok(m) = tokio::fs::metadata(&dest).await {
            if m.len() == f.size {
                done += f.size;
                continue;
            }
        }
        if let Ok(m) = tokio::fs::metadata(part_path(&dest)).await {
            done += m.len().min(f.size);
        }
    }
    let mut progress = Progress {
        s,
        id,
        total,
        done,
        last_emit: Instant::now(),
        last_emit_bytes: done,
        last_persist: Instant::now(),
        speed: 0.0,
    };
    progress.emit();

    let hf_token = if row.source == "hf" { s.hf_token().await } else { None };
    let mut completed_bytes = 0u64;
    for f in &spec.files {
        let dest = spec.dir.join(&f.name);
        if let Some(parent) = dest.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let already = tokio::fs::metadata(&dest).await.map(|m| m.len() == f.size).unwrap_or(false);
        if !already {
            let mut attempt = 0;
            loop {
                match download_file(s, &row, f, &dest, hf_token.as_deref(), cancel, &mut progress, completed_bytes).await {
                    Ok(()) => break,
                    Err(JobError::Retryable(msg)) if attempt < MAX_RETRIES => {
                        let wait = Duration::from_secs(1 << attempt);
                        tracing::warn!(download = %id, file = %f.name, "retrying in {wait:?}: {msg}");
                        attempt += 1;
                        tokio::select! {
                            _ = tokio::time::sleep(wait) => {}
                            _ = cancel.cancelled() => return Err(JobError::Cancelled),
                        }
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        completed_bytes += f.size;
        progress.reset_to(completed_bytes);
    }
    progress.persist().await;
    progress.emit();

    if cancel.is_cancelled() {
        return Err(JobError::Cancelled);
    }
    set_status(s, id, "verifying", None).await?;
    if let Some(params) = &spec.params {
        tokio::fs::write(spec.dir.join("params.json"), serde_json::to_vec_pretty(params).unwrap_or_default()).await?;
    }
    register_model(s, &row, &spec).await?;
    crate::agents::spawn_sync(s);
    Ok(())
}

fn part_path(dest: &Path) -> PathBuf {
    let mut p = dest.as_os_str().to_owned();
    p.push(".part");
    PathBuf::from(p)
}

async fn hash_existing(path: PathBuf) -> std::io::Result<(Sha256, u64)> {
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut f = std::fs::File::open(&path)?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        let mut len = 0u64;
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            len += n as u64;
        }
        Ok((hasher, len))
    })
    .await
    .map_err(std::io::Error::other)?
}

#[allow(clippy::too_many_arguments)]
async fn download_file(
    s: &AppState,
    row: &Download,
    f: &JobFile,
    dest: &Path,
    hf_token: Option<&str>,
    cancel: &CancellationToken,
    progress: &mut Progress<'_>,
    base_done: u64,
) -> Result<(), JobError> {
    let part = part_path(dest);
    let (mut hasher, mut existing) = match tokio::fs::metadata(&part).await {
        Ok(_) => hash_existing(part.clone()).await?,
        Err(_) => (Sha256::new(), 0),
    };
    if existing > f.size && f.size > 0 {
        tokio::fs::remove_file(&part).await?;
        (hasher, existing) = (Sha256::new(), 0);
    }
    progress.reset_to(base_done + existing);

    let mut file = tokio::fs::OpenOptions::new().create(true).append(true).open(&part).await?;
    if existing < f.size || f.size == 0 {
        let mut req = s.http.get(&f.url);
        if let Some(t) = hf_token {
            req = req.bearer_auth(t);
        }
        if existing > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={existing}-"));
        }
        let resp = tokio::select! {
            r = req.send() => r.map_err(|e| JobError::Retryable(format!("request failed: {e}")))?,
            _ = cancel.cancelled() => return Err(JobError::Cancelled),
        };
        let status = resp.status();
        match status {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN if row.source == "hf" => {
                return Err(JobError::Fatal(format!(
                    "auth_required: accept the license at https://huggingface.co/{} and set a Hugging Face token in Settings",
                    row.repo
                )));
            }
            StatusCode::RANGE_NOT_SATISFIABLE => {
                drop(file);
                tokio::fs::remove_file(&part).await?;
                return Err(JobError::Retryable("range not satisfiable; restarting file".into()));
            }
            StatusCode::OK if existing > 0 => {
                // Server ignored the Range header: restart from scratch.
                file.set_len(0).await?;
                hasher = Sha256::new();
                existing = 0;
                progress.reset_to(base_done);
            }
            StatusCode::OK | StatusCode::PARTIAL_CONTENT => {}
            s if s.is_server_error() || s == StatusCode::TOO_MANY_REQUESTS => {
                return Err(JobError::Retryable(format!("server returned {s}")));
            }
            s => return Err(JobError::Fatal(format!("download failed: {} returned {s}", f.url))),
        }

        let mut stream = resp.bytes_stream();
        let mut written = existing;
        loop {
            let chunk = tokio::select! {
                c = stream.next() => c,
                _ = cancel.cancelled() => {
                    let _ = file.flush().await;
                    progress.persist().await;
                    return Err(JobError::Cancelled);
                }
            };
            let Some(chunk) = chunk else { break };
            let chunk = chunk.map_err(|e| JobError::Retryable(format!("connection interrupted: {e}")))?;
            file.write_all(&chunk).await?;
            hasher.update(&chunk);
            written += chunk.len() as u64;
            progress.add(chunk.len() as u64).await;
        }
        file.flush().await?;
        if f.size > 0 && written < f.size {
            return Err(JobError::Retryable(format!("incomplete download ({written} of {} bytes)", f.size)));
        }
    }
    file.sync_all().await?;
    drop(file);

    if let Some(expected) = &f.sha256 {
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(JobError::Fatal(format!("checksum_mismatch: {} expected {expected}, got {actual}", f.name)));
        }
    }
    tokio::fs::rename(&part, dest).await?;
    Ok(())
}

async fn register_model(s: &AppState, row: &Download, spec: &JobSpec) -> Result<(), JobError> {
    if spec.format == "mlx" {
        return register_mlx(s, row, spec).await;
    }
    let primary = spec.dir.join(&spec.files[0].name);
    let p = primary.clone();
    let info = tokio::task::spawn_blocking(move || gguf::read_file(&p))
        .await
        .map_err(|e| JobError::Fatal(e.to_string()))?
        .map_err(|e| JobError::Fatal(format!("{e} ({})", primary.display())))?;
    if info.is_adapter {
        return Err(JobError::Fatal(format!("unsupported_model: {}", gguf::ADAPTER_MESSAGE)));
    }
    let ctx_max = info.context_length.or(spec.ctx_max);
    let mmproj_path = spec.mmproj.as_ref().map(|m| spec.dir.join(m).to_string_lossy().into_owned());
    let size: u64 = spec.files.iter().map(|f| f.size).sum();
    let model_id = new_id();
    let is_embedding = gguf::is_embedding_model(&info, &[&row.repo, &spec.display_name]);
    // Embedding models use the context as their batch size; keep that small.
    let load_ctx = if is_embedding {
        ctx_max.unwrap_or(8192).min(8192) as i64
    } else {
        let ctx_max = ctx_max.map(|c| c as i64);
        let path = primary.to_string_lossy();
        let mem = crate::models::memory_model(s, &path, mmproj_path.as_deref(), "gguf", size, ctx_max).await;
        crate::context::default_ctx(mem, s.gpu_budget(), ctx_max)
    };
    sqlx::query(
        "INSERT INTO models (id, source, repo, variant, display_name, primary_path, mmproj_path, size_bytes, quant, arch,
         ctx_max, has_vision, load_ctx, load_ngl, added_at, is_embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 999, ?, ?)",
    )
    .bind(&model_id)
    .bind(&row.source)
    .bind(&row.repo)
    .bind(&row.variant)
    .bind(&spec.display_name)
    .bind(primary.to_string_lossy().as_ref())
    .bind(&mmproj_path)
    .bind(size as i64)
    .bind(&spec.quant)
    .bind(info.architecture.or_else(|| spec.arch.clone()))
    .bind(ctx_max.map(|c| c as i64))
    .bind(mmproj_path.is_some())
    .bind(load_ctx as i64)
    .bind(now())
    .bind(is_embedding)
    .execute(&s.db)
    .await
    .map_err(|e| JobError::Fatal(format!("database error: {e}")))?;
    s.emit(Event::ModelAdded { id: model_id });
    Ok(())
}

/// MLX models are directories: `primary_path` is the directory, metadata comes from its `config.json`.
/// `has_vision` marks models that run on mlx_vlm.server (image input).
async fn register_mlx(s: &AppState, row: &Download, spec: &JobSpec) -> Result<(), JobError> {
    let dir = spec.dir.clone();
    let cfg = tokio::task::spawn_blocking(move || crate::mlx::read_config(&dir))
        .await
        .map_err(|e| JobError::Fatal(e.to_string()))?
        .ok_or_else(|| JobError::Fatal(format!("missing or invalid config.json in {}", spec.dir.display())))?;
    let vision = cfg.vision && crate::mlx::plan(s, &cfg).await.map_err(|e| JobError::Fatal(e.message))?.kind == crate::mlx::Kind::Vlm;
    let ctx_max = cfg.ctx_max.or(spec.ctx_max);
    let size: u64 = spec.files.iter().map(|f| f.size).sum();
    let mem = crate::context::MemoryModel::estimate(size, cfg.kv_bytes_per_token, true);
    let load_ctx = crate::context::default_ctx(mem, s.gpu_budget(), ctx_max.map(|c| c as i64));
    let model_id = new_id();
    sqlx::query(
        "INSERT INTO models (id, source, repo, variant, display_name, primary_path, mmproj_path, size_bytes, quant, arch,
         ctx_max, has_vision, load_ctx, load_ngl, added_at, format) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 999, ?, 'mlx')",
    )
    .bind(&model_id)
    .bind(&row.source)
    .bind(&row.repo)
    .bind(&row.variant)
    .bind(&spec.display_name)
    .bind(spec.dir.to_string_lossy().as_ref())
    .bind(size as i64)
    .bind(crate::mlx::quant_tag(cfg.bits))
    .bind(cfg.model_type.or_else(|| spec.arch.clone()))
    .bind(ctx_max.map(|c| c as i64))
    .bind(vision)
    .bind(load_ctx as i64)
    .bind(now())
    .execute(&s.db)
    .await
    .map_err(|e| JobError::Fatal(format!("database error: {e}")))?;
    s.emit(Event::ModelAdded { id: model_id });
    Ok(())
}
