//! Knowledge collections (RAG): documents are extracted, chunked, embedded with an embedding
//! model's llama-server and searched with hybrid cosine + BM25 retrieval fused by reciprocal rank.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};

use axum::extract::{Multipart, Path as UrlPath, Query, State};
use axum::http::StatusCode;
use axum::Json;
use futures::TryStreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;

use crate::attachments::{self, ext_of, sanitize_name, DOC_EXTS, MAX_BYTES, TEXT_EXTS};
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::models::{get_model, ModelRow};
use crate::runtime::Lease;
use crate::settings::{get_setting, set_setting};
use crate::state::{new_id, now, AppState, Shared};
use crate::tools::{Source, ToolTrace};

const CHUNK_CHARS: usize = 1000;
const OVERLAP_CHARS: usize = 150;
const EMBED_BATCH: usize = 16;
/// Candidates taken from each ranking before fusion.
const CANDIDATES: usize = 50;
const RRF_K: f64 = 60.0;
const MAX_PATH_FILES: usize = 10_000;
const BACKFILL_KEY: &str = "knowledge.embedding_backfill";
/// Interval of the periodic sync of linked folders.
const FOLDER_SYNC_SECS: u64 = 120;

/// Collections with a running indexing worker (the flag asks the worker for another pass) and
/// collections whose folder sync is running.
#[derive(Default)]
pub struct Indexer {
    running: std::sync::Mutex<HashMap<String, bool>>,
    syncing: std::sync::Mutex<HashSet<String>>,
}

// ---------- rows ----------

#[derive(Serialize, sqlx::FromRow)]
pub struct Collection {
    id: String,
    name: String,
    embed_model_id: Option<String>,
    dims: Option<i64>,
    created_at: String,
    documents: i64,
    chunks: i64,
    /// Documents queued or being indexed.
    pending: i64,
    /// Linked folder kept in sync; `None` = not linked.
    folder: Option<String>,
    synced_at: Option<String>,
    sync_error: Option<String>,
}

#[derive(Serialize, sqlx::FromRow, Clone)]
pub struct Document {
    id: String,
    collection_id: String,
    name: String,
    source_path: Option<String>,
    chars: i64,
    chunks: i64,
    status: String,
    error: Option<String>,
    created_at: String,
}

const COLLECTION_SELECT: &str = "SELECT c.id, c.name, c.embed_model_id, c.dims, c.created_at,
    (SELECT COUNT(*) FROM documents d WHERE d.collection_id = c.id) AS documents,
    (SELECT COALESCE(SUM(d.chunks), 0) FROM documents d WHERE d.collection_id = c.id AND d.status = 'ready') AS chunks,
    (SELECT COUNT(*) FROM documents d WHERE d.collection_id = c.id AND d.status IN ('queued', 'indexing')) AS pending,
    c.folder, c.synced_at, c.sync_error
    FROM collections c";
const DOC_SELECT: &str = "SELECT id, collection_id, name, source_path, chars, chunks, status, error, created_at FROM documents";

