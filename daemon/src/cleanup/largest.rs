//! Largest folders of the home directory, one level at a time.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use super::{dir_size, home, item_id, read_dir_paths, ItemKind, Target};
use crate::error::{ApiError, ApiResult};
use crate::state::Shared;

const CACHE_TTL: Duration = Duration::from_secs(600);
const MAX_ENTRIES: usize = 50;
/// Direct children of the home folder that are never offered for deletion.
const PROTECTED_HOME_CHILDREN: [&str; 11] =
    ["Library", "Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Applications", "Public", ".ssh", ".gnupg"];

#[derive(Debug, Clone, Serialize)]
pub struct LargestEntry {
    id: String,
    name: String,
    path: String,
    bytes: u64,
    is_dir: bool,
    deletable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LargestResult {
    path: String,
    parent: Option<String>,
    entries: Vec<LargestEntry>,
    /// Children that could not be read (macOS privacy protection, permissions).
    skipped: u32,
}

pub(super) fn canonical(p: &Path) -> PathBuf {
    p.canonicalize().unwrap_or_else(|_| p.to_path_buf())
}

/// Paths the largest-folder view never deletes: the home folder, its standard folders, direct
/// children of `~/Library`, and LocalLLM's data dir with its ancestors and contents (cleaned up
/// through the LocalLLM groups instead). All paths must be canonical.
pub(super) fn protected(p: &Path, home: &Path, data_dir: &Path) -> bool {
    p == home
        || (p.parent() == Some(home)
            && p.file_name().is_some_and(|n| PROTECTED_HOME_CHILDREN.contains(&&*n.to_string_lossy())))
        || p.parent() == Some(home.join("Library").as_path())
        || data_dir.starts_with(p)
        || p.starts_with(data_dir)
}

fn scan_largest(path: &Path, home: &Path, data_dir: &Path) -> LargestResult {
    let mut skipped = 0;
    let mut entries = Vec::new();
    match std::fs::read_dir(path) {
        Err(_) => skipped += 1,
        Ok(_) => {
            for p in read_dir_paths(path) {
                let Ok(meta) = std::fs::symlink_metadata(&p) else {
                    skipped += 1;
                    continue;
                };
                let is_dir = meta.is_dir();
                if is_dir && std::fs::read_dir(&p).is_err() {
                    skipped += 1;
                    continue;
                }
                let shown = p.display().to_string();
                entries.push(LargestEntry {
                    id: item_id(ItemKind::Largest, &shown),
                    name: p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                    bytes: if is_dir { dir_size(&p) } else { meta.blocks() * 512 },
                    is_dir,
                    deletable: !protected(&p, home, data_dir),
                    path: shown,
                });
            }
        }
    }
    entries.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    entries.truncate(MAX_ENTRIES);
    LargestResult {
        path: path.display().to_string(),
        parent: (path != home).then(|| path.parent()).flatten().map(|p| p.display().to_string()),
        entries,
        skipped,
    }
}

#[derive(Deserialize)]
pub struct LargestQuery {
    path: Option<String>,
    refresh: Option<String>,
}

fn register(s: &Shared, r: &LargestResult, home: &Path) {
    s.cleanup.add(r.entries.iter().filter(|e| e.deletable).map(|e| {
        (e.id.clone(), Target { kind: ItemKind::Largest, paths: vec![PathBuf::from(&e.path)], root: home.to_path_buf() })
    }));
}

pub async fn largest(State(s): State<Shared>, Query(q): Query<LargestQuery>) -> ApiResult<Json<LargestResult>> {
    let home = canonical(&home());
    let path = match &q.path {
        Some(p) => PathBuf::from(p).canonicalize().map_err(|_| ApiError::not_found("folder"))?,
        None => home.clone(),
    };
    if !path.starts_with(&home) {
        return Err(ApiError::bad_request("outside_home", "Only folders inside your home folder can be scanned."));
    }
    let refresh = q.refresh.as_deref().is_some_and(|v| v == "1" || v == "true");
    if !refresh {
        let cached = s.cleanup.largest.lock().unwrap().get(&path).filter(|(at, _)| at.elapsed() < CACHE_TTL).map(|(_, r)| r.clone());
        if let Some(r) = cached {
            register(&s, &r, &home);
            return Ok(Json(r));
        }
    }
    let data_dir = canonical(&s.data_dir);
    let (p, h) = (path.clone(), home.clone());
    let result = tokio::task::spawn_blocking(move || scan_largest(&p, &h, &data_dir))
        .await
        .map_err(|e| ApiError::internal(format!("folder scan failed: {e}")))?;
    register(&s, &result, &home);
    s.cleanup.largest.lock().unwrap().insert(path, (Instant::now(), result.clone()));
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protects_home_standard_folders_and_data_dir() {
        let home = Path::new("/Users/me");
        let data = Path::new("/Users/me/Library/Application Support/LocalLLM");
        assert!(protected(home, home, data));
        assert!(protected(&home.join("Documents"), home, data));
        assert!(protected(&home.join(".ssh"), home, data));
        assert!(protected(&home.join("Library/Caches"), home, data));
        assert!(protected(data, home, data));
        assert!(protected(&data.join("models"), home, data));
        assert!(!protected(&home.join("Documents/x"), home, data));
        assert!(!protected(&home.join("Library/Caches/com.foo"), home, data));
        assert!(!protected(&home.join("projects"), home, data));
    }

    #[test]
    fn scans_children_by_size() {
        let home = super::super::temp_dir("largest");
        std::fs::create_dir_all(home.join("big")).unwrap();
        std::fs::write(home.join("big/f"), vec![0u8; 200_000]).unwrap();
        std::fs::write(home.join("small"), vec![0u8; 10]).unwrap();
        std::fs::create_dir_all(home.join("Documents")).unwrap();
        let r = scan_largest(&home, &home, Path::new("/nonexistent/data"));
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names[0], "big");
        assert!(r.entries.iter().find(|e| e.name == "Documents").is_some_and(|e| !e.deletable));
        assert!(r.entries[0].deletable && r.entries[0].is_dir);
        assert_eq!(r.parent, None);
        let sub = scan_largest(&home.join("big"), &home, Path::new("/nonexistent/data"));
        assert_eq!(sub.parent.as_deref(), Some(home.display().to_string().as_str()));
        let _ = std::fs::remove_dir_all(&home);
    }
}
