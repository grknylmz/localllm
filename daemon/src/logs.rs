//! Persistent model-server logs and the log viewer endpoints (daemon + per-model logs).

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::extract::{Path as UrlPath, Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::models::all_models;
use crate::state::{now, AppState, Shared};

/// A model log is moved to `<file>.1` once it grows past this.
const ROTATE_BYTES: u64 = 5 * 1024 * 1024;
const DEFAULT_TAIL: usize = 500;
const MAX_TAIL: usize = 5000;
const CHUNK: usize = 64 * 1024;

pub fn logs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("logs")
}

pub(crate) fn models_log_dir(data_dir: &Path) -> PathBuf {
    logs_dir(data_dir).join("models")
}

pub fn daemon_log_path(data_dir: &Path) -> PathBuf {
    logs_dir(data_dir).join("daemon.log")
}

/// File-name-safe form of a display name: ASCII alphanumerics, `-`, `_` and `.` kept, runs of
/// anything else collapsed to `_`, capped at 64 characters.
pub fn sanitize(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
            out.push(c);
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let out: String = out.trim_matches(|c| matches!(c, '_' | '.' | '-')).chars().take(64).collect();
    if out.is_empty() {
        "model".into()
    } else {
        out
    }
}

/// Stable per-model suffix so a log file can be found again after the model is renamed.
pub(crate) fn id_suffix(model_id: &str) -> String {
    let short: String = model_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    format!("-{short}.log")
}

/// The current log file of a model (newest when several match), if any.
fn find_model_log(data_dir: &Path, model_id: &str) -> Option<PathBuf> {
    let suffix = id_suffix(model_id);
    std::fs::read_dir(models_log_dir(data_dir))
        .ok()?
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(&suffix))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .max_by_key(|(m, _)| *m)
        .map(|(_, p)| p)
}

fn rotated(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".1");
    PathBuf::from(s)
}