async fn get_collection(s: &AppState, id: &str) -> ApiResult<Collection> {
    sqlx::query_as::<_, Collection>(&format!("{COLLECTION_SELECT} WHERE c.id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("collection"))
}

async fn get_document(s: &AppState, id: &str) -> ApiResult<Document> {
    sqlx::query_as::<_, Document>(&format!("{DOC_SELECT} WHERE id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("document"))
}

fn doc_dir(s: &AppState, id: &str) -> PathBuf {
    s.data_dir.join("knowledge").join(id)
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// Rejects embedding-only models where a chat model is required.
pub fn ensure_chat_model(m: &ModelRow) -> ApiResult<()> {
    if m.is_embedding {
        return Err(ApiError::bad_request(
            "embedding_model",
            format!("{} is an embedding model and cannot chat; pick a chat model", m.display_name),
        ));
    }
    Ok(())
}

/// An installed embedding model, or a 400 explaining why the id is unusable.
async fn embedding_model(s: &AppState, id: &str) -> ApiResult<ModelRow> {
    let m = get_model(s, id).await.map_err(|_| ApiError::bad_request("not_embedding_model", "the embedding model is not installed"))?;
    if !m.is_embedding {
        return Err(ApiError::bad_request("not_embedding_model", format!("{} is not an embedding model", m.display_name)));
    }
    Ok(m)
}

// ---------- startup ----------

/// Flags embedding models registered before detection existed (once), requeues documents whose
/// indexing was interrupted, and restarts the workers.
pub async fn start(s: &Shared) -> ApiResult<()> {
    if get_setting(s, BACKFILL_KEY).await?.is_none() {
        let rows: Vec<(String, String, String, String)> =
            sqlx::query_as("SELECT id, primary_path, repo, display_name FROM models WHERE format = 'gguf' AND is_embedding = 0")
                .fetch_all(&s.db)
                .await?;
        for (id, path, repo, name) in rows {
            let p = PathBuf::from(&path);
            let info = tokio::task::spawn_blocking(move || crate::gguf::read_file(&p)).await;
            if let Ok(Ok(info)) = info {
                if crate::gguf::is_embedding_model(&info, &[&repo, &name]) {
                    sqlx::query("UPDATE models SET is_embedding = 1 WHERE id = ?").bind(&id).execute(&s.db).await?;
                    tracing::info!(model = %name, "flagged embedding model");
                }
            }
        }
        set_setting(s, BACKFILL_KEY, "1").await?;
    }
    sqlx::query("UPDATE documents SET status = 'queued' WHERE status = 'indexing'").execute(&s.db).await?;
    let pending: Vec<(String,)> =
        sqlx::query_as("SELECT DISTINCT collection_id FROM documents WHERE status = 'queued'").fetch_all(&s.db).await?;
    for (cid,) in pending {
        kick(s, &cid);
    }
    let s = s.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(FOLDER_SYNC_SECS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let ids: Vec<String> = match sqlx::query_scalar("SELECT id FROM collections WHERE folder IS NOT NULL").fetch_all(&s.db).await {
                Ok(ids) => ids,
                Err(e) => {
                    tracing::warn!("folder sync: {e}");
                    continue;
                }
            };
            for id in ids {
                if let Err(SyncError::Failed(e)) = sync_folder(&s, &id).await {
                    tracing::warn!(collection = %id, "folder sync failed: {e}");
                }
            }
        }
    });
    Ok(())
}

// ---------- linked folders ----------

#[derive(Serialize, Default)]
pub struct SyncStats {
    added: usize,
    updated: usize,
    removed: usize,
    unchanged: usize,
    /// Files skipped as unsupported, binary, empty or too large.
    skipped: usize,
}

pub enum SyncError {
    /// A sync of this collection is already running.
    Running,
    Failed(String),
}

/// Removes a collection from `Indexer::syncing` when its sync ends.
struct SyncGuard<'a>(&'a AppState, String);

impl Drop for SyncGuard<'_> {
    fn drop(&mut self) {
        self.0.knowledge.syncing.lock().unwrap().remove(&self.1);
    }
}

/// The canonical path of a folder a collection can link to: an existing folder other than `/`
/// and the home folder.
fn linkable_folder(p: &str) -> ApiResult<String> {
    let invalid = || ApiError::bad_request("invalid_folder", "choose an existing folder that is not / or your home folder");
    let root = std::fs::canonicalize(p.trim()).map_err(|_| invalid())?;
    if !root.is_dir() || crate::workspace::too_broad(&root) {
        return Err(invalid());
    }
    root.to_str().map(String::from).ok_or_else(invalid)
}

/// Deletes documents and their chunks.
async fn delete_documents(s: &AppState, ids: &[String]) -> Result<(), sqlx::Error> {
    let mut tx = s.db.begin().await?;
    for id in ids {
        sqlx::query("DELETE FROM chunks WHERE document_id = ?").bind(id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM documents WHERE id = ?").bind(id).execute(&mut *tx).await?;
    }
    tx.commit().await
}

/// Path-sourced documents of a collection: path → (id, size, mtime).
async fn path_documents(s: &AppState, id: &str) -> Result<HashMap<String, (String, Option<i64>, Option<i64>)>, sqlx::Error> {
    let rows: Vec<(String, String, Option<i64>, Option<i64>)> = sqlx::query_as(
        "SELECT id, source_path, source_size, source_mtime FROM documents WHERE collection_id = ? AND source_path IS NOT NULL",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    Ok(rows.into_iter().map(|(doc, path, size, mtime)| (path, (doc, size, mtime))).collect())
}

/// Whether `path` lies inside `folder`.
fn under(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder.trim_end_matches('/')).is_some_and(|rest| rest.starts_with('/'))
}

/// Mirrors the collection's linked folder: new files are added, changed ones requeued and
/// documents of deleted files removed. Records the outcome in `synced_at` / `sync_error`.
pub async fn sync_folder(s: &Shared, id: &str) -> Result<SyncStats, SyncError> {
    if !s.knowledge.syncing.lock().unwrap().insert(id.to_string()) {
        return Err(SyncError::Running);
    }
    let _guard = SyncGuard(s, id.to_string());
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as("SELECT folder, sync_error FROM collections WHERE id = ?")
        .bind(id)
        .fetch_optional(&s.db)
        .await
        .map_err(|e| SyncError::Failed(e.to_string()))?;
    let Some((folder, previous_error)) = row else { return Err(SyncError::Failed("collection not found".into())) };
    let Some(folder) = folder else { return Err(SyncError::Failed("this collection is not linked to a folder".into())) };

    let result = sync_files(s, id, &folder).await;
    let error = result.as_ref().err().cloned();
    let recorded = match &error {
        None => sqlx::query("UPDATE collections SET synced_at = ?, sync_error = NULL WHERE id = ?").bind(now()).bind(id),
        Some(e) => sqlx::query("UPDATE collections SET sync_error = ? WHERE id = ?").bind(e).bind(id),
    }
    .execute(&s.db)
    .await;
    if let Err(e) = recorded {
        tracing::warn!(collection = %id, "recording folder sync: {e}");
    }
    let changed = result.as_ref().is_ok_and(|st| st.added + st.updated + st.removed > 0);
    if changed || error != previous_error {
        s.emit(Event::KnowledgeCollection { collection_id: id.to_string() });
    }
    result.map_err(SyncError::Failed)
}

async fn sync_files(s: &Shared, id: &str, folder: &str) -> Result<SyncStats, String> {
    // A missing folder (unmounted drive, renamed folder) must not empty the collection.
    if !std::fs::canonicalize(folder).is_ok_and(|p| p.is_dir()) {
        return Err(format!("folder not found: {folder}"));
    }
    let paths = vec![folder.to_string()];
    let (files, skipped) = tokio::task::spawn_blocking(move || collect_files(&paths))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.message)?;
    let db = |e: sqlx::Error| e.to_string();
    let mut known = path_documents(s, id).await.map_err(db)?;
    let mut stats = SyncStats { skipped, ..Default::default() };
    for f in files {
        let path = f.path.to_string_lossy().into_owned();
        match known.remove(&path) {
            Some((_, size, mtime)) if size == Some(f.size) && mtime == Some(f.mtime) => stats.unchanged += 1,
            Some((doc_id, ..)) => {
                requeue(s, &doc_id, (f.size, f.mtime)).await.map_err(db)?;
                stats.updated += 1;
            }
            None => {
                let name = f.path.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
                insert_document(s, &new_id(), id, &name, Some(&path), Some((f.size, f.mtime))).await.map_err(|e| e.message)?;
                stats.added += 1;
            }
        }
    }
    // Documents added by hand from outside the folder are left alone.
    let gone: Vec<String> = known.into_iter().filter(|(p, _)| under(p, folder)).map(|(_, (doc, ..))| doc).collect();
    if !gone.is_empty() {
        delete_documents(s, &gone).await.map_err(db)?;
        stats.removed = gone.len();
    }
    if stats.added + stats.updated > 0 {
        kick(s, id);
    }
    Ok(stats)
}

/// Queues a path-sourced document for (re)indexing with the file's current size and mtime.
async fn requeue(s: &AppState, doc_id: &str, (size, mtime): (i64, i64)) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE documents SET status = 'queued', error = NULL, source_size = ?, source_mtime = ? WHERE id = ?")
        .bind(size)
        .bind(mtime)
        .bind(doc_id)
        .execute(&s.db)
        .await
        .map(|_| ())
}

// ---------- chunking ----------

fn clen(s: &str) -> usize {
    s.chars().count()
}

/// Paragraph blocks: blank lines end a block and Markdown headings start one.
fn blocks(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur: Vec<&str> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end();
        let t = line.trim_start();
        let heading = t.starts_with('#') && t.trim_start_matches('#').starts_with(' ');
        if t.is_empty() || heading {
            if !cur.is_empty() {
                out.push(cur.join("\n"));
                cur.clear();
            }
            if heading {
                cur.push(t);
            }
            continue;
        }
        cur.push(line);
    }
    if !cur.is_empty() {
        out.push(cur.join("\n"));
    }
    out
}

