//! Workspace tools: let a chat's model list, read and search files under one folder (PDF and
//! Office documents as extracted text) and, unless the workspace is read-only, write and edit
//! files and run shell commands there.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::Metadata;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use regex::RegexBuilder;
use serde_json::{json, Value};
use similar::{ChangeTag, TextDiff};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::attachments::{document_text, ext_of, DOC_EXTS, MAX_BYTES};
use crate::tools::{failed, truncate, ToolOutcome, ToolTrace};

pub const TOOL_NAMES: [&str; 6] = ["list_files", "read_file", "search_files", "write_file", "edit_file", "run_command"];
const SKIP_DIRS: [&str; 2] = [".git", "node_modules"];
const MAX_LIST: usize = 500;
const MAX_MATCHES: usize = 100;
const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
/// Bytes kept per output stream of a command; the rest is read and discarded.
const MAX_CMD_OUTPUT: usize = 1024 * 1024;
const DEFAULT_CMD_SECS: u64 = 120;
const MAX_CMD_SECS: u64 = 600;
const DIFF_PREVIEW: usize = 4000;
const OVERVIEW_ENTRIES: usize = 60;
/// Leading bytes checked for NUL to tell binary files apart.
const BINARY_PROBE: usize = 8192;
/// Extracted documents kept per reply; the cache is emptied when full.
const DOC_CACHE_MAX: usize = 32;
/// Time `search_files` may spend extracting documents that are not cached yet.
const DOC_SEARCH_BUDGET: Duration = Duration::from_secs(30);

/// Tools that change files or run programs (they ask first under the default policy).
pub fn is_mutating(name: &str) -> bool {
    matches!(name, "write_file" | "edit_file" | "run_command")
}

/// Extracted text of a document, valid while its size and modification time are unchanged.
struct CachedDoc {
    len: u64,
    modified: Option<SystemTime>,
    text: Arc<str>,
}

type DocCache = Arc<Mutex<HashMap<PathBuf, CachedDoc>>>;

/// The folder one chat's model works in.
pub struct Workspace {
    /// Canonical path.
    pub root: PathBuf,
    /// Only list, read and search tools are offered (`params.workspace_access` = "read").
    pub read_only: bool,
    /// Sorted top-level entries, one per line, for the preamble.
    overview: String,
    /// Document text extracted during this reply (the workspace lives for one reply).
    docs: DocCache,
}

/// Whether `root` is too broad to hand to the model: `/` or the home folder itself.
pub fn too_broad(root: &Path) -> bool {
    let home = std::env::var_os("HOME").and_then(|h| std::fs::canonicalize(h).ok());
    root == Path::new("/") || home.as_deref() == Some(root)
}

/// Opens the chat's workspace from `params.workspace`; `Ok(None)` when none is set, `Err` with a
/// notice for the user when it cannot be used.
pub fn open(params: &Value) -> Result<Option<Workspace>, String> {
    let Some(p) = params.get("workspace").and_then(Value::as_str).map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(None);
    };
    let not_found = || format!("Workspace folder {p} was not found. Choose it again in Tools → Workspace.");
    let root = std::fs::canonicalize(p).map_err(|_| not_found())?;
    if !root.is_dir() {
        return Err(not_found());
    }
    if too_broad(&root) {
        return Err(format!("Choose a project folder as the workspace, not {p}."));
    }
    let overview = overview(&root);
    let read_only = params.get("workspace_access").and_then(Value::as_str) == Some("read");
    Ok(Some(Workspace { root, read_only, overview, docs: DocCache::default() }))
}

fn overview(root: &Path) -> String {
    let mut entries: Vec<String> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                return None;
            }
            Some(if e.file_type().is_ok_and(|t| t.is_dir()) { format!("{name}/") } else { name })
        })
        .collect();
    if entries.is_empty() {
        return "(empty folder)".into();
    }
    entries.sort();
    let more = entries.len() > OVERVIEW_ENTRIES;
    entries.truncate(OVERVIEW_ENTRIES);
    if more {
        entries.push("…".into());
    }
    entries.join("\n")
}

/// Result of a tool that ran (possibly with a failing command).
struct Done {
    ok: bool,
    summary: String,
    model_text: String,
    preview: String,
}

/// A required string argument that must not be blank.
fn required<'a>(name: &str, args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| format!("{name} needs a non-empty \"{key}\""))
}

