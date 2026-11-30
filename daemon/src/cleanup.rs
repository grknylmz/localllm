//! Disk usage of LocalLLM's data and permanent cleanup of reclaimable files: leftovers of
//! LocalLLM itself, other LLM apps' model stores, macOS caches, the Trash and the largest folders
//! of the home directory.
//!
//! A scan registers every deletable item under a stable id; deletes accept only registered ids
//! and re-check each path against the item's scan root before removing it.

mod largest;
mod stores;

use std::collections::{HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use axum::extract::State;
use axum::Json;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

use crate::error::{ApiError, ApiResult};
use crate::models::ModelRow;
use crate::state::{AppState, Shared};

pub use largest::largest;

const MIB: u64 = 1024 * 1024;
/// Unreferenced attachments younger than this may belong to a message being written.
const ATTACHMENT_GRACE: Duration = Duration::from_secs(24 * 3600);
const DAEMON_LOG_MIN: u64 = MIB;
const USER_CACHE_MIN: u64 = 50 * MIB;
/// Electron's caches in the data dir: shown in the breakdown, never deleted here.
const APP_CACHE_DIRS: [&str; 8] = [
    "Cache",
    "Code Cache",
    "GPUCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
    "GraphiteDawnCache",
    "GPUPersistentCache",
    "blob_storage",
];
const STALE_ITEM: &str = "Item changed since the last scan; rescan.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    Model,
    OrphanModelDir,
    PartFile,
    OrphanAttachments,
    OrphanKnowledge,
    OldLogs,
    DaemonLog,
    HfRepo,
    HfOrphanBlobs,
    HfXetCache,
    OllamaModel,
    LmstudioModel,
    UserCache,
    XcodeDerivedData,
    Trash,
    Largest,
}

impl ItemKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            ItemKind::Model => "model",
            ItemKind::OrphanModelDir => "orphan_model_dir",
            ItemKind::PartFile => "part_file",
            ItemKind::OrphanAttachments => "orphan_attachments",
            ItemKind::OrphanKnowledge => "orphan_knowledge",
            ItemKind::OldLogs => "old_logs",
            ItemKind::DaemonLog => "daemon_log",
            ItemKind::HfRepo => "hf_repo",
            ItemKind::HfOrphanBlobs => "hf_orphan_blobs",
            ItemKind::HfXetCache => "hf_xet_cache",
            ItemKind::OllamaModel => "ollama_model",
            ItemKind::LmstudioModel => "lmstudio_model",
            ItemKind::UserCache => "user_cache",
            ItemKind::XcodeDerivedData => "xcode_derived_data",
            ItemKind::Trash => "trash",
            ItemKind::Largest => "largest",
        }
    }

    fn action(self) -> &'static str {
        match self {
            ItemKind::Model => "delete_model",
            ItemKind::DaemonLog => "truncate",
            ItemKind::Trash => "empty_trash",
            _ => "delete",
        }
    }
}