/// Splits `s` into pieces of at most `max` chars, at whitespace when possible.
fn split_words(s: &str, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for word in s.split_whitespace() {
        let mut word = word;
        while clen(word) > max {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            let cut = word.char_indices().nth(max).map(|(i, _)| i).unwrap_or(word.len());
            out.push(word[..cut].to_string());
            word = &word[cut..];
        }
        if word.is_empty() {
            continue;
        }
        if !cur.is_empty() && clen(&cur) + 1 + clen(word) > max {
            out.push(std::mem::take(&mut cur));
        }
        if !cur.is_empty() {
            cur.push(' ');
        }
        cur.push_str(word);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Sentences of an oversized block (cut after `.!?` + space and at line breaks), each ≤ `max` chars.
fn sentences(block: &str, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0;
    let chars: Vec<(usize, char)> = block.char_indices().collect();
    for (i, &(pos, c)) in chars.iter().enumerate() {
        let next_ws = chars.get(i + 1).is_some_and(|(_, n)| n.is_whitespace());
        let end = if c == '\n' {
            Some(pos)
        } else if matches!(c, '.' | '!' | '?' | '。' | '！' | '？') && (next_ws || i + 1 == chars.len()) {
            Some(pos + c.len_utf8())
        } else {
            None
        };
        if let Some(end) = end {
            let piece = block[start..end].trim();
            if !piece.is_empty() {
                out.push(piece.to_string());
            }
            start = end;
        }
    }
    let rest = block[start..].trim();
    if !rest.is_empty() {
        out.push(rest.to_string());
    }
    out.into_iter().flat_map(|p| if clen(&p) > max { split_words(&p, max) } else { vec![p] }).collect()
}

/// The last ~`n` chars of `s`, starting at a word boundary.
fn overlap_tail(s: &str, n: usize) -> &str {
    let total = clen(s);
    if total <= n {
        return s;
    }
    let start = s.char_indices().nth(total - n).map(|(i, _)| i).unwrap_or(0);
    let tail = &s[start..];
    match tail.find(char::is_whitespace) {
        Some(ws) if ws + 1 < tail.len() => tail[ws..].trim_start(),
        _ => tail,
    }
}

/// Splits text into ~`CHUNK_CHARS` chunks along paragraphs and headings (sentences, then words, for
/// oversized paragraphs); each chunk after the first starts with ~`OVERLAP_CHARS` of the previous one.
pub fn chunk_text(text: &str) -> Vec<String> {
    // (unit, starts a paragraph)
    let mut units: Vec<(String, bool)> = Vec::new();
    for b in blocks(text) {
        if clen(&b) <= CHUNK_CHARS {
            units.push((b, true));
        } else {
            units.extend(sentences(&b, CHUNK_CHARS).into_iter().enumerate().map(|(i, s)| (s, i == 0)));
        }
    }
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    for (unit, para) in units {
        let sep = if para { "\n\n" } else { " " };
        if !cur.is_empty() && clen(&cur) + sep.len() + clen(&unit) > CHUNK_CHARS {
            let tail = overlap_tail(&cur, OVERLAP_CHARS).to_string();
            chunks.push(std::mem::replace(&mut cur, tail));
        }
        if !cur.is_empty() {
            cur.push_str(sep);
        }
        cur.push_str(&unit);
    }
    if !cur.trim().is_empty() {
        chunks.push(cur);
    }
    chunks
}

// ---------- vectors ----------

pub fn normalize(v: &mut [f32]) {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        v.iter_mut().for_each(|x| *x /= norm);
    }
}

pub fn encode_vec(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

pub fn decode_vec(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

/// Dot product of `q` with a stored vector, without decoding it; `None` on a dimension mismatch.
fn dot_blob(q: &[f32], blob: &[u8]) -> Option<f32> {
    (blob.len() == q.len() * 4)
        .then(|| q.iter().zip(blob.chunks_exact(4)).map(|(a, c)| a * f32::from_le_bytes([c[0], c[1], c[2], c[3]])).sum())
}

/// Reciprocal-rank fusion of ranked id lists: score = Σ 1 / (k + rank), best first.
pub fn rrf(lists: &[Vec<i64>], k: f64) -> Vec<(i64, f64)> {
    let mut scores: HashMap<i64, f64> = HashMap::new();
    for list in lists {
        for (rank, id) in list.iter().enumerate() {
            *scores.entry(*id).or_default() += 1.0 / (k + rank as f64 + 1.0);
        }
    }
    let mut out: Vec<(i64, f64)> = scores.into_iter().collect();
    out.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    out
}

const STOPWORDS: [&str; 40] = [
    "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "was", "were", "be", "it", "this", "that",
    "what", "which", "who", "how", "why", "when", "where", "with", "as", "at", "by", "from", "do", "does", "did", "can",
    "i", "you", "me", "my", "your", "about",
];

/// FTS5 query for retrieval: the distinct words of `q` (stopwords dropped), quoted and OR-ed.
fn fts_any(q: &str) -> Option<String> {
    let mut seen = HashSet::new();
    let words: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|w| clen(w) >= 2 && !STOPWORDS.contains(&w.as_str()) && seen.insert(w.clone()))
        .take(32)
        .map(|w| format!("\"{w}\""))
        .collect();
    (!words.is_empty()).then(|| words.join(" OR "))
}

/// Instruction prefixes some embedding models expect for documents and queries.
fn prefixes(m: &ModelRow) -> (&'static str, &'static str) {
    const BGE_QUERY: &str = "Represent this sentence for searching relevant passages: ";
    let id = format!("{} {}", m.repo, m.display_name).to_lowercase();
    if id.contains("nomic-embed") {
        ("search_document: ", "search_query: ")
    } else if id.contains("embeddinggemma") {
        ("title: none | text: ", "task: search result | query: ")
    } else if id.contains("qwen3-embedding") {
        ("", "Instruct: Given a question, retrieve passages that answer it\nQuery: ")
    } else if id.contains("e5-") {
        ("passage: ", "query: ")
    } else if (id.contains("bge-") && !id.contains("bge-m3")) || id.contains("mxbai-embed") || id.contains("arctic-embed") {
        ("", BGE_QUERY)
    } else {
        ("", "")
    }
}

// ---------- embedding ----------

/// A loaded embedding model held for a run of requests.
struct Embedder {
    port: u16,
    _lease: Lease,
}

async fn embedder(s: &AppState, m: &ModelRow) -> Result<Embedder, String> {
    if !m.is_embedding {
        return Err(format!("{} is not an embedding model", m.display_name));
    }
    let (port, lease) = s.runtime.acquire(s, &m.load_spec()).await.map_err(|e| format!("embedding model failed to load: {}", e.message))?;
    Ok(Embedder { port, _lease: lease })
}

async fn embed_request(s: &AppState, port: u16, inputs: &[String]) -> Result<Vec<Vec<f32>>, String> {
    let resp = s
        .http
        .post(format!("http://127.0.0.1:{port}/v1/embeddings"))
        .json(&json!({ "input": inputs, "encoding_format": "float" }))
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(|e| format!("embedding request failed: {e}"))?;
    let status = resp.status();
    let body: Value = resp.json().await.map_err(|e| format!("bad embedding response: {e}"))?;
    if !status.is_success() {
        let msg = body.pointer("/error/message").and_then(Value::as_str).unwrap_or("unknown error");
        return Err(format!("llama-server returned {status}: {msg}"));
    }
    let mut data: Vec<(u64, Vec<f32>)> = body["data"]
        .as_array()
        .ok_or("embedding response has no data")?
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let v = d["embedding"].as_array().map(|a| a.iter().filter_map(Value::as_f64).map(|x| x as f32).collect()).unwrap_or_default();
            (d["index"].as_u64().unwrap_or(i as u64), v)
        })
        .collect();
    data.sort_by_key(|(i, _)| *i);
    if data.len() != inputs.len() || data.iter().any(|(_, v)| v.is_empty()) {
        return Err("embedding response does not match the inputs".into());
    }
    Ok(data
        .into_iter()
        .map(|(_, mut v)| {
            normalize(&mut v);
            v
        })
        .collect())
}

/// Embeds `inputs`; on a failed batch retries one by one, shortening inputs the server rejects as too large.
async fn embed(s: &AppState, e: &Embedder, inputs: &[String]) -> Result<Vec<Vec<f32>>, String> {
    let err = match embed_request(s, e.port, inputs).await {
        Ok(v) => return Ok(v),
        Err(err) => err,
    };
    if inputs.len() == 1 && !err.contains("too large") {
        return Err(err);
    }
    let mut out = Vec::with_capacity(inputs.len());
    for input in inputs {
        let mut text = input.clone();
        let mut attempt = 0;
        loop {
            match embed_request(s, e.port, std::slice::from_ref(&text)).await {
                Ok(mut v) => {
                    out.push(v.remove(0));
                    break;
                }
                Err(err) if attempt < 3 && err.contains("too large") => {
                    let half = clen(&text) / 2;
                    text = text.chars().take(half.max(1)).collect();
                    attempt += 1;
                }
                Err(err) => return Err(err),
            }
        }
    }
    Ok(out)
}