/// A required string argument that may be empty (file content, replacement text).
fn present<'a>(name: &str, args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| format!("{name} needs \"{key}\""))
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(BINARY_PROBE)].contains(&0)
}

/// The cached text of the document at `path` if it is still current.
fn cached_doc(cache: &DocCache, path: &Path, meta: &Metadata) -> Option<Arc<str>> {
    let map = cache.lock().unwrap();
    let c = map.get(path)?;
    (c.len == meta.len() && c.modified == meta.modified().ok()).then(|| c.text.clone())
}

/// Extracted text of the PDF or Office document at `path` (`rel` names it in errors), from the
/// cache when unchanged. Blocking.
fn doc_text(cache: &DocCache, path: &Path, rel: &str, meta: &Metadata) -> Result<Arc<str>, String> {
    let len = meta.len();
    if len > MAX_BYTES as u64 {
        return Err(format!("{rel} is too large to read ({len} bytes)"));
    }
    if let Some(text) = cached_doc(cache, path, meta) {
        return Ok(text);
    }
    let bytes = std::fs::read(path).map_err(|e| format!("could not read {rel}: {e}"))?;
    let text: Arc<str> = document_text(&ext_of(rel), &bytes).map_err(|m| format!("{rel}: {m}"))?.into();
    let mut map = cache.lock().unwrap();
    if map.len() >= DOC_CACHE_MAX {
        map.clear();
    }
    map.insert(path.to_path_buf(), CachedDoc { len, modified: meta.modified().ok(), text: text.clone() });
    Ok(text)
}

fn is_document(rel: &str) -> bool {
    DOC_EXTS.contains(&ext_of(rel).as_str())
}

/// Gitignore-aware walk that skips hidden entries, `.git` and `node_modules`.
fn walker(dir: &Path) -> ignore::WalkBuilder {
    let mut b = ignore::WalkBuilder::new(dir);
    b.hidden(true)
        .git_ignore(true)
        .require_git(false)
        .filter_entry(|e| !SKIP_DIRS.contains(&e.file_name().to_str().unwrap_or("")));
    b
}

/// `+a −b` line counts and a unified diff preview of `old` → `new`.
fn diff(rel: &str, old: &str, new: &str) -> (usize, usize, String) {
    let d = TextDiff::from_lines(old, new);
    let (mut added, mut removed) = (0, 0);
    for c in d.iter_all_changes() {
        match c.tag() {
            ChangeTag::Insert => added += 1,
            ChangeTag::Delete => removed += 1,
            ChangeTag::Equal => {}
        }
    }
    let text = d.unified_diff().context_radius(2).header(&format!("a/{rel}"), &format!("b/{rel}")).to_string();
    (added, removed, truncate(&text, DIFF_PREVIEW))
}

/// Keeps the start and (longer) end of `text` when it exceeds `max` characters.
fn clip_middle(text: &str, max: usize) -> String {
    let n = text.chars().count();
    if n <= max {
        return text.to_string();
    }
    let head = max / 3;
    let tail = (max * 2 / 3).saturating_sub(40);
    let omitted = n - head - tail;
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(n - tail).collect();
    format!("{start}\n…[{omitted} chars omitted]…\n{end}")
}

/// SIGKILLs a command's process group when dropped (finished, timed out, or the chat was stopped),
/// so background children cannot outlive the call or hold its pipes open.
struct GroupKill(u32);

impl Drop for GroupKill {
    fn drop(&mut self) {
        // SAFETY: plain kill(2) on the process group the command leads.
        unsafe {
            libc::kill(-(self.0 as i32), libc::SIGKILL);
        }
    }
}

/// Reads `pipe` to the end, keeping the first `MAX_CMD_OUTPUT` bytes in `buf`.
async fn read_capped<R: AsyncRead + Unpin>(pipe: Option<R>, buf: Arc<Mutex<Vec<u8>>>) {
    let Some(mut pipe) = pipe else { return };
    let mut chunk = [0u8; 8192];
    loop {
        match pipe.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut b = buf.lock().unwrap();
                let room = MAX_CMD_OUTPUT.saturating_sub(b.len());
                b.extend_from_slice(&chunk[..n.min(room)]);
            }
        }
    }
}

/// Waits up to 2 s for a reader, then takes what it has read.
async fn collect(mut handle: tokio::task::JoinHandle<()>, buf: &Mutex<Vec<u8>>) -> String {
    if tokio::time::timeout(Duration::from_secs(2), &mut handle).await.is_err() {
        handle.abort();
    }
    let bytes = std::mem::take(&mut *buf.lock().unwrap());
    String::from_utf8_lossy(&bytes).trim_end().to_string()
}