/// What a registered item deletes: `paths`, each of which must lie strictly inside `root`.
#[derive(Debug, Clone)]
pub struct Target {
    kind: ItemKind,
    paths: Vec<PathBuf>,
    root: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
pub struct CleanupItem {
    pub(crate) id: String,
    pub(crate) kind: ItemKind,
    pub(crate) label: String,
    pub(crate) detail: Option<String>,
    path: Option<String>,
    pub(crate) bytes: Option<u64>,
    model_id: Option<String>,
    /// LocalLLM model holding the same weights.
    duplicate_of: Option<String>,
    last_used_at: Option<String>,
    loaded: bool,
    action: &'static str,
}

fn item_id(kind: ItemKind, key: &str) -> String {
    let mut h = Sha1::new();
    h.update(kind.as_str().as_bytes());
    h.update([0]);
    h.update(key.as_bytes());
    hex::encode(h.finalize())
}

/// A deletable item and its registry target. `path` is shown (and hashed into the id): the single
/// path, or the root of an aggregated item.
fn found(kind: ItemKind, label: impl Into<String>, path: &Path, root: &Path, paths: Vec<PathBuf>, bytes: Option<u64>) -> (CleanupItem, Target) {
    let shown = path.display().to_string();
    (
        CleanupItem {
            id: item_id(kind, &shown),
            kind,
            label: label.into(),
            detail: None,
            path: Some(shown),
            bytes,
            model_id: None,
            duplicate_of: None,
            last_used_at: None,
            loaded: false,
            action: kind.action(),
        },
        Target { kind, paths, root: root.to_path_buf() },
    )
}

#[derive(Default)]
pub struct Registry {
    items: std::sync::Mutex<HashMap<String, Target>>,
    largest: std::sync::Mutex<HashMap<PathBuf, (Instant, largest::LargestResult)>>,
}

impl Registry {
    /// Replaces the targets of the cleanup scan; largest-folder entries stay registered.
    fn replace_scan(&self, found: impl IntoIterator<Item = (String, Target)>) {
        let mut items = self.items.lock().unwrap();
        items.retain(|_, t| t.kind == ItemKind::Largest);
        items.extend(found);
    }

    fn add(&self, found: impl IntoIterator<Item = (String, Target)>) {
        self.items.lock().unwrap().extend(found);
    }