// ---------- indexing ----------

/// Starts the collection's worker, or asks the running one for another pass.
pub fn kick(s: &Shared, collection_id: &str) {
    {
        let mut running = s.knowledge.running.lock().unwrap();
        if let Some(again) = running.get_mut(collection_id) {
            *again = true;
            return;
        }
        running.insert(collection_id.to_string(), false);
    }
    let s = s.clone();
    let cid = collection_id.to_string();
    tokio::spawn(async move {
        loop {
            loop {
                let next = sqlx::query_as::<_, Document>(&format!(
                    "{DOC_SELECT} WHERE collection_id = ? AND status = 'queued' ORDER BY created_at, rowid LIMIT 1"
                ))
                .bind(&cid)
                .fetch_optional(&s.db)
                .await;
                match next {
                    Ok(Some(doc)) => index_document(&s, doc).await,
                    Ok(None) => break,
                    Err(e) => {
                        tracing::error!("knowledge worker: {e}");
                        break;
                    }
                }
            }
            let done = {
                let mut running = s.knowledge.running.lock().unwrap();
                match running.get_mut(&cid) {
                    Some(again) if *again => {
                        *again = false;
                        false
                    }
                    _ => {
                        running.remove(&cid);
                        true
                    }
                }
            };
            if done {
                break;
            }
        }
    });
}

fn emit_doc(s: &AppState, doc: &Document, status: &str, chunks: usize, total: usize, error: Option<String>) {
    s.emit(Event::KnowledgeDocument {
        collection_id: doc.collection_id.clone(),
        document_id: doc.id.clone(),
        status: status.into(),
        chunks: chunks as u32,
        total: total as u32,
        error,
    });
}

async fn index_document(s: &Shared, doc: Document) {
    let claimed = sqlx::query("UPDATE documents SET status = 'indexing', error = NULL WHERE id = ? AND status = 'queued'")
        .bind(&doc.id)
        .execute(&s.db)
        .await;
    if !matches!(claimed, Ok(r) if r.rows_affected() == 1) {
        return;
    }
    emit_doc(s, &doc, "indexing", 0, 0, None);
    match build_chunks(s, &doc).await {
        Ok(Some(n)) => emit_doc(s, &doc, "ready", n, n, None),
        // Requeued or deleted while indexing.
        Ok(None) => {}
        Err(e) => {
            tracing::warn!(document = %doc.name, "indexing failed: {e}");
            let r = sqlx::query("UPDATE documents SET status = 'failed', error = ? WHERE id = ? AND status = 'indexing'")
                .bind(&e)
                .bind(&doc.id)
                .execute(&s.db)
                .await;
            if matches!(r, Ok(r) if r.rows_affected() == 1) {
                emit_doc(s, &doc, "failed", 0, 0, Some(e));
            }
        }
    }
}

/// Bytes of a document: its source file when added by path, else the uploaded copy.
async fn read_source(s: &AppState, doc: &Document) -> Result<Vec<u8>, String> {
    let path = match &doc.source_path {
        Some(p) => PathBuf::from(p),
        None => doc_dir(s, &doc.id).join(&doc.name),
    };
    let meta = tokio::fs::metadata(&path).await.map_err(|_| format!("file not found: {}", path.display()))?;
    if meta.len() as usize > MAX_BYTES {
        return Err("files are limited to 50 MB".into());
    }
    tokio::fs::read(&path).await.map_err(|e| format!("could not read {}: {e}", path.display()))
}