pub(crate) fn function(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": { "type": "object", "properties": properties, "required": required }
        }
    })
}

/// OpenAI function definitions of all workspace tools.
fn all_defs() -> Vec<Value> {
    vec![
        function(
            "list_files",
            "List files and folders in the workspace (respects .gitignore).",
            json!({
                "path": { "type": "string", "description": "Directory, default ." },
                "depth": { "type": "integer", "description": "1-6, default 2" }
            }),
            &[],
        ),
        function(
            "read_file",
            "Read a text file, or the extracted text of a PDF, Word (.docx), PowerPoint (.pptx) or Excel (.xlsx) file. Large files come back in parts; continue with start_line.",
            json!({
                "path": { "type": "string", "description": "File path relative to the workspace" },
                "start_line": { "type": "integer", "description": "First line (1-based), default 1" },
                "end_line": { "type": "integer", "description": "Last line, default the end of the file" }
            }),
            &["path"],
        ),
        function(
            "search_files",
            "Search file contents, including the text of PDF, Word, PowerPoint and Excel files; returns path:line: text.",
            json!({
                "pattern": { "type": "string", "description": "Rust regex; case-insensitive unless it contains an uppercase letter" },
                "path": { "type": "string", "description": "Directory or file to search, default ." },
                "glob": { "type": "string", "description": "e.g. *.rs" }
            }),
            &["pattern"],
        ),
        function(
            "write_file",
            "Create or overwrite a file with the full content. Prefer edit_file for changes to existing files.",
            json!({
                "path": { "type": "string", "description": "File path relative to the workspace" },
                "content": { "type": "string", "description": "The complete file content" }
            }),
            &["path", "content"],
        ),
        function(
            "edit_file",
            "Replace exact text in a file. Read the file first; old_text must match exactly (including indentation) and be unique unless replace_all is true.",
            json!({
                "path": { "type": "string", "description": "File path relative to the workspace" },
                "old_text": { "type": "string", "description": "Exact text to replace" },
                "new_text": { "type": "string", "description": "Replacement text" },
                "replace_all": { "type": "boolean", "description": "Replace every occurrence, default false" }
            }),
            &["path", "old_text", "new_text"],
        ),
        function(
            "run_command",
            "Run a shell command (zsh) in the workspace folder and return its exit code and output. For builds, tests, git, scripts. Commands must finish on their own: no servers, watchers or interactive prompts.",
            json!({
                "command": { "type": "string", "description": "Shell command line" },
                "timeout_secs": { "type": "integer", "description": "1-600, default 120" }
            }),
            &["command"],
        ),
    ]
}

impl Workspace {
    /// Whether this workspace offers tool `name` (read-only workspaces offer no mutating tools).
    pub fn offers(&self, name: &str) -> bool {
        TOOL_NAMES.contains(&name) && !(self.read_only && is_mutating(name))
    }

    /// OpenAI function definitions of the tools this workspace offers.
    pub fn defs(&self) -> Vec<Value> {
        let mut all = all_defs();
        all.retain(|d| d.pointer("/function/name").and_then(Value::as_str).is_some_and(|n| self.offers(n)));
        all
    }

    /// Absolute path for `rel` (relative to the root, or absolute) if it stays inside the
    /// workspace, symlinks included. Returns the lexically normalized path, not the canonical one.
    fn resolve(&self, rel: &str) -> Result<PathBuf, String> {
        let rel = rel.trim();
        let outside = || format!("{rel} is outside the workspace");
        let joined = if rel.is_empty() || rel == "." {
            self.root.clone()
        } else if Path::new(rel).is_absolute() {
            PathBuf::from(rel)
        } else {
            self.root.join(rel)
        };
        let mut norm = PathBuf::new();
        for c in joined.components() {
            match c {
                Component::CurDir => {}
                Component::ParentDir => {
                    norm.pop();
                }
                other => norm.push(other.as_os_str()),
            }
        }
        if !norm.starts_with(&self.root) {
            return Err(outside());
        }
        // The deepest existing ancestor (the path itself included) must resolve inside the root;
        // a dangling symlink cannot be checked, so it is refused.
        let mut probe = Some(norm.as_path());
        while let Some(p) = probe {
            if p.symlink_metadata().is_ok() {
                match std::fs::canonicalize(p) {
                    Ok(real) if real.starts_with(&self.root) => break,
                    _ => return Err(outside()),
                }
            }
            probe = p.parent();
        }
        Ok(norm)
    }