    /// Kind of a registered item; None when the id is unknown or stale.
    pub(crate) fn kind_of(&self, id: &str) -> Option<ItemKind> {
        self.items.lock().unwrap().get(id).map(|t| t.kind)
    }
}

pub(crate) fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// `3.2 GB` from 1 GiB up, otherwise `640 MB`.
pub(crate) fn human(bytes: u64) -> String {
    if bytes >= 1024 * MIB {
        format!("{:.1} GB", bytes as f64 / (1024 * MIB) as f64)
    } else {
        format!("{} MB", bytes.div_ceil(MIB))
    }
}

/// Allocated bytes under `p` (not following symlinks or crossing volumes); unreadable entries are skipped.
pub(crate) fn dir_size(p: &Path) -> u64 {
    let total = AtomicU64::new(0);
    ignore::WalkBuilder::new(p)
        .standard_filters(false)
        .hidden(false)
        .follow_links(false)
        .same_file_system(true)
        .build_parallel()
        .run(|| {
            let total = &total;
            Box::new(move |entry| {
                if let Ok(e) = entry {
                    if let Ok(m) = std::fs::symlink_metadata(e.path()) {
                        total.fetch_add(m.blocks() * 512, Ordering::Relaxed);
                    }
                }
                ignore::WalkState::Continue
            })
        });
    total.into_inner()
}

/// Deletes `p` (a symlink itself, never its target) and returns the bytes it held.
pub(crate) fn remove_path(p: &Path) -> std::io::Result<u64> {
    let meta = match std::fs::symlink_metadata(p) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let size = dir_size(p);
    if meta.is_dir() {
        std::fs::remove_dir_all(p)?;
    } else {
        std::fs::remove_file(p)?;
    }
    Ok(size)
}

fn file_len(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

fn read_dir_paths(p: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(p).map(|rd| rd.filter_map(Result::ok).map(|e| e.path()).collect()).unwrap_or_default()
}

fn is_dir(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())
}

// ---- storage breakdown ----

#[derive(Serialize)]
pub struct Volume {
    mount: String,
    total_bytes: u64,
    free_bytes: u64,
}

#[derive(Serialize)]
pub struct StoragePart {
    key: &'static str,
    label: &'static str,
    path: String,
    bytes: u64,
}

#[derive(Serialize)]
pub struct StorageInfo {
    volume: Volume,
    localllm: Vec<StoragePart>,
}

/// Mount point of the volume holding `p`.
fn mount_of(p: &Path) -> Option<String> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(p.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is NUL-terminated and `st` is a valid out-pointer.
    if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    // SAFETY: statfs fills f_mntonname with a NUL-terminated string.
    let name = unsafe { std::ffi::CStr::from_ptr(st.f_mntonname.as_ptr()) };
    Some(name.to_string_lossy().into_owned())
}

pub async fn storage(State(s): State<Shared>) -> ApiResult<Json<StorageInfo>> {
    let latest = s.metrics.latest();
    let data = s.data_dir.clone();
    let models = s.models_dir();
    let attachments = s.attachments_dir();
    let (volume, localllm) = tokio::task::spawn_blocking(move || {
        let (total, free) = match latest.filter(|l| l.disk_total_bytes > 0) {
            Some(l) => (l.disk_total_bytes, l.disk_free_bytes),
            None => (fs2::total_space(&data).unwrap_or(0), fs2::available_space(&data).unwrap_or(0)),
        };
        let volume = Volume { mount: mount_of(&data).unwrap_or_else(|| "/".into()), total_bytes: total, free_bytes: free };
        let part = |key, label, path: PathBuf| StoragePart { key, label, bytes: dir_size(&path), path: path.display().to_string() };
        let db: u64 = ["localllm.db", "localllm.db-wal", "localllm.db-shm"].iter().map(|f| file_len(&data.join(f))).sum();
        let app_cache: u64 = APP_CACHE_DIRS.iter().map(|d| dir_size(&data.join(d))).sum();
        let parts = vec![
            part("models", "Models", models),
            part("attachments", "Attachments", attachments),
            part("knowledge", "Knowledge", data.join("knowledge")),
            part("logs", "Logs", data.join("logs")),
            part("cache", "Engine cache", data.join("cache")),
            StoragePart { key: "database", label: "Database", path: data.join("localllm.db").display().to_string(), bytes: db },
            StoragePart { key: "app_cache", label: "App cache", path: data.display().to_string(), bytes: app_cache },
        ];
        (volume, parts)
    })
    .await
    .map_err(|e| ApiError::internal(format!("storage scan failed: {e}")))?;
    Ok(Json(StorageInfo { volume, localllm }))
}

// ---- cleanup scan ----

#[derive(Serialize)]
pub struct CleanupGroup {
    key: &'static str,
    label: &'static str,
    pub(crate) items: Vec<CleanupItem>,
}

#[derive(Serialize)]
pub struct CleanupScan {
    pub(crate) groups: Vec<CleanupGroup>,
}

/// Directories a LocalLLM model lives in: the MLX model directory, or a GGUF file's directory.
fn model_dir(m: &ModelRow) -> Option<PathBuf> {
    let p = Path::new(&m.primary_path);
    if m.format == "mlx" {
        Some(p.to_path_buf())
    } else {
        p.parent().map(Path::to_path_buf)
    }
}

/// Orphaned model directories and stray `.part` files under `models_dir`. A directory that
/// directly holds files is an orphan when no model or active download directory equals it,
/// contains it, or lies inside it; `.part` files outside active downloads and orphan directories
/// are listed one by one. The models dir and its per-source dirs are never candidates.
fn leftover_model_files(models_dir: &Path, referenced: &[PathBuf], active: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let related = |d: &Path, r: &Path| r == d || d.starts_with(r) || r.starts_with(d);
    let mut dirs_with_files = Vec::new();
    let mut parts = Vec::new();
    let mut stack = vec![models_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut has_files = false;
        for p in read_dir_paths(&dir) {
            let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
            if meta.is_dir() {
                stack.push(p);
            } else if p.file_name().is_some_and(|n| n != ".DS_Store") {
                has_files = true;
                if p.extension().is_some_and(|e| e == "part") {
                    parts.push(p);
                }
            }
        }
        let depth = dir.strip_prefix(models_dir).map(|r| r.components().count()).unwrap_or(0);
        if has_files && depth >= 2 {
            dirs_with_files.push(dir);
        }
    }
    dirs_with_files.sort();
    let mut orphans: Vec<PathBuf> = Vec::new();
    for d in dirs_with_files {
        if orphans.iter().any(|o| d.starts_with(o)) {
            continue;
        }
        if !referenced.iter().chain(active).any(|r| related(&d, r)) {
            orphans.push(d);
        }
    }
    parts.retain(|p| !active.iter().chain(&orphans).any(|d| p.starts_with(d)));
    parts.sort();
    (orphans, parts)
}

struct ScanInput {
    data_dir: PathBuf,
    models_dir: PathBuf,
    attachments_dir: PathBuf,
    home: PathBuf,
    models: Vec<ModelRow>,
    active: Vec<PathBuf>,
    attachment_ids: HashSet<String>,
    document_ids: HashSet<String>,
}

fn aggregate(kind: ItemKind, label: &str, root: &Path, paths: Vec<PathBuf>, unit: &str) -> Option<(CleanupItem, Target)> {
    if paths.is_empty() {
        return None;
    }
    let bytes = paths.iter().map(|p| dir_size(p)).sum();
    let n = paths.len();
    let (mut item, target) = found(kind, label, root, root, paths, Some(bytes));
    item.detail = Some(format!("{n} {unit}{}", if n == 1 { "" } else { "s" }));
    Some((item, target))
}

fn scan_leftovers(inp: &ScanInput) -> Vec<(CleanupItem, Target)> {
    let mut out = Vec::new();
    let referenced: Vec<PathBuf> = inp.models.iter().filter_map(model_dir).collect();
    let (orphans, parts) = leftover_model_files(&inp.models_dir, &referenced, &inp.active);
    for d in orphans {
        let label = d.strip_prefix(&inp.models_dir).unwrap_or(&d).display().to_string();
        let (mut item, target) = found(ItemKind::OrphanModelDir, label, &d, &inp.models_dir, vec![d.clone()], Some(dir_size(&d)));
        item.detail = Some("Model files with no library entry".into());
        out.push((item, target));
    }
    for p in parts {
        let label = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (mut item, target) = found(ItemKind::PartFile, label, &p, &inp.models_dir, vec![p.clone()], Some(dir_size(&p)));
        item.detail = Some("Unfinished download".into());
        out.push((item, target));
    }

    let now = SystemTime::now();
    let old_enough = |p: &Path| {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .is_ok_and(|t| now.duration_since(t).is_ok_and(|age| age > ATTACHMENT_GRACE))
    };
    let attachments: Vec<PathBuf> = read_dir_paths(&inp.attachments_dir)
        .into_iter()
        .filter(|p| is_dir(p))
        .filter(|p| p.file_name().is_some_and(|n| !inp.attachment_ids.contains(&*n.to_string_lossy())))
        .filter(|p| old_enough(p))
        .collect();
    out.extend(aggregate(ItemKind::OrphanAttachments, "Unreferenced attachments", &inp.attachments_dir, attachments, "attachment"));

    let knowledge_dir = inp.data_dir.join("knowledge");
    let knowledge: Vec<PathBuf> = read_dir_paths(&knowledge_dir)
        .into_iter()
        .filter(|p| is_dir(p))
        .filter(|p| p.file_name().is_some_and(|n| !inp.document_ids.contains(&*n.to_string_lossy())))
        .collect();
    out.extend(aggregate(ItemKind::OrphanKnowledge, "Deleted knowledge documents", &knowledge_dir, knowledge, "document"));

    let logs_dir = crate::logs::models_log_dir(&inp.data_dir);
    let suffixes: Vec<String> = inp.models.iter().map(|m| crate::logs::id_suffix(&m.id)).collect();
    let logs: Vec<PathBuf> = read_dir_paths(&logs_dir)
        .into_iter()
        .filter(|p| {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            name.ends_with(".log.1") || (name.ends_with(".log") && !suffixes.iter().any(|s| name.ends_with(s.as_str())))
        })
        .collect();
    out.extend(aggregate(ItemKind::OldLogs, "Old model logs", &logs_dir, logs, "file"));

    let daemon_log = crate::logs::daemon_log_path(&inp.data_dir);
    let size = file_len(&daemon_log);
    if size > DAEMON_LOG_MIN {
        let root = daemon_log.parent().unwrap_or(&inp.data_dir).to_path_buf();
        let (mut item, target) = found(ItemKind::DaemonLog, "Daemon log", &daemon_log, &root, vec![daemon_log.clone()], Some(size));
        item.detail = Some("Emptied, not deleted".into());
        out.push((item, target));
    }
    out
}

fn scan_system(home: &Path) -> Vec<(CleanupItem, Target)> {
    let mut out = Vec::new();
    let caches = home.join("Library/Caches");
    let mut cache_items: Vec<(CleanupItem, Target)> = read_dir_paths(&caches)
        .into_iter()
        .filter(|p| std::fs::symlink_metadata(p).is_ok())
        .filter_map(|p| {
            let bytes = dir_size(&p);
            (bytes >= USER_CACHE_MIN).then(|| {
                let label = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                found(ItemKind::UserCache, label, &p, &caches, vec![p.clone()], Some(bytes))
            })
        })
        .collect();
    cache_items.sort_by(|a, b| b.0.bytes.cmp(&a.0.bytes));
    out.extend(cache_items);

    let derived = home.join("Library/Developer/Xcode/DerivedData");
    if is_dir(&derived) {
        let root = derived.parent().unwrap().to_path_buf();
        out.push(found(ItemKind::XcodeDerivedData, "Xcode DerivedData", &derived, &root, vec![derived.clone()], Some(dir_size(&derived))));
    }

    let trash = home.join(".Trash");
    if trash.exists() {
        let readable = std::fs::read_dir(&trash).is_ok();
        let (mut item, target) = found(ItemKind::Trash, "Trash", &trash, &trash, vec![trash.clone()], readable.then(|| dir_size(&trash)));
        if !readable {
            item.detail = Some("Size unavailable without Full Disk Access".into());
        }
        out.push((item, target));
    }
    out
}

pub async fn scan(State(s): State<Shared>) -> ApiResult<Json<CleanupScan>> {
    run_scan(&s).await.map(Json)
}

/// Scans for reclaimable files and registers every item for [`delete_ids`].
pub async fn run_scan(s: &Shared) -> ApiResult<CleanupScan> {
    let models = crate::models::all_models(s).await?;
    let active = crate::downloads::active_dirs(s).await?;
    let attachment_ids: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(j.value, '$.id') FROM messages, json_each(messages.attachments_json) j
         WHERE json_valid(messages.attachments_json)",
    )
    .fetch_all(&s.db)
    .await?;
    let document_ids: Vec<String> = sqlx::query_scalar("SELECT id FROM documents").fetch_all(&s.db).await?;
    let loaded: HashSet<String> = s.runtime.list().await.into_iter().map(|r| r.model_id).collect();