/// Extracts, chunks and embeds a document and swaps its chunks in. `Ok(None)` when the document
/// was requeued, deleted, or its collection's model changed meanwhile.
async fn build_chunks(s: &Shared, doc: &Document) -> Result<Option<usize>, String> {
    let bytes = match read_source(s, doc).await {
        Ok(b) => b,
        Err(e) => {
            // The file could not be read (e.g. its folder is unmounted): forget its stamp so the
            // next folder sync retries it even if it comes back unchanged.
            let _ = sqlx::query("UPDATE documents SET source_mtime = NULL WHERE id = ?").bind(&doc.id).execute(&s.db).await;
            return Err(e);
        }
    };
    let text = attachments::extract_text(&doc.name, &bytes).await.map_err(|e| e.message)?;
    let chars = clen(&text);
    let chunks = chunk_text(&text);
    if chunks.is_empty() {
        return Err("no text found in this file".into());
    }

    let model_id: Option<String> = sqlx::query_scalar::<_, Option<String>>("SELECT embed_model_id FROM collections WHERE id = ?")
        .bind(&doc.collection_id)
        .fetch_optional(&s.db)
        .await
        .map_err(|e| e.to_string())?
        .flatten();
    let mut vectors: Vec<Option<Vec<f32>>> = vec![None; chunks.len()];
    if let Some(mid) = &model_id {
        let model = get_model(s, mid).await.map_err(|_| "the collection's embedding model is not installed".to_string())?;
        let emb = embedder(s, &model).await?;
        let (doc_prefix, _) = prefixes(&model);
        for (b, batch) in chunks.chunks(EMBED_BATCH).enumerate() {
            let inputs: Vec<String> = batch.iter().map(|c| format!("{doc_prefix}{c}")).collect();
            for (i, v) in embed(s, &emb, &inputs).await?.into_iter().enumerate() {
                vectors[b * EMBED_BATCH + i] = Some(v);
            }
            let done = (b * EMBED_BATCH + batch.len()).min(chunks.len());
            emit_doc(s, doc, "indexing", done, chunks.len(), None);
        }
    }
    let dims = vectors.first().and_then(|v| v.as_ref()).map(|v| v.len() as i64);

    let mut tx = s.db.begin().await.map_err(|e| e.to_string())?;
    let current: Option<(Option<String>, Option<i64>)> = sqlx::query_as(
        "SELECT c.embed_model_id, c.dims FROM collections c JOIN documents d ON d.collection_id = c.id
         WHERE d.id = ? AND d.status = 'indexing'",
    )
    .bind(&doc.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;
    let Some((current_model, current_dims)) = current else { return Ok(None) };
    if current_model != model_id {
        return Ok(None);
    }
    if let (Some(have), Some(got)) = (current_dims, dims) {
        if have != got {
            return Err(format!("embedding size changed ({have} → {got}); change the collection's model to reindex it"));
        }
    }
    sqlx::query("DELETE FROM chunks WHERE document_id = ?").bind(&doc.id).execute(&mut *tx).await.map_err(|e| e.to_string())?;
    for (i, (text, v)) in chunks.iter().zip(&vectors).enumerate() {
        sqlx::query("INSERT INTO chunks (document_id, collection_id, idx, text, embedding) VALUES (?, ?, ?, ?, ?)")
            .bind(&doc.id)
            .bind(&doc.collection_id)
            .bind(i as i64)
            .bind(text)
            .bind(v.as_deref().map(encode_vec))
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    if current_dims.is_none() && dims.is_some() {
        sqlx::query("UPDATE collections SET dims = ? WHERE id = ?")
            .bind(dims)
            .bind(&doc.collection_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    sqlx::query("UPDATE documents SET status = 'ready', error = NULL, chars = ?, chunks = ? WHERE id = ?")
        .bind(chars as i64)
        .bind(chunks.len() as i64)
        .bind(&doc.id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(Some(chunks.len()))
}

// ---------- search ----------

#[derive(Serialize, Clone)]
pub struct Hit {
    pub chunk_id: i64,
    pub document_id: String,
    pub document_name: String,
    pub collection_id: String,
    pub idx: i64,
    /// Reciprocal-rank-fusion score.
    pub score: f64,
    /// Cosine similarity to the query; absent for keyword-only matches.
    pub similarity: Option<f32>,
    pub text: String,
}

#[derive(Serialize)]
pub struct SearchResult {
    pub hits: Vec<Hit>,
    /// Degradations, e.g. keyword-only results because an embedding model failed to load.
    pub notices: Vec<String>,
}

/// Hybrid search over `ids` (all collections when empty).
pub async fn search(s: &AppState, ids: &[String], q: &str, k: usize) -> ApiResult<SearchResult> {
    let mut notices = Vec::new();
    let colls: Vec<(String, String, Option<String>)> = if ids.is_empty() {
        sqlx::query_as("SELECT id, name, embed_model_id FROM collections").fetch_all(&s.db).await?
    } else {
        let sql = format!("SELECT id, name, embed_model_id FROM collections WHERE id IN ({})", placeholders(ids.len()));
        let mut query = sqlx::query_as(&sql);
        for id in ids {
            query = query.bind(id);
        }
        query.fetch_all(&s.db).await?
    };
    if colls.is_empty() || q.trim().is_empty() {
        return Ok(SearchResult { hits: vec![], notices });
    }

    // Dense ranking, one query vector per embedding model.
    let mut by_model: HashMap<String, Vec<String>> = HashMap::new();
    for (id, _, model) in &colls {
        if let Some(m) = model {
            by_model.entry(m.clone()).or_default().push(id.clone());
        }
    }
    let mut dense: Vec<(f32, i64)> = Vec::new();
    for (mid, cids) in by_model {
        let qv = match get_model(s, &mid).await {
            Ok(model) => {
                let (_, query_prefix) = prefixes(&model);
                let input = vec![format!("{query_prefix}{}", q.trim())];
                match embedder(s, &model).await {
                    Ok(e) => embed(s, &e, &input).await.map(|mut v| v.remove(0)),
                    Err(e) => Err(e),
                }
            }
            Err(_) => Err("an embedding model is not installed".into()),
        };
        let qv = match qv {
            Ok(v) => v,
            Err(e) => {
                notices.push(format!("Keyword matches only for some collections: {e}"));
                continue;
            }
        };
        let sql = format!(
            "SELECT id, embedding FROM chunks WHERE collection_id IN ({}) AND embedding IS NOT NULL",
            placeholders(cids.len())
        );
        let mut query = sqlx::query(&sql);
        for c in &cids {
            query = query.bind(c);
        }
        let mut rows = query.fetch(&s.db);
        while let Some(row) = rows.try_next().await? {
            let blob: &[u8] = row.try_get("embedding")?;
            if let Some(score) = dot_blob(&qv, blob) {
                dense.push((score, row.try_get("id")?));
                if dense.len() > CANDIDATES * 4 {
                    dense.select_nth_unstable_by(CANDIDATES, |a, b| b.0.total_cmp(&a.0));
                    dense.truncate(CANDIDATES);
                }
            }
        }
    }
    dense.sort_by(|a, b| b.0.total_cmp(&a.0));
    dense.truncate(CANDIDATES);
    let similarity: HashMap<i64, f32> = dense.iter().map(|(sc, id)| (*id, *sc)).collect();

    // Keyword ranking (BM25).
    let mut sparse: Vec<i64> = Vec::new();
    if let Some(fq) = fts_any(q) {
        let cids: Vec<&String> = colls.iter().map(|(id, _, _)| id).collect();
        let sql = format!(
            "SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? AND collection_id IN ({}) ORDER BY bm25(chunks_fts) LIMIT {CANDIDATES}",
            placeholders(cids.len())
        );
        let mut query = sqlx::query_scalar::<_, i64>(&sql).bind(fq);
        for c in cids {
            query = query.bind(c);
        }
        sparse = query.fetch_all(&s.db).await?;
    }

    let fused: Vec<(i64, f64)> = rrf(&[dense.iter().map(|(_, id)| *id).collect(), sparse], RRF_K).into_iter().take(k).collect();
    if fused.is_empty() {
        return Ok(SearchResult { hits: vec![], notices });
    }
    let sql = format!(
        "SELECT c.id, c.document_id, d.name, c.collection_id, c.idx, c.text FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE c.id IN ({})",
        placeholders(fused.len())
    );
    let mut query = sqlx::query_as::<_, (i64, String, String, String, i64, String)>(&sql);
    for (id, _) in &fused {
        query = query.bind(id);
    }
    let mut rows: HashMap<i64, (String, String, String, i64, String)> =
        query.fetch_all(&s.db).await?.into_iter().map(|(id, a, b, c, d, e)| (id, (a, b, c, d, e))).collect();
    let hits = fused
        .into_iter()
        .filter_map(|(id, score)| {
            let (document_id, document_name, collection_id, idx, text) = rows.remove(&id)?;
            Some(Hit { chunk_id: id, document_id, document_name, collection_id, idx, score, similarity: similarity.get(&id).copied(), text })
        })
        .collect();
    Ok(SearchResult { hits, notices })
}

// ---------- chat ----------

/// Collections attached to a chat (`params.collections`).
pub fn chat_collections(params: &Value) -> Vec<String> {
    params
        .get("collections")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default()
}

static FILE_BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?s)<file name="[^"]*">.*?</file>\s*"#).unwrap());

/// Retrieval query from the latest user message: attached file contents dropped, capped.
pub fn chat_query(user_text: &str) -> String {
    let text = FILE_BLOCK.replace_all(user_text, "");
    text.trim().chars().take(500).collect()
}

pub struct Retrieval {
    pub trace: ToolTrace,
    /// System-prompt block with the numbered excerpts; `None` when nothing was found.
    pub context: Option<String>,
}

const CHAT_TOP_K: usize = 6;

/// Retrieves excerpts for a chat turn. Excerpts take at most ~25% of the context window
/// (`ctx` tokens × ~4 chars) and are numbered from `next_source`, shared with web citations.
pub async fn retrieve_for_chat(s: &AppState, ids: &[String], query: &str, ctx: usize, next_source: &mut usize) -> Retrieval {
    let mut trace = ToolTrace {
        id: "knowledge".into(),
        name: "knowledge_search".into(),
        arguments: json!({ "query": query }),
        ok: true,
        summary: String::new(),
        sources: vec![],
        preview: String::new(),
    };
    if query.is_empty() {
        trace.summary = "nothing to search for".into();
        return Retrieval { trace, context: None };
    }
    let result = match search(s, ids, query, CHAT_TOP_K).await {
        Ok(r) => r,
        Err(e) => {
            trace.ok = false;
            trace.summary = e.message;
            return Retrieval { trace, context: None };
        }
    };
    let sql = format!("SELECT name FROM collections WHERE id IN ({}) ORDER BY name", placeholders(ids.len()));
    let mut names_query = sqlx::query_scalar::<_, String>(&sql);
    for id in ids {
        names_query = names_query.bind(id);
    }
    let names: Vec<String> = names_query.fetch_all(&s.db).await.unwrap_or_default();

    let budget = ctx.max(1000);
    let mut used = 0usize;
    let mut excerpts = String::new();
    let mut docs: Vec<&str> = Vec::new();
    for hit in &result.hits {
        let room = budget.saturating_sub(used);
        if room < 200 {
            break;
        }
        let text: String = hit.text.chars().take(room).collect();
        used += clen(&text);
        let n = *next_source;
        *next_source += 1;
        trace.sources.push(Source {
            n,
            title: format!("{} (chunk {})", hit.document_name, hit.idx + 1),
            url: format!("doc://{}#{}", hit.document_id, hit.idx),
        });
        excerpts.push_str(&format!("[{n}] {} (chunk {})\n{}\n\n", hit.document_name, hit.idx + 1, text.trim()));
        if !docs.contains(&hit.document_name.as_str()) {
            docs.push(&hit.document_name);
        }
    }
    let mut notes = result.notices.join(" ");
    if trace.sources.is_empty() {
        trace.summary = if notes.is_empty() { "no matching excerpts".into() } else { std::mem::take(&mut notes) };
        return Retrieval { trace, context: None };
    }
    trace.summary = format!(
        "{} excerpt{} from {}{}",
        trace.sources.len(),
        if trace.sources.len() == 1 { "" } else { "s" },
        docs.join(", "),
        if notes.is_empty() { String::new() } else { format!(" · {notes}") }
    );
    trace.preview = excerpts.chars().take(4000).collect();
    let context = format!(
        "Excerpts from the user's documents (knowledge: {}) that may be relevant to the latest message are below, numbered [n]. \
         Answer from them when they are relevant and cite them inline as [n] using these numbers. If they do not contain the \
         answer, say so before answering from general knowledge.\n\n{}",
        names.join(", "),
        excerpts.trim_end()
    );
    Retrieval { trace, context: Some(context) }
}

// ---------- HTTP ----------

pub async fn list_collections(State(s): State<Shared>) -> ApiResult<Json<Vec<Collection>>> {
    Ok(Json(sqlx::query_as::<_, Collection>(&format!("{COLLECTION_SELECT} ORDER BY c.name COLLATE NOCASE")).fetch_all(&s.db).await?))
}

fn clean_name(name: &str) -> ApiResult<String> {
    let name = name.trim();
    if name.is_empty() || clen(name) > 80 {
        return Err(ApiError::bad_request("invalid_name", "collection names must be 1-80 characters"));
    }
    Ok(name.to_string())
}

fn unique_violation(e: sqlx::Error) -> ApiError {
    match &e {
        sqlx::Error::Database(d) if d.is_unique_violation() => {
            ApiError::conflict("collection_exists", "a collection with this name already exists")
        }
        _ => e.into(),
    }
}

#[derive(Deserialize)]
pub struct CreateReq {
    name: String,
    embed_model_id: Option<String>,
    /// Folder to link and keep in sync.
    #[serde(default)]
    folder: Option<String>,
}

pub async fn create_collection(State(s): State<Shared>, Json(req): Json<CreateReq>) -> ApiResult<Json<Collection>> {
    let name = clean_name(&req.name)?;
    if let Some(mid) = &req.embed_model_id {
        embedding_model(&s, mid).await?;
    }
    let folder = req.folder.as_deref().filter(|f| !f.trim().is_empty()).map(linkable_folder).transpose()?;
    let id = new_id();
    sqlx::query("INSERT INTO collections (id, name, embed_model_id, dims, created_at, folder) VALUES (?, ?, ?, NULL, ?, ?)")
        .bind(&id)
        .bind(&name)
        .bind(&req.embed_model_id)
        .bind(now())
        .bind(&folder)
        .execute(&s.db)
        .await
        .map_err(unique_violation)?;
    if folder.is_some() {
        // A failure is recorded in the collection's sync_error.
        let _ = sync_folder(&s, &id).await;
    }
    Ok(Json(get_collection(&s, &id).await?))
}

#[derive(Deserialize)]
pub struct UpdateReq {
    name: Option<String>,
    #[serde(default, deserialize_with = "explicit_option")]
    embed_model_id: Option<Option<String>>,
    /// A folder links (or relinks) the collection; `null` unlinks it and keeps its documents.
    #[serde(default, deserialize_with = "explicit_option")]
    folder: Option<Option<String>>,
}

fn explicit_option<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?))
}