/// Moves `path` to `<path>.1` (replacing it) when it is larger than `max`. Returns whether it did.
fn rotate_if_needed(path: &Path, max: u64) -> std::io::Result<bool> {
    match std::fs::metadata(path) {
        Ok(m) if m.len() > max => {
            std::fs::rename(path, rotated(path))?;
            Ok(true)
        }
        Ok(_) => Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

struct Sink {
    file: File,
    size: u64,
}

/// Append-only log file of one model-server process, rotated past [`ROTATE_BYTES`].
pub struct ModelLog {
    path: PathBuf,
    max: u64,
    sink: Mutex<Option<Sink>>,
}

impl ModelLog {
    /// Opens (or creates) the log for a model, renaming an older file of the same model to the
    /// current display name.
    pub fn open(data_dir: &Path, model_id: &str, display_name: &str) -> Self {
        let dir = models_log_dir(data_dir);
        let path = dir.join(format!("{}{}", sanitize(display_name), id_suffix(model_id)));
        if let Err(e) = std::fs::create_dir_all(&dir) {
            tracing::warn!("cannot create {}: {e}", dir.display());
        }
        if let Some(old) = find_model_log(data_dir, model_id).filter(|p| *p != path) {
            let _ = std::fs::rename(&old, &path);
        }
        Self::at(path, ROTATE_BYTES)
    }

    fn at(path: PathBuf, max: u64) -> Self {
        let log = Self { path, max, sink: Mutex::new(None) };
        if let Err(e) = rotate_if_needed(&log.path, max) {
            tracing::warn!("cannot rotate {}: {e}", log.path.display());
        }
        *log.sink.lock().unwrap() = log.open_sink();
        log
    }

    fn open_sink(&self) -> Option<Sink> {
        match OpenOptions::new().create(true).append(true).open(&self.path) {
            Ok(file) => {
                let size = file.metadata().map(|m| m.len()).unwrap_or(0);
                Some(Sink { file, size })
            }
            Err(e) => {
                tracing::warn!("cannot open {}: {e}", self.path.display());
                None
            }
        }
    }

    pub fn line(&self, line: &str) {
        let mut guard = self.sink.lock().unwrap();
        let Some(sink) = guard.as_mut() else { return };
        let mut buf = Vec::with_capacity(line.len() + 1);
        buf.extend_from_slice(line.as_bytes());
        buf.push(b'\n');
        if sink.file.write_all(&buf).is_err() {
            return;
        }
        sink.size += buf.len() as u64;
        if sink.size > self.max {
            *guard = None;
            if let Err(e) = rotate_if_needed(&self.path, self.max) {
                tracing::warn!("cannot rotate {}: {e}", self.path.display());
            }
            *guard = self.open_sink();
        }
    }

    /// A daemon-written line, set apart from server output.
    pub fn marker(&self, text: &str) {
        self.line(&format!("==== {} {text} ====", now()));
    }
}

/// Last `n` (≥ 1) lines of a file, scanning backwards in `chunk`-sized blocks so only the tail is
/// read. Returns the lines, the file size, and whether older lines were left out.
fn read_tail(path: &Path, n: usize, chunk: usize) -> std::io::Result<(Vec<String>, u64, bool)> {
    let mut f = File::open(path)?;
    let size = f.metadata()?.len();
    if size == 0 {
        return Ok((Vec::new(), 0, false));
    }
    // A trailing newline terminates the last line rather than starting an empty one.
    let mut last = [0u8; 1];
    f.seek(SeekFrom::End(-1))?;
    f.read_exact(&mut last)?;
    let end = if last[0] == b'\n' { size - 1 } else { size };

    let mut pos = end;
    let mut found = 0usize;
    let mut start: Option<u64> = None;
    let mut block = vec![0u8; chunk];
    'scan: while pos > 0 {
        let len = (chunk as u64).min(pos) as usize;
        pos -= len as u64;
        f.seek(SeekFrom::Start(pos))?;
        f.read_exact(&mut block[..len])?;
        for i in (0..len).rev() {
            if block[i] == b'\n' {
                found += 1;
                if found == n {
                    start = Some(pos + i as u64 + 1);
                    break 'scan;
                }
            }
        }
    }

    let from = start.unwrap_or(0);
    let mut data = vec![0u8; (end - from) as usize];
    f.seek(SeekFrom::Start(from))?;
    f.read_exact(&mut data)?;
    let lines = String::from_utf8_lossy(&data).split('\n').map(|l| l.trim_end_matches('\r').to_string()).collect();
    Ok((lines, size, start.is_some()))
}

enum Source {
    Daemon,
    Model(String),
}

fn parse_source(source: &str) -> ApiResult<Source> {
    match source {
        "daemon" => Ok(Source::Daemon),
        s => s
            .strip_prefix("model:")
            .filter(|id| !id.is_empty())
            .map(|id| Source::Model(id.to_string()))
            .ok_or_else(|| ApiError::bad_request("invalid_source", "log source must be 'daemon' or 'model:<id>'")),
    }
}

fn source_path(s: &AppState, source: &str) -> ApiResult<PathBuf> {
    match parse_source(source)? {
        Source::Daemon => Ok(daemon_log_path(&s.data_dir)),
        Source::Model(id) => find_model_log(&s.data_dir, &id).ok_or_else(|| ApiError::not_found("log")),
    }
}

#[derive(Serialize)]
pub struct LogSource {
    id: String,
    name: String,
    size: u64,
    modified: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    running: Option<bool>,
}

fn file_info(path: &Path) -> Option<(u64, Option<String>)> {
    let m = std::fs::metadata(path).ok()?;
    let modified = m.modified().ok().map(|t| {
        chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    });
    Some((m.len(), modified))
}

pub async fn list(State(s): State<Shared>) -> ApiResult<Json<Vec<LogSource>>> {
    let mut out = Vec::new();
    let (size, modified) = file_info(&daemon_log_path(&s.data_dir)).unwrap_or((0, None));
    out.push(LogSource { id: "daemon".into(), name: "Daemon".into(), size, modified, running: None });
    let mut models = Vec::new();
    for m in all_models(&s).await? {
        let Some(path) = find_model_log(&s.data_dir, &m.id) else { continue };
        let Some((size, modified)) = file_info(&path) else { continue };
        let running = matches!(s.runtime.state_of(&m.id).await, Some(("loading" | "ready", _)));
        models.push(LogSource { id: format!("model:{}", m.id), name: m.display_name, size, modified, running: Some(running) });
    }
    models.sort_by(|a, b| b.modified.cmp(&a.modified));
    out.extend(models);
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct TailQuery {
    tail: Option<usize>,
}

#[derive(Serialize)]
pub struct LogTail {
    lines: Vec<String>,
    size: u64,
    truncated: bool,
}

pub async fn tail(
    State(s): State<Shared>,
    UrlPath(source): UrlPath<String>,
    Query(q): Query<TailQuery>,
) -> ApiResult<Json<LogTail>> {
    let path = source_path(&s, &source)?;
    let n = q.tail.unwrap_or(DEFAULT_TAIL).clamp(1, MAX_TAIL);
    let res = tokio::task::spawn_blocking(move || read_tail(&path, n, CHUNK))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    match res {
        Ok((lines, size, truncated)) => Ok(Json(LogTail { lines, size, truncated })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Json(LogTail { lines: Vec::new(), size: 0, truncated: false })),
        Err(e) => Err(e.into()),
    }
}

pub async fn path(State(s): State<Shared>, UrlPath(source): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    let path = source_path(&s, &source)?;
    Ok(Json(serde_json::json!({ "path": path.to_string_lossy() })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("localllm-logs-{}-{name}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitizes_names() {
        assert_eq!(sanitize("Qwen3-0.6B-GGUF Q4_K_M"), "Qwen3-0.6B-GGUF_Q4_K_M");
        assert_eq!(sanitize("llama3.2:1b Q8_0"), "llama3.2_1b_Q8_0");
        assert_eq!(sanitize("../../etc/passwd"), "etc_passwd");
        assert_eq!(sanitize("  //  "), "model");
        assert_eq!(sanitize("模型 name"), "name");
        assert_eq!(sanitize(&"a".repeat(100)).len(), 64);
    }

    #[test]
    fn tails_across_chunks() {
        let dir = tmp("tail");
        let path = dir.join("x.log");
        let lines: Vec<String> = (0..100).map(|i| format!("line {i}")).collect();
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        for chunk in [3, 7, 64, 4096] {
            let (got, size, truncated) = read_tail(&path, 10, chunk).unwrap();
            assert_eq!(got, lines[90..].to_vec(), "chunk {chunk}");
            assert!(truncated);
            assert_eq!(size, std::fs::metadata(&path).unwrap().len());
            let (all, _, truncated) = read_tail(&path, 500, chunk).unwrap();
            assert_eq!(all, lines);
            assert!(!truncated);
            let (exact, _, truncated) = read_tail(&path, 100, chunk).unwrap();
            assert_eq!(exact, lines);
            assert!(!truncated);
        }
        // No trailing newline: the partial last line counts.
        std::fs::write(&path, "a\nb\nc").unwrap();
        assert_eq!(read_tail(&path, 2, 2).unwrap().0, vec!["b", "c"]);
        std::fs::write(&path, "").unwrap();
        assert_eq!(read_tail(&path, 5, 4).unwrap(), (Vec::<String>::new(), 0, false));
        std::fs::write(&path, "\n\n").unwrap();
        assert_eq!(read_tail(&path, 5, 1).unwrap().0, vec!["", ""]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rotates_when_over_limit() {
        let dir = tmp("rotate");
        let path = dir.join("m.log");
        let log = ModelLog::at(path.clone(), 100);
        for i in 0..12 {
            log.line(&format!("{i:09}"));
        }
        // 12 ten-byte lines: rotated once after the 11th, the 12th starts a new file.
        assert_eq!(std::fs::read_to_string(rotated(&path)).unwrap().lines().count(), 11);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "000000011\n");
        // Reopening an oversized file rotates it first.
        std::fs::write(&path, "x".repeat(200)).unwrap();
        let log = ModelLog::at(path.clone(), 100);
        log.line("fresh");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "fresh\n");
        assert_eq!(std::fs::read_to_string(rotated(&path)).unwrap().len(), 200);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn finds_log_after_rename() {
        let dir = tmp("find");
        let id = "09bc17d6-e80e-42dd-ab09-80be23907403";
        let a = ModelLog::open(&dir, id, "Old name");
        a.line("one");
        drop(a);
        let b = ModelLog::open(&dir, id, "New name");
        b.line("two");
        let found = find_model_log(&dir, id).unwrap();
        assert_eq!(found.file_name().unwrap(), "New_name-09bc17d6.log");
        assert_eq!(std::fs::read_to_string(found).unwrap(), "one\ntwo\n");
        assert!(find_model_log(&dir, "ffffffff-0000").is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