    let mut model_items: Vec<CleanupItem> = models
        .iter()
        .map(|m| CleanupItem {
            id: item_id(ItemKind::Model, &m.id),
            kind: ItemKind::Model,
            label: m.display_name.clone(),
            detail: Some(format!("{} · {}", m.source, m.format)),
            path: model_dir(m).map(|d| d.display().to_string()),
            bytes: Some(m.size_bytes.max(0) as u64),
            model_id: Some(m.id.clone()),
            duplicate_of: None,
            last_used_at: m.last_used_at.clone(),
            loaded: loaded.contains(&m.id),
            action: ItemKind::Model.action(),
        })
        .collect();
    model_items.sort_by(|a, b| a.last_used_at.cmp(&b.last_used_at));

    let input = ScanInput {
        data_dir: s.data_dir.clone(),
        models_dir: s.models_dir(),
        attachments_dir: s.attachments_dir(),
        home: home(),
        models,
        active,
        attachment_ids: attachment_ids.into_iter().flatten().collect(),
        document_ids: document_ids.into_iter().collect(),
    };
    let (leftovers, llm_stores, system) = tokio::task::spawn_blocking(move || {
        (scan_leftovers(&input), stores::scan(&input.home, &input.models), scan_system(&input.home))
    })
    .await
    .map_err(|e| ApiError::internal(format!("cleanup scan failed: {e}")))?;