    /// `p` relative to the root, `.` for the root itself.
    fn rel(&self, p: &Path) -> String {
        match p.strip_prefix(&self.root) {
            Ok(r) if !r.as_os_str().is_empty() => r.to_string_lossy().into_owned(),
            _ => ".".into(),
        }
    }

    /// System instructions for the workspace tools.
    pub fn preamble(&self) -> String {
        if self.read_only {
            return format!(
                "You can read the files in the folder {} (the workspace, read-only). Find files with list_files, \
                 locate passages with search_files and read them with read_file; PDF, Word (.docx), PowerPoint (.pptx) \
                 and Excel (.xlsx) files come back as extracted text. Answer from the files: read the relevant ones \
                 before answering, extract the facts the user asks for and cite each with its file path and line numbers \
                 (e.g. report.pdf:120-134). If the files do not contain the answer, say so. You cannot change files or \
                 run commands here.\nTop-level entries:\n{}",
                self.root.display(),
                self.overview
            );
        }
        format!(
            "You are working in the folder {} (the workspace). Explore it with list_files, search_files and read_file; \
             change files with edit_file (read the file first; old_text must match exactly) or write_file for new files; \
             run builds, tests and scripts with run_command (its working directory is the workspace). read_file and \
             search_files also read PDF, Word (.docx), PowerPoint (.pptx) and Excel (.xlsx) files as extracted text. \
             Paths are relative to the workspace. Make the changes yourself instead of printing code for the user to \
             paste, check your work by running the project's tests or build when there is one, and finish with a short \
             summary of what you changed.\nTop-level entries:\n{}",
            self.root.display(),
            self.overview
        )
    }

    /// Runs one workspace tool call; `cap` bounds the characters returned to the model.
    pub async fn execute(&self, id: &str, name: &str, args: &Value, cap: usize) -> ToolOutcome {
        if self.read_only && is_mutating(name) {
            return failed(id, name, args, format!("the workspace is read-only; {name} is not available"));
        }
        let result = match name {
            "list_files" => self.list_files(args, cap).await,
            "read_file" => self.read_file(args, cap).await,
            "search_files" => self.search_files(args, cap).await,
            "write_file" => self.write_file(args).await,
            "edit_file" => self.edit_file(args).await,
            "run_command" => self.run_command(args, cap).await,
            _ => Err(format!("unknown tool \"{name}\"")),
        };
        match result {
            Ok(d) => ToolOutcome {
                model_text: d.model_text,
                trace: ToolTrace {
                    id: id.into(),
                    name: name.into(),
                    arguments: args.clone(),
                    ok: d.ok,
                    summary: d.summary,
                    sources: vec![],
                    preview: d.preview,
                },
            },
            Err(message) => failed(id, name, args, message),
        }
    }