pub async fn update_collection(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<UpdateReq>,
) -> ApiResult<Json<Collection>> {
    let current = get_collection(&s, &id).await?;
    let folder = match &req.folder {
        Some(Some(p)) if !p.trim().is_empty() => Some(Some(linkable_folder(p)?)),
        Some(_) => Some(None),
        None => None,
    };
    if let Some(name) = &req.name {
        sqlx::query("UPDATE collections SET name = ? WHERE id = ?")
            .bind(clean_name(name)?)
            .bind(&id)
            .execute(&s.db)
            .await
            .map_err(unique_violation)?;
    }
    if let Some(model) = req.embed_model_id.filter(|m| *m != current.embed_model_id) {
        if let Some(mid) = &model {
            embedding_model(&s, mid).await?;
        }
        // Vectors of different models are incomparable: drop them all and reindex.
        let mut tx = s.db.begin().await?;
        sqlx::query("UPDATE collections SET embed_model_id = ?, dims = NULL WHERE id = ?").bind(&model).bind(&id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM chunks WHERE collection_id = ?").bind(&id).execute(&mut *tx).await?;
        sqlx::query("UPDATE documents SET status = 'queued', error = NULL, chunks = 0 WHERE collection_id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        kick(&s, &id);
    }
    match folder {
        Some(Some(new)) => {
            if current.folder.as_deref() != Some(new.as_str()) {
                if let Some(old) = &current.folder {
                    // Documents of the old folder go, except those the new folder also holds.
                    let gone: Vec<String> = path_documents(&s, &id)
                        .await?
                        .into_iter()
                        .filter(|(p, _)| under(p, old) && !under(p, &new))
                        .map(|(_, (doc, ..))| doc)
                        .collect();
                    delete_documents(&s, &gone).await?;
                }
                sqlx::query("UPDATE collections SET folder = ?, synced_at = NULL, sync_error = NULL WHERE id = ?")
                    .bind(&new)
                    .bind(&id)
                    .execute(&s.db)
                    .await?;
            }
            // A failure is recorded in the collection's sync_error.
            let _ = sync_folder(&s, &id).await;
        }
        Some(None) => {
            sqlx::query("UPDATE collections SET folder = NULL, synced_at = NULL, sync_error = NULL WHERE id = ?")
                .bind(&id)
                .execute(&s.db)
                .await?;
        }
        None => {}
    }
    Ok(Json(get_collection(&s, &id).await?))
}

/// Runs a sync of the collection's linked folder now.
pub async fn sync_collection(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<SyncStats>> {
    if get_collection(&s, &id).await?.folder.is_none() {
        return Err(ApiError::conflict("not_linked", "this collection is not linked to a folder"));
    }
    match sync_folder(&s, &id).await {
        Ok(stats) => Ok(Json(stats)),
        Err(SyncError::Running) => Err(ApiError::conflict("sync_running", "a sync of this collection is already running")),
        Err(SyncError::Failed(msg)) => Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "sync_failed", msg)),
    }
}

async fn remove_doc_dirs(s: &AppState, ids: &[String]) {
    for id in ids {
        let _ = tokio::fs::remove_dir_all(doc_dir(s, id)).await;
    }
}

pub async fn delete_collection(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    get_collection(&s, &id).await?;
    let docs: Vec<String> = sqlx::query_scalar("SELECT id FROM documents WHERE collection_id = ?").bind(&id).fetch_all(&s.db).await?;
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM chunks WHERE collection_id = ?").bind(&id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM collections WHERE id = ?").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    remove_doc_dirs(&s, &docs).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn list_documents(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Vec<Document>>> {
    get_collection(&s, &id).await?;
    Ok(Json(
        sqlx::query_as::<_, Document>(&format!("{DOC_SELECT} WHERE collection_id = ? ORDER BY created_at DESC, name"))
            .bind(&id)
            .fetch_all(&s.db)
            .await?,
    ))
}

/// Inserts a queued document; `stamp` is the source file's (size, mtime) for path documents.
async fn insert_document(
    s: &AppState,
    id: &str,
    collection_id: &str,
    name: &str,
    source_path: Option<&str>,
    stamp: Option<(i64, i64)>,
) -> ApiResult<()> {
    sqlx::query(
        "INSERT INTO documents (id, collection_id, name, source_path, chars, chunks, status, error, created_at, source_size, source_mtime)
         VALUES (?, ?, ?, ?, 0, 0, 'queued', NULL, ?, ?, ?)",
    )
    .bind(id)
    .bind(collection_id)
    .bind(name)
    .bind(source_path)
    .bind(now())
    .bind(stamp.map(|s| s.0))
    .bind(stamp.map(|s| s.1))
    .execute(&s.db)
    .await?;
    Ok(())
}

/// Whether a file can be indexed: PDFs, Office documents, known text/code extensions, or other
/// UTF-8 text without NULs.
fn indexable(name: &str, head: &[u8]) -> bool {
    let ext = ext_of(name);
    if DOC_EXTS.contains(&ext.as_str()) || TEXT_EXTS.contains(&ext.as_str()) {
        return true;
    }
    if head.is_empty() || head.contains(&0) {
        return false;
    }
    // A multi-byte character may be cut at the end of the sniffed prefix.
    match std::str::from_utf8(head) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none() && e.valid_up_to() + 4 > head.len(),
    }
}

pub async fn upload_documents(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    mut mp: Multipart,
) -> ApiResult<Json<Vec<Document>>> {
    get_collection(&s, &id).await?;
    let mut created = Vec::new();
    while let Some(field) = mp.next_field().await.map_err(|e| ApiError::bad_request("bad_multipart", e.to_string()))? {
        if field.name() != Some("file") {
            continue;
        }
        let name = sanitize_name(field.file_name().unwrap_or("file"));
        let bytes = field.bytes().await.map_err(|e| ApiError::bad_request("bad_multipart", e.to_string()))?;
        if bytes.len() > MAX_BYTES {
            return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "files are limited to 50 MB"));
        }
        if !indexable(&name, &bytes[..bytes.len().min(8192)]) {
            return Err(ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "unsupported_file",
                format!("{name}: only PDFs, Office documents (docx, pptx, xlsx) and text files can be added"),
            ));
        }
        let doc_id = new_id();
        let dir = doc_dir(&s, &doc_id);
        tokio::fs::create_dir_all(&dir).await?;
        tokio::fs::write(dir.join(&name), &bytes).await?;
        insert_document(&s, &doc_id, &id, &name, None, None).await?;
        created.push(get_document(&s, &doc_id).await?);
    }
    if created.is_empty() {
        return Err(ApiError::bad_request("missing_file", "multipart field 'file' is required"));
    }
    kick(&s, &id);
    Ok(Json(created))
}