    let mut registered = Vec::new();
    let mut group = |key, label, found: Vec<(CleanupItem, Target)>| {
        let items = found
            .into_iter()
            .map(|(item, target)| {
                registered.push((item.id.clone(), target));
                item
            })
            .collect();
        CleanupGroup { key, label, items }
    };
    let groups = vec![
        CleanupGroup { key: "models", label: "LocalLLM models", items: model_items },
        group("leftovers", "LocalLLM leftovers", leftovers),
        group("llm_stores", "Other LLM apps", llm_stores),
        group("system", "Mac caches", system),
    ];
    s.cleanup.replace_scan(registered);
    Ok(CleanupScan { groups })
}

// ---- delete ----

#[derive(Deserialize)]
pub struct DeleteReq {
    ids: Vec<String>,
}

#[derive(Serialize)]
pub struct DeleteOutcome {
    id: String,
    pub(crate) ok: bool,
    pub(crate) freed_bytes: u64,
    pub(crate) error: Option<String>,
}

#[derive(Serialize)]
pub struct DeleteResponse {
    pub(crate) freed_bytes: u64,
    pub(crate) results: Vec<DeleteOutcome>,
}

fn check_inside(p: &Path, root: &Path) -> Result<(), String> {
    if p != root && p.starts_with(root) {
        Ok(())
    } else {
        Err(format!("{} is outside {}", p.display(), root.display()))
    }
}

