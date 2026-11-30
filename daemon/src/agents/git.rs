//! Git plumbing for agent sessions: the changes panel and Arena worktrees.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;

use super::harness::Detected;
use crate::error::{ApiError, ApiResult};

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FILES: usize = 500;
const MAX_DIFF: usize = 512 * 1024;
/// Untracked files are line-counted from their first MiB.
const UNTRACKED_READ: u64 = 1024 * 1024;

/// Runs `git -C <dir> <args>`; an exit code outside `ok_codes` is a `git_failed` conflict
/// carrying git's stderr.
pub async fn run(det: &Detected, dir: &Path, args: &[&str], ok_codes: &[i32]) -> ApiResult<String> {
    let Some(git) = &det.git else {
        return Err(ApiError::bad_request("git_missing", "git was not found; install the Xcode Command Line Tools"));
    };
    let mut cmd = tokio::process::Command::new(git);
    cmd.arg("-C")
        .arg(dir)
        .args(args)
        .env("PATH", &det.path_env)
        .env("GIT_TERMINAL_PROMPT", "0")
        // Polling must never take the index lock from under the agent's own git commands.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let out = tokio::time::timeout(TIMEOUT, cmd.output()).await.map_err(|_| ApiError::internal("git timed out"))??;
    let code = out.status.code().unwrap_or(-1);
    if !ok_codes.contains(&code) {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let message = if stderr.is_empty() { format!("git exited with {code}") } else { stderr };
        return Err(ApiError::conflict("git_failed", message));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The repository root containing `dir`, if any.
pub async fn toplevel(det: &Detected, dir: &Path) -> Option<PathBuf> {
    let out = run(det, dir, &["rev-parse", "--show-toplevel"], &[0]).await.ok()?;
    Some(PathBuf::from(out.trim_end_matches('\n'))).filter(|p| !p.as_os_str().is_empty())
}

/// The commit `HEAD` points at (`None` outside a repository or before the first commit).
pub async fn head(det: &Detected, dir: &Path) -> Option<String> {
    let out = run(det, dir, &["rev-parse", "--verify", "HEAD"], &[0]).await.ok()?;
    Some(out.trim().to_string()).filter(|s| !s.is_empty())
}

#[derive(Serialize)]
pub struct Changes {
    pub git: bool,
    pub root: Option<String>,
    pub base: Option<String>,
    pub files: Vec<ChangedFile>,
    pub added: u64,
    pub removed: u64,
    pub truncated: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ChangedFile {
    pub path: String,
    /// Git status letter (`M`, `A`, `D`, `T`), or `?` for untracked.
    pub status: String,
    /// Line counts; `None` for binary files.
    pub added: Option<u64>,
    pub removed: Option<u64>,
}

#[derive(Serialize)]
pub struct FileDiff {
    pub diff: String,
    pub truncated: bool,
}

/// `git_failed` (e.g. a repository without commits has no `HEAD` to diff against) reads as empty.
fn empty_on_git_failure(r: ApiResult<String>) -> ApiResult<String> {
    match r {
        Err(e) if e.code == "git_failed" => Ok(String::new()),
        r => r,
    }
}

/// Files changed in the working tree of `dir`'s repository since `base` (default `HEAD`),
/// untracked files included.
pub async fn changes(det: &Detected, dir: &Path, base: Option<&str>) -> ApiResult<Changes> {
    let Some(root) = toplevel(det, dir).await else {
        return Ok(Changes { git: false, root: None, base: None, files: Vec::new(), added: 0, removed: 0, truncated: false });
    };
    let b = base.unwrap_or("HEAD");
    let numstat = empty_on_git_failure(run(det, &root, &["diff", "--no-renames", "--numstat", "-z", b, "--"], &[0]).await)?;
    let names = empty_on_git_failure(run(det, &root, &["diff", "--no-renames", "--name-status", "-z", b, "--"], &[0]).await)?;
    let untracked = run(det, &root, &["ls-files", "--others", "--exclude-standard", "-z"], &[0]).await?;
    let short = run(det, &root, &["rev-parse", "--short=7", b], &[0]).await.ok().map(|s| s.trim().to_string());

    let mut map: BTreeMap<String, ChangedFile> = BTreeMap::new();
    for (path, status) in parse_name_status(&names) {
        map.insert(path.clone(), ChangedFile { path, status, added: None, removed: None });
    }
    for (path, added, removed) in parse_numstat(&numstat) {
        let f = map.entry(path.clone()).or_insert_with(|| ChangedFile { path, status: "M".into(), added: None, removed: None });
        f.added = added;
        f.removed = removed;
    }
    for path in untracked.split('\0').filter(|p| !p.is_empty()) {
        map.entry(path.to_string())
            .or_insert_with(|| ChangedFile { path: path.to_string(), status: "?".into(), added: None, removed: Some(0) });
    }
    let truncated = map.len() > MAX_FILES;
    let mut files: Vec<ChangedFile> = map.into_values().take(MAX_FILES).collect();
    let to_count: Vec<(usize, PathBuf)> =
        files.iter().enumerate().filter(|(_, f)| f.status == "?").map(|(i, f)| (i, root.join(&f.path))).collect();
    if !to_count.is_empty() {
        let counts = tokio::task::spawn_blocking(move || {
            to_count.into_iter().map(|(i, p)| (i, count_lines(&p))).collect::<Vec<_>>()
        })
        .await
        .map_err(|e| ApiError::internal(format!("line count failed: {e}")))?;
        for (i, n) in counts {
            files[i].added = n;
        }
    }
    let added = files.iter().filter_map(|f| f.added).sum();
    let removed = files.iter().filter_map(|f| f.removed).sum();
    Ok(Changes {
        git: true,
        root: Some(root.to_string_lossy().into_owned()),
        base: short.filter(|s| !s.is_empty()),
        files,
        added,
        removed,
        truncated,
    })
}

/// Lines in the first MiB of a text file; `None` for binary (NUL bytes) or unreadable files.
fn count_lines(path: &Path) -> Option<u64> {
    let mut buf = Vec::new();
    std::fs::File::open(path).ok()?.take(UNTRACKED_READ).read_to_end(&mut buf).ok()?;
    if buf.contains(&0) {
        return None;
    }
    let newlines = buf.iter().filter(|b| **b == b'\n').count() as u64;
    Some(newlines + u64::from(buf.last().is_some_and(|b| *b != b'\n')))
}

/// Unified diff of one repository-relative `path` against `base` (default `HEAD`); untracked
/// files diff against `/dev/null`.
pub async fn diff(det: &Detected, dir: &Path, base: Option<&str>, path: &str) -> ApiResult<FileDiff> {
    let p = Path::new(path);
    if path.is_empty() || p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(ApiError::bad_request("invalid_path", format!("{path} is not a path inside the repository")));
    }
    let root = toplevel(det, dir)
        .await
        .ok_or_else(|| ApiError::bad_request("not_git_repo", format!("{} is not inside a git repository", dir.display())))?;
    let b = base.unwrap_or("HEAD");
    let mut text = empty_on_git_failure(run(det, &root, &["diff", "--no-renames", b, "--", path], &[0]).await)?;
    if text.is_empty() && run(det, &root, &["ls-files", "--error-unmatch", "--", path], &[0]).await.is_err() {
        text = run(det, &root, &["diff", "--no-index", "--", "/dev/null", path], &[0, 1]).await?;
    }
    let truncated = text.len() > MAX_DIFF;
    if truncated {
        let cut = text.as_bytes()[..MAX_DIFF].iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        text.truncate(cut);
    }
    Ok(FileDiff { diff: text, truncated })
}

/// `git diff --numstat -z` records: `added\tremoved\tpath\0`; `-` counts (binary) are `None`.
pub fn parse_numstat(s: &str) -> Vec<(String, Option<u64>, Option<u64>)> {
    s.split('\0')
        .filter_map(|rec| {
            let mut parts = rec.splitn(3, '\t');
            let added = parts.next()?;
            let removed = parts.next()?;
            let path = parts.next().filter(|p| !p.is_empty())?;
            Some((path.to_string(), added.parse().ok(), removed.parse().ok()))
        })
        .collect()
}

/// `git diff --name-status -z --no-renames` records: `X\0path\0`.
pub fn parse_name_status(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut it = s.split('\0').filter(|t| !t.is_empty());
    while let (Some(status), Some(path)) = (it.next(), it.next()) {
        out.push((path.to_string(), status.chars().take(1).collect()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_numstat() {
        assert_eq!(
            parse_numstat("3\t1\tsrc/a.rs\0-\t-\timg.png\0"),
            vec![("src/a.rs".into(), Some(3), Some(1)), ("img.png".into(), None, None)]
        );
    }

    #[test]
    fn parses_name_status() {
        assert_eq!(
            parse_name_status("M\0src/a.rs\0A\0img.png\0"),
            vec![("src/a.rs".into(), "M".into()), ("img.png".into(), "A".into())]
        );
    }
}