    async fn list_files(&self, args: &Value, cap: usize) -> Result<Done, String> {
        let dir = self.resolve(args.get("path").and_then(Value::as_str).unwrap_or("."))?;
        let rel = self.rel(&dir);
        if !dir.is_dir() {
            return Err(format!("{rel} is not a folder"));
        }
        let depth = args.get("depth").and_then(Value::as_u64).unwrap_or(2).clamp(1, 6) as usize;
        let root = self.root.clone();
        let mut lines = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for entry in walker(&dir).max_depth(Some(depth)).build().flatten() {
                if entry.depth() == 0 {
                    continue;
                }
                let p = entry.path().strip_prefix(&root).unwrap_or(entry.path()).to_string_lossy().into_owned();
                out.push(if entry.file_type().is_some_and(|t| t.is_dir()) { format!("{p}/") } else { p });
            }
            out
        })
        .await
        .map_err(|e| format!("listing {rel} failed: {e}"))?;
        lines.sort();
        let n = lines.len();
        let mut text = if n == 0 { "(empty folder)".to_string() } else { lines[..n.min(MAX_LIST)].join("\n") };
        if n > MAX_LIST {
            text.push_str(&format!("\n…[{} more entries]", n - MAX_LIST));
        }
        Ok(Done { ok: true, summary: format!("Listed {rel} ({n} entries)"), model_text: truncate(&text, cap), preview: truncate(&text, 600) })
    }

    async fn read_file(&self, args: &Value, cap: usize) -> Result<Done, String> {
        let path = self.resolve(required("read_file", args, "path")?)?;
        let rel = self.rel(&path);
        let meta = tokio::fs::metadata(&path).await.ok().filter(|m| m.is_file()).ok_or_else(|| format!("{rel} does not exist"))?;
        let is_doc = is_document(&rel);
        let doc: Arc<str>;
        let bytes: Vec<u8>;
        let text: Cow<str> = if is_doc {
            let (docs, p, r) = (self.docs.clone(), path.clone(), rel.clone());
            doc = tokio::task::spawn_blocking(move || doc_text(&docs, &p, &r, &meta))
                .await
                .map_err(|_| format!("could not read {rel}: the parser crashed on this file"))??;
            Cow::Borrowed(&doc)
        } else {
            if meta.len() > MAX_READ_BYTES {
                return Err(format!("{rel} is too large to read ({} bytes)", meta.len()));
            }
            bytes = tokio::fs::read(&path).await.map_err(|e| format!("could not read {rel}: {e}"))?;
            if is_binary(&bytes) {
                return Err(format!("{rel} is a binary file"));
            }
            String::from_utf8_lossy(&bytes)
        };
        let lines: Vec<&str> = text.lines().collect();
        let total = lines.len();
        if total == 0 {
            return Ok(Done {
                ok: true,
                summary: format!("Read {rel} (empty)"),
                model_text: format!("{rel} is empty."),
                preview: String::new(),
            });
        }
        let line_arg = |key: &str| args.get(key).and_then(Value::as_u64).map(|v| v as usize);
        let start = line_arg("start_line").unwrap_or(1).clamp(1, total);
        let end = line_arg("end_line").unwrap_or(total).clamp(start, total);
        let budget = cap.saturating_sub(200).max(200);
        // Whole lines while they fit; always at least one (clipped below if it alone is too long).
        let (mut used, mut last) = (0usize, start - 1);
        for (i, line) in lines.iter().enumerate().take(end).skip(start - 1) {
            let len = line.chars().count() + 1;
            if used + len > budget && last >= start {
                break;
            }
            used += len;
            last = i + 1;
        }
        let body = truncate(&lines[start - 1..last].join("\n"), budget);
        let note = if is_doc { "; extracted text" } else { "" };
        let mut out = format!("{rel} (lines {start}-{last} of {total}{note})\n{body}");
        if last < end {
            out.push_str(&format!("\n…[truncated; call read_file with start_line={} to continue]", last + 1));
        }
        Ok(Done {
            ok: true,
            summary: format!("Read {rel} (lines {start}-{last} of {total})"),
            preview: truncate(&body, 600),
            model_text: out,
        })
    }

    async fn search_files(&self, args: &Value, cap: usize) -> Result<Done, String> {
        let pattern = required("search_files", args, "pattern")?;
        // Smart case: an all-lowercase pattern matches any case ("budget" finds "Budget:").
        let re = RegexBuilder::new(pattern)
            .case_insensitive(!pattern.chars().any(char::is_uppercase))
            .build()
            .map_err(|e| format!("invalid regex: {e}"))?;
        let glob = match args.get("glob").and_then(Value::as_str).map(str::trim).filter(|g| !g.is_empty()) {
            Some(g) => Some(globset::Glob::new(g).map_err(|e| format!("invalid glob: {e}"))?.compile_matcher()),
            None => None,
        };
        let dir = self.resolve(args.get("path").and_then(Value::as_str).unwrap_or("."))?;
        if !dir.exists() {
            return Err(format!("{} does not exist", self.rel(&dir)));
        }
        let root = self.root.clone();
        let docs = self.docs.clone();
        let started = Instant::now();
        let (matches, more, unsearched) = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            let mut unsearched = 0usize;
            for entry in walker(&dir).build().flatten() {
                if !entry.file_type().is_some_and(|t| t.is_file()) {
                    continue;
                }
                let rel_path = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                if glob.as_ref().is_some_and(|g| !g.is_match(rel_path)) {
                    continue;
                }
                let Ok(meta) = entry.metadata() else { continue };
                let rel = rel_path.to_string_lossy();
                let doc: Arc<str>;
                let bytes: Vec<u8>;
                let text: Cow<str> = if is_document(&rel) {
                    if meta.len() > MAX_BYTES as u64 {
                        continue;
                    }
                    if started.elapsed() > DOC_SEARCH_BUDGET && cached_doc(&docs, entry.path(), &meta).is_none() {
                        unsearched += 1;
                        continue;
                    }
                    let Ok(t) = doc_text(&docs, entry.path(), &rel, &meta) else { continue };
                    doc = t;
                    Cow::Borrowed(&doc)
                } else {
                    if meta.len() > MAX_SEARCH_FILE_BYTES {
                        continue;
                    }
                    let Ok(b) = std::fs::read(entry.path()) else { continue };
                    if is_binary(&b) {
                        continue;
                    }
                    bytes = b;
                    String::from_utf8_lossy(&bytes)
                };
                for (i, line) in text.lines().enumerate() {
                    if !re.is_match(line) {
                        continue;
                    }
                    if out.len() == MAX_MATCHES {
                        return (out, true, unsearched);
                    }
                    let shown: String = line.chars().take(200).collect();
                    out.push(format!("{rel}:{}: {shown}", i + 1));
                }
            }
            (out, false, unsearched)
        })
        .await
        .map_err(|e| format!("search failed: {e}"))?;
        let n = matches.len();
        let mut text = if n == 0 { "No matches.".to_string() } else { matches.join("\n") };
        if more {
            text.push_str("\n…[more matches not shown; narrow the pattern or path]");
        }
        if unsearched > 0 {
            text.push_str(&format!(
                "\n…[{unsearched} documents not searched (text extraction time limit); narrow the path or glob]"
            ));
        }
        Ok(Done {
            ok: true,
            summary: format!("{n}{} matches for /{pattern}/", if more { "+" } else { "" }),
            model_text: truncate(&text, cap),
            preview: truncate(&text, 600),
        })
    }

    async fn write_file(&self, args: &Value) -> Result<Done, String> {
        let path = self.resolve(required("write_file", args, "path")?)?;
        let content = present("write_file", args, "content")?;
        let rel = self.rel(&path);
        let old = match tokio::fs::metadata(&path).await {
            Ok(m) if m.is_dir() => return Err(format!("{rel} is a folder")),
            Ok(_) => Some(tokio::fs::read(&path).await.map_err(|e| format!("could not read {rel}: {e}"))?),
            Err(_) => None,
        };
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| format!("could not create the folder for {rel}: {e}"))?;
        }
        tokio::fs::write(&path, content).await.map_err(|e| format!("could not write {rel}: {e}"))?;
        let old_text = old.as_deref().map(String::from_utf8_lossy);
        let (added, removed, preview) = diff(&rel, old_text.as_deref().unwrap_or(""), content);
        let summary = if old.is_none() {
            format!("Created {rel} ({} lines)", content.lines().count())
        } else {
            format!("Wrote {rel} (+{added} −{removed})")
        };
        Ok(Done { ok: true, model_text: format!("OK: {summary}"), summary, preview })
    }

    async fn edit_file(&self, args: &Value) -> Result<Done, String> {
        let path = self.resolve(required("edit_file", args, "path")?)?;
        let old_text = args
            .get("old_text")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| "edit_file needs a non-empty \"old_text\"".to_string())?;
        let new_text = present("edit_file", args, "new_text")?;
        let replace_all = args.get("replace_all").and_then(Value::as_bool).unwrap_or(false);
        let rel = self.rel(&path);
        if !tokio::fs::metadata(&path).await.is_ok_and(|m| m.is_file()) {
            return Err(format!("{rel} does not exist"));
        }
        let bytes = tokio::fs::read(&path).await.map_err(|e| format!("could not read {rel}: {e}"))?;
        let content = String::from_utf8(bytes).map_err(|_| format!("{rel} is not a UTF-8 text file"))?;
        let n = content.matches(old_text).count();
        if n == 0 {
            return Err(format!("old_text was not found in {rel}; read the file again and copy the exact text"));
        }
        if n > 1 && !replace_all {
            return Err(format!("old_text matches {n} places in {rel}; include more surrounding lines or set replace_all"));
        }
        let updated = if replace_all { content.replace(old_text, new_text) } else { content.replacen(old_text, new_text, 1) };
        tokio::fs::write(&path, &updated).await.map_err(|e| format!("could not write {rel}: {e}"))?;
        let (added, removed, preview) = diff(&rel, &content, &updated);
        Ok(Done {
            ok: true,
            summary: format!("Edited {rel} (+{added} −{removed})"),
            model_text: format!("OK: edited {rel} ({n} replacement(s), +{added} −{removed} lines)"),
            preview,
        })
    }

    async fn run_command(&self, args: &Value, cap: usize) -> Result<Done, String> {
        let command = required("run_command", args, "command")?.trim();
        let secs = args.get("timeout_secs").and_then(Value::as_u64).unwrap_or(DEFAULT_CMD_SECS).clamp(1, MAX_CMD_SECS);
        let started = Instant::now();
        let mut child = tokio::process::Command::new("/bin/zsh")
            .arg("-c")
            .arg(command)
            .current_dir(&self.root)
            .env("PATH", crate::mcp::search_path(std::env::var("PATH").ok().as_deref()))
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .env("PAGER", "cat")
            .env("GIT_PAGER", "cat")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0)
            .spawn()
            .map_err(|e| format!("could not start the command: {e}"))?;
        // Dropped on every exit path, including the chat stream being dropped by Stop.
        let group = child.id().map(GroupKill);
        let (out_buf, err_buf) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())));
        let out_task = tokio::spawn(read_capped(child.stdout.take(), out_buf.clone()));
        let err_task = tokio::spawn(read_capped(child.stderr.take(), err_buf.clone()));
        let status = tokio::time::timeout(Duration::from_secs(secs), child.wait()).await;
        drop(group);
        let elapsed = started.elapsed().as_secs_f64();
        let stdout = collect(out_task, &out_buf).await;
        let stderr = collect(err_task, &err_buf).await;

        let flat: String = command.split_whitespace().collect::<Vec<_>>().join(" ");
        let short = if flat.chars().count() > 80 { format!("{}…", flat.chars().take(80).collect::<String>()) } else { flat };
        let (header, code, summary) = match status {
            Ok(Ok(st)) => match st.code() {
                Some(c) => (format!("exit code: {c}"), Some(c), format!("exit {c} · {elapsed:.1}s · {short}")),
                None => ("killed by signal".to_string(), None, format!("killed by signal · {elapsed:.1}s · {short}")),
            },
            Ok(Err(e)) => return Err(format!("waiting for the command failed: {e}")),
            Err(_) => {
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                (format!("killed: timed out after {secs}s"), None, format!("timed out after {secs}s · {short}"))
            }
        };
        let mut text = format!("$ {command}\n{header}\n{stdout}");
        if !stderr.is_empty() {
            text.push_str(&format!("\n--- stderr ---\n{stderr}"));
        }
        Ok(Done { ok: code == Some(0), summary, model_text: clip_middle(&text, cap), preview: clip_middle(&text, 2000) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("localllm-ws-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn ws(root: &Path) -> Workspace {
        open(&json!({ "workspace": root.to_str().unwrap() })).unwrap().unwrap()
    }

    #[test]
    fn resolve_stays_inside() {
        let root = temp();
        let other = temp();
        let w = ws(&root);
        assert_eq!(w.resolve("a/../b.txt").unwrap(), root.join("b.txt"));
        assert_eq!(w.resolve(".").unwrap(), root);
        assert!(w.resolve("../x").is_err());
        assert!(w.resolve("/etc/hosts").is_err());
        std::os::unix::fs::symlink(&other, root.join("link")).unwrap();
        assert!(w.resolve("link").is_err());
        assert!(w.resolve("link/file.txt").is_err());
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&other).unwrap();
    }

    #[test]
    fn open_guards() {
        assert!(open(&json!({})).unwrap().is_none());
        assert!(open(&json!({ "workspace": "  " })).unwrap().is_none());
        assert!(open(&json!({ "workspace": "/" })).is_err());
        assert!(open(&json!({ "workspace": std::env::var("HOME").unwrap() })).is_err());
        let missing = std::env::temp_dir().join(format!("localllm-ws-missing-{}", uuid::Uuid::new_v4()));
        assert!(open(&json!({ "workspace": missing.to_str().unwrap() })).is_err());
    }

    #[tokio::test]
    async fn edit_file_semantics() {
        let root = temp();
        let w = ws(&root);
        std::fs::write(root.join("a.txt"), "a = 1\nb = 2\n").unwrap();
        let out = w.execute("1", "edit_file", &json!({ "path": "a.txt", "old_text": "a = 1", "new_text": "a = 10" }), 4000).await;
        assert!(out.trace.ok, "{}", out.model_text);
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "a = 10\nb = 2\n");

        let out = w.execute("2", "edit_file", &json!({ "path": "a.txt", "old_text": "zzz", "new_text": "y" }), 4000).await;
        assert!(!out.trace.ok);
        assert!(out.model_text.contains("was not found"));

        std::fs::write(root.join("x.txt"), "x\nx\n").unwrap();
        let out = w.execute("3", "edit_file", &json!({ "path": "x.txt", "old_text": "x", "new_text": "y" }), 4000).await;
        assert!(!out.trace.ok);
        assert_eq!(std::fs::read_to_string(root.join("x.txt")).unwrap(), "x\nx\n");
        let out =
            w.execute("4", "edit_file", &json!({ "path": "x.txt", "old_text": "x", "new_text": "y", "replace_all": true }), 4000).await;
        assert!(out.trace.ok, "{}", out.model_text);
        assert_eq!(std::fs::read_to_string(root.join("x.txt")).unwrap(), "y\ny\n");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn write_file_creates_dirs() {
        let root = temp();
        let w = ws(&root);
        let out = w.execute("1", "write_file", &json!({ "path": "nested/dir/new.txt", "content": "hello\nworld\n" }), 4000).await;
        assert!(out.trace.ok, "{}", out.model_text);
        assert!(out.trace.summary.starts_with("Created"), "{}", out.trace.summary);
        assert!(out.trace.preview.contains('+'));
        assert_eq!(std::fs::read_to_string(root.join("nested/dir/new.txt")).unwrap(), "hello\nworld\n");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn run_command_exit_and_timeout() {
        let root = temp();
        let w = ws(&root);
        let out = w.execute("1", "run_command", &json!({ "command": "echo hi; echo err >&2; exit 3" }), 4000).await;
        assert!(!out.trace.ok);
        assert!(out.model_text.contains("exit code: 3"), "{}", out.model_text);
        assert!(out.model_text.contains("hi"));
        assert!(out.model_text.contains("--- stderr ---"));

        let started = Instant::now();
        let out = w.execute("2", "run_command", &json!({ "command": "sleep 30", "timeout_secs": 1 }), 4000).await;
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!out.trace.ok);
        assert!(out.trace.summary.contains("timed out after 1s"), "{}", out.trace.summary);
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn tool_names(w: &Workspace) -> Vec<String> {
        w.defs().iter().filter_map(|d| d.pointer("/function/name").and_then(Value::as_str).map(String::from)).collect()
    }

    #[tokio::test]
    async fn reads_and_searches_docx() {
        let root = temp();
        let w = ws(&root);
        let body = "<w:p><w:r><w:t>Codeword ZEPHYR-42</w:t></w:r></w:p><w:p><w:r><w:t>Budget</w:t></w:r></w:p>";
        std::fs::write(root.join("doc.docx"), crate::office::test_docx(body)).unwrap();
        let out = w.execute("1", "read_file", &json!({ "path": "doc.docx" }), 4000).await;
        assert!(out.trace.ok, "{}", out.model_text);
        assert!(out.model_text.contains("ZEPHYR-42"), "{}", out.model_text);
        assert!(out.model_text.contains("extracted text"), "{}", out.model_text);

        let out = w.execute("2", "search_files", &json!({ "pattern": "ZEPHYR" }), 4000).await;
        assert!(out.trace.ok, "{}", out.model_text);
        assert!(out.model_text.starts_with("doc.docx:1: Codeword ZEPHYR-42"), "{}", out.model_text);

        // Smart case: lowercase matches any case, an uppercase letter makes it exact.
        let out = w.execute("3", "search_files", &json!({ "pattern": "codeword" }), 4000).await;
        assert!(out.model_text.starts_with("doc.docx:1:"), "{}", out.model_text);
        let out = w.execute("4", "search_files", &json!({ "pattern": "CODEWORD" }), 4000).await;
        assert_eq!(out.model_text, "No matches.");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn read_only_offers_no_mutating_tools() {
        let root = temp();
        let w = open(&json!({ "workspace": root.to_str().unwrap(), "workspace_access": "read" })).unwrap().unwrap();
        assert_eq!(tool_names(&w), ["list_files", "read_file", "search_files"]);
        assert!(!w.offers("write_file"));
        let out = w.execute("1", "write_file", &json!({ "path": "out.txt", "content": "hello" }), 4000).await;
        assert!(!out.trace.ok);
        assert!(out.model_text.contains("read-only"), "{}", out.model_text);
        assert!(!root.join("out.txt").exists());
        assert_eq!(tool_names(&ws(&root)), TOOL_NAMES);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