/// Empties the Trash: directly when readable, otherwise through Finder (needs Automation consent).
async fn empty_trash(trash: &Path) -> Result<u64, String> {
    match std::fs::read_dir(trash) {
        Ok(_) => {
            let trash = trash.to_path_buf();
            tokio::task::spawn_blocking(move || {
                read_dir_paths(&trash).iter().try_fold(0, |acc, p| remove_path(p).map(|n| acc + n))
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            let out = tokio::process::Command::new("/usr/bin/osascript")
                .args(["-e", "tell application \"Finder\" to empty trash"])
                .output()
                .await
                .map_err(|e| format!("could not run osascript: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(0)
        }
        Err(e) => Err(e.to_string()),
    }
}

async fn delete_target(s: &AppState, t: &Target) -> Result<u64, String> {
    let t = t.clone();
    match t.kind {
        ItemKind::Model => Err("Models are deleted from the library.".into()),
        ItemKind::Trash => empty_trash(&t.root).await,
        ItemKind::OrphanModelDir => {
            let mut freed = 0;
            for p in &t.paths {
                check_inside(p, &t.root)?;
                let size = tokio::task::spawn_blocking({
                    let p = p.clone();
                    move || dir_size(&p)
                })
                .await
                .map_err(|e| e.to_string())?;
                crate::downloads::remove_model_dir(s, p).await;
                if p.exists() {
                    return Err(format!("could not delete {}", p.display()));
                }
                freed += size;
            }
            Ok(freed)
        }
        ItemKind::DaemonLog => {
            let p = &t.paths[0];
            check_inside(p, &t.root)?;
            let size = file_len(p);
            std::fs::OpenOptions::new().write(true).open(p).and_then(|f| f.set_len(0)).map_err(|e| e.to_string())?;
            Ok(size)
        }
        ItemKind::HfRepo => tokio::task::spawn_blocking(move || {
            check_inside(&t.paths[0], &t.root)?;
            stores::delete_hf_repo(&t.root, &t.paths[0]).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?,
        ItemKind::OllamaModel => tokio::task::spawn_blocking(move || {
            check_inside(&t.paths[0], &t.root)?;
            stores::delete_ollama_manifest(&t.root, &t.paths[0]).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?,
        _ => {
            let data_dir = largest::canonical(&s.data_dir);
            let home = largest::canonical(&home());
            tokio::task::spawn_blocking(move || {
                let mut freed = 0;
                for p in &t.paths {
                    check_inside(p, &t.root)?;
                    if t.kind == ItemKind::Largest && largest::protected(p, &home, &data_dir) {
                        return Err(format!("{} is protected", p.display()));
                    }
                    freed += remove_path(p).map_err(|e| format!("{}: {e}", p.display()))?;
                }
                Ok(freed)
            })
            .await
            .map_err(|e| e.to_string())?
        }
    }
}

/// Permanently deletes registered items.
pub async fn delete(State(s): State<Shared>, Json(req): Json<DeleteReq>) -> Json<DeleteResponse> {
    Json(delete_ids(&s, req.ids).await)
}

/// Permanently deletes registered items by id (stale or unknown ids fail).
pub async fn delete_ids(s: &Shared, ids: Vec<String>) -> DeleteResponse {
    let mut results = Vec::with_capacity(ids.len());
    for id in ids {
        let target = s.cleanup.items.lock().unwrap().get(&id).cloned();
        let res = match target {
            None => Err(STALE_ITEM.to_string()),
            Some(t) => delete_target(s, &t).await,
        };
        match res {
            Ok(freed) => {
                s.cleanup.items.lock().unwrap().remove(&id);
                tracing::info!(id, freed, "cleanup deleted item");
                results.push(DeleteOutcome { id, ok: true, freed_bytes: freed, error: None });
            }
            Err(e) => {
                tracing::warn!(id, "cleanup failed: {e}");
                results.push(DeleteOutcome { id, ok: false, freed_bytes: 0, error: Some(e) });
            }
        }
    }
    s.cleanup.largest.lock().unwrap().clear();
    DeleteResponse { freed_bytes: results.iter().map(|r| r.freed_bytes).sum(), results }
}

#[cfg(test)]
pub(crate) fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("localllm-cleanup-{name}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(p: &Path, bytes: usize) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![7u8; bytes]).unwrap();
    }

    #[test]
    fn finds_orphan_model_dirs_and_part_files() {
        let m = temp_dir("leftovers");
        let model = m.join("hf/org__a/Q4"); // referenced gguf dir
        touch(&model.join("a.gguf"), 10);
        touch(&model.join("stale.gguf.part"), 10); // stray part in a referenced dir
        let mlx = m.join("hf/org__mlx/default"); // referenced mlx dir with a subdir
        touch(&mlx.join("weights/model.safetensors"), 10);
        touch(&mlx.join("config.json"), 10);
        let active = m.join("hf/org__b/Q8"); // downloading
        touch(&active.join("b.gguf.part"), 10);
        let orphan = m.join("hf/org__c/Q2"); // deleted model leftovers
        touch(&orphan.join("c.gguf"), 10);
        touch(&orphan.join("sub/extra.bin.part"), 10);
        touch(&m.join("hf/loose.part"), 10); // depth 1: never a dir candidate, but a part file
        touch(&m.join(".DS_Store"), 10);

        let (orphans, parts) = leftover_model_files(&m, &[model.clone(), mlx.clone()], &[active.clone()]);
        assert_eq!(orphans, vec![orphan]);
        assert_eq!(parts, vec![m.join("hf/loose.part"), model.join("stale.gguf.part")]);
        let _ = std::fs::remove_dir_all(&m);
    }

    #[test]
    fn remove_path_deletes_symlink_not_target() {
        let d = temp_dir("rm");
        touch(&d.join("target/file"), 100);
        std::os::unix::fs::symlink(d.join("target"), d.join("link")).unwrap();
        remove_path(&d.join("link")).unwrap();
        assert!(d.join("target/file").exists());
        assert!(!d.join("link").exists());
        assert_eq!(remove_path(&d.join("missing")).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn check_inside_rejects_root_and_outside() {
        let root = Path::new("/a/b");
        assert!(check_inside(Path::new("/a/b/c"), root).is_ok());
        assert!(check_inside(Path::new("/a/b"), root).is_err());
        assert!(check_inside(Path::new("/a/bc"), root).is_err());
    }
}