const SKIP_DIRS: [&str; 6] = ["node_modules", "target", "__pycache__", "venv", "dist", "build"];

/// An indexable file with its size and modification time (unix ms, 0 when unavailable).
struct FoundFile {
    path: PathBuf,
    size: i64,
    mtime: i64,
}

/// Indexable files under `paths` (directories recursively; hidden entries, dependency/build
/// directories, symlinked directories, empty and oversized files skipped). Returns (files, skipped).
fn collect_files(paths: &[String]) -> ApiResult<(Vec<FoundFile>, usize)> {
    use std::io::Read;
    let mut files = Vec::new();
    let mut skipped = 0usize;
    let mut stack: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    let top: HashSet<PathBuf> = stack.iter().cloned().collect();
    while let Some(path) = stack.pop() {
        let is_top = top.contains(&path);
        let Ok(meta) = std::fs::metadata(&path) else {
            if is_top {
                return Err(ApiError::not_found(&format!("{}", path.display())));
            }
            skipped += 1;
            continue;
        };
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !is_top && name.starts_with('.') {
            continue;
        }
        if meta.is_dir() {
            let symlink = std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink());
            if !is_top && (symlink || SKIP_DIRS.contains(&name)) {
                continue;
            }
            let mut entries: Vec<PathBuf> = std::fs::read_dir(&path)?.filter_map(|e| e.ok().map(|e| e.path())).collect();
            entries.sort();
            stack.extend(entries.into_iter().rev());
            continue;
        }
        if !meta.is_file() || meta.len() == 0 || meta.len() as usize > MAX_BYTES {
            skipped += 1;
            continue;
        }
        // Known extensions are indexable by name; others are sniffed.
        let ext = ext_of(name);
        let mut head = Vec::new();
        if !DOC_EXTS.contains(&ext.as_str()) && !TEXT_EXTS.contains(&ext.as_str()) {
            head.resize(8192, 0);
            let n = std::fs::File::open(&path).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
            head.truncate(n);
        }
        if !indexable(name, &head) {
            skipped += 1;
            continue;
        }
        let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64);
        files.push(FoundFile { path, size: meta.len() as i64, mtime });
        if files.len() > MAX_PATH_FILES {
            return Err(ApiError::bad_request("too_many_files", format!("more than {MAX_PATH_FILES} files; add a smaller folder")));
        }
    }
    Ok((files, skipped))
}

#[derive(Deserialize)]
pub struct FromPathsReq {
    paths: Vec<String>,
}

#[derive(Serialize)]
pub struct FromPathsResp {
    documents: Vec<Document>,
    /// Files skipped as unsupported, binary, empty or too large.
    skipped: usize,
}

pub async fn add_from_paths(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<FromPathsReq>,
) -> ApiResult<Json<FromPathsResp>> {
    get_collection(&s, &id).await?;
    if req.paths.is_empty() {
        return Err(ApiError::bad_request("missing_paths", "paths is empty"));
    }
    let paths = req.paths;
    let (files, skipped) = tokio::task::spawn_blocking(move || collect_files(&paths))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    let existing = path_documents(&s, &id).await?;
    let mut ids = Vec::new();
    for f in files {
        let path = f.path.to_string_lossy().into_owned();
        // Re-adding a file refreshes its document instead of duplicating it.
        if let Some((doc_id, ..)) = existing.get(&path) {
            requeue(&s, doc_id, (f.size, f.mtime)).await?;
            ids.push(doc_id.clone());
            continue;
        }
        let doc_id = new_id();
        let name = f.path.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
        insert_document(&s, &doc_id, &id, &name, Some(&path), Some((f.size, f.mtime))).await?;
        ids.push(doc_id);
    }
    let mut documents = Vec::with_capacity(ids.len());
    for doc_id in &ids {
        documents.push(get_document(&s, doc_id).await?);
    }
    if !documents.is_empty() {
        kick(&s, &id);
    }
    Ok(Json(FromPathsResp { documents, skipped }))
}

pub async fn delete_document(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    get_document(&s, &id).await?;
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM chunks WHERE document_id = ?").bind(&id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM documents WHERE id = ?").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    remove_doc_dirs(&s, std::slice::from_ref(&id)).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn reindex_document(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Document>> {
    let doc = get_document(&s, &id).await?;
    sqlx::query("UPDATE documents SET status = 'queued', error = NULL WHERE id = ?").bind(&id).execute(&s.db).await?;
    kick(&s, &doc.collection_id);
    Ok(Json(get_document(&s, &id).await?))
}

#[derive(Serialize, sqlx::FromRow)]
pub struct ChunkText {
    idx: i64,
    text: String,
}

#[derive(Serialize)]
pub struct DocumentDetail {
    document: Document,
    chunks: Vec<ChunkText>,
}

/// A document with its chunk texts (for viewing cited excerpts).
pub async fn document_detail(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<DocumentDetail>> {
    let document = get_document(&s, &id).await?;
    let chunks = sqlx::query_as::<_, ChunkText>("SELECT idx, text FROM chunks WHERE document_id = ? ORDER BY idx")
        .bind(&id)
        .fetch_all(&s.db)
        .await?;
    Ok(Json(DocumentDetail { document, chunks }))
}

#[derive(Deserialize)]
pub struct SearchQuery {
    q: String,
    #[serde(default)]
    ids: String,
    k: Option<usize>,
}

pub async fn search_collections(State(s): State<Shared>, Query(q): Query<SearchQuery>) -> ApiResult<Json<SearchResult>> {
    let ids: Vec<String> = q.ids.split(',').map(str::trim).filter(|x| !x.is_empty()).map(String::from).collect();
    let k = q.k.unwrap_or(8).clamp(1, 50);
    Ok(Json(search(&s, &ids, &q.q, k).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_text_is_one_chunk() {
        assert_eq!(chunk_text("# Title\n\nHello world.\n"), vec!["# Title\n\nHello world."]);
        assert!(chunk_text("  \n\n ").is_empty());
    }

    #[test]
    fn long_text_chunks_with_overlap() {
        let paras: Vec<String> = (0..40).map(|i| format!("Paragraph {i} {}", "lorem ipsum dolor sit amet ".repeat(8))).collect();
        let text = paras.join("\n\n");
        let chunks = chunk_text(&text);
        assert!(chunks.len() > 5);
        for c in &chunks {
            assert!(clen(c) <= CHUNK_CHARS + OVERLAP_CHARS + 2, "chunk too long: {}", clen(c));
        }
        for w in chunks.windows(2) {
            let tail = overlap_tail(&w[0], OVERLAP_CHARS);
            assert!(!tail.is_empty() && w[1].starts_with(tail));
        }
        for i in 0..40 {
            assert!(chunks.iter().any(|c| c.contains(&format!("Paragraph {i} "))));
        }
    }

    #[test]
    fn oversized_paragraphs_split_at_sentences_and_words() {
        let sentence = "The quick brown fox jumps over the lazy dog. ".repeat(60);
        let chunks = chunk_text(&sentence);
        assert!(chunks.len() >= 3);
        assert!(chunks.iter().all(|c| clen(c) <= CHUNK_CHARS + OVERLAP_CHARS + 2));
        assert!(chunks[0].ends_with('.'));
        let word = "x".repeat(2500);
        let chunks = chunk_text(&word);
        assert!(chunks.iter().all(|c| clen(c) <= CHUNK_CHARS + OVERLAP_CHARS + 2));
        assert!(chunks.iter().map(|c| c.matches('x').count()).sum::<usize>() >= 2500);
    }

    #[test]
    fn headings_start_blocks() {
        assert_eq!(blocks("intro\n## Setup\nstep one\n\nstep two"), vec!["intro", "## Setup\nstep one", "step two"]);
        assert_eq!(blocks("#hashtag line\nnext"), vec!["#hashtag line\nnext"]);
    }

    #[test]
    fn vectors_round_trip() {
        let mut v = vec![3.0f32, 4.0, 0.0];
        normalize(&mut v);
        assert_eq!(v, vec![0.6, 0.8, 0.0]);
        let blob = encode_vec(&v);
        assert_eq!(blob.len(), 12);
        assert_eq!(&blob[..4], &0.6f32.to_le_bytes());
        assert_eq!(decode_vec(&blob), v);
        assert!((dot_blob(&v, &blob).unwrap() - 1.0).abs() < 1e-6);
        assert_eq!(dot_blob(&[1.0], &blob), None);
    }

    #[test]
    fn rrf_rewards_agreement() {
        let fused = rrf(&[vec![1, 2, 3], vec![3, 4, 1]], 60.0);
        let ids: Vec<i64> = fused.iter().map(|(id, _)| *id).collect();
        assert_eq!(ids, vec![1, 3, 2, 4]);
        assert!((fused[0].1 - (1.0 / 61.0 + 1.0 / 63.0)).abs() < 1e-12);
        assert!(rrf(&[vec![], vec![]], 60.0).is_empty());
    }

    #[test]
    fn fts_query_and_chat_query() {
        assert_eq!(fts_any("What is the secret code-word?").as_deref(), Some("\"secret\" OR \"code\" OR \"word\""));
        assert_eq!(fts_any("the a ?"), None);
        let q = chat_query("<file name=\"a.md\">\nlots of text\n</file>\n\nWhat does it say?");
        assert_eq!(q, "What does it say?");
    }

    #[test]
    fn sniffs_indexable_files() {
        assert!(indexable("notes.md", b""));
        assert!(indexable("report.pdf", b"%PDF"));
        assert!(indexable("Makefile", b"all:\n\tcc main.c"));
        assert!(!indexable("blob.bin", b"\x00\x01\x02"));
        assert!(!indexable("photo.png", b"\x89PNG\r\n\x1a\n\x00"));
        assert!(indexable("cut", "héllo".as_bytes().split_at(2).0));
        assert!(indexable("deck.pptx", b""));
    }

    #[test]
    fn under_matches_whole_folder_names() {
        assert!(under("/a/docs/x.md", "/a/docs"));
        assert!(under("/a/docs/sub/x.md", "/a/docs/"));
        assert!(!under("/a/docs2/x.md", "/a/docs"));
        assert!(!under("/a/docs", "/a/docs"));
    }
}
