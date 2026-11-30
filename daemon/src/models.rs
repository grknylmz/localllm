//! Local model library endpoints.

use std::path::Path;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::downloads::remove_model_dir;
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::runtime::{LoadSpec, RuntimeInfo};
use crate::state::{AppState, Shared};

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct ModelRow {
    pub id: String,
    pub source: String,
    pub repo: String,
    pub variant: String,
    pub display_name: String,
    pub primary_path: String,
    pub mmproj_path: Option<String>,
    pub size_bytes: i64,
    pub quant: Option<String>,
    pub arch: Option<String>,
    pub ctx_max: Option<i64>,
    pub has_vision: bool,
    pub load_ctx: i64,
    pub load_ngl: i64,
    pub added_at: String,
    /// `gguf` (llama-server) or `mlx` (mlx_lm.server; `primary_path` is the model directory).
    pub format: String,
    /// Embedding-only model: loaded with `--embedding`, unusable for chat.
    pub is_embedding: bool,
    /// When the model was last loaded or used (RFC 3339); `None` if never since tracking began.
    pub last_used_at: Option<String>,
}

impl ModelRow {
    pub fn load_spec(&self) -> LoadSpec {
        LoadSpec {
            model_id: self.id.clone(),
            primary_path: self.primary_path.clone(),
            mmproj_path: self.mmproj_path.clone(),
            ctx: self.load_ctx,
            ngl: self.load_ngl,
            format: self.format.clone(),
            embedding: self.is_embedding,
            vision: self.has_vision,
            size_bytes: self.size_bytes.max(0) as u64,
        }
    }

    /// Device-memory curve for this model (measured by llama.cpp for GGUF, cached).
    pub async fn memory_model(&self, s: &AppState) -> Option<crate::context::MemoryModel> {
        memory_model(s, &self.primary_path, self.mmproj_path.as_deref(), &self.format, self.size_bytes.max(0) as u64, self.ctx_max).await
    }

    /// Ollama sampling defaults saved next to the model at download time.
    pub fn ollama_params(&self) -> Option<serde_json::Value> {
        let dir = Path::new(&self.primary_path).parent()?;
        let bytes = std::fs::read(dir.join("params.json")).ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

#[derive(Serialize)]
pub struct Model {
    #[serde(flatten)]
    row: ModelRow,
    loaded: bool,
    state: Option<&'static str>,
    error: Option<String>,
    /// Estimated f16 KV-cache bytes per context token (from GGUF attention metadata).
    kv_bytes_per_token: Option<u64>,
    /// Largest context that fits the GPU budget with this model's weights (None if unknown).
    max_ctx_fit: Option<i64>,
    /// GPU memory when loaded = `memory_base_bytes + memory_per_token_bytes × context`.
    memory_base_bytes: Option<u64>,
    memory_per_token_bytes: Option<f64>,
    /// The curve was measured by llama.cpp (vs. estimated from weights and KV size).
    memory_measured: bool,
    /// Seconds since the loaded instance was last used (0 while a request is in flight).
    idle_seconds: Option<u64>,
    /// In-flight requests holding the loaded instance.
    leases: usize,
}

const SELECT: &str = "SELECT id, source, repo, variant, display_name, primary_path, mmproj_path, size_bytes, quant, arch,
    ctx_max, has_vision, load_ctx, load_ngl, added_at, format, is_embedding, last_used_at FROM models";

pub async fn all_models(s: &AppState) -> ApiResult<Vec<ModelRow>> {
    Ok(sqlx::query_as::<_, ModelRow>(&format!("{SELECT} ORDER BY added_at ASC")).fetch_all(&s.db).await?)
}

pub async fn get_model(s: &AppState, id: &str) -> ApiResult<ModelRow> {
    sqlx::query_as::<_, ModelRow>(&format!("{SELECT} WHERE id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("model"))
}

/// KV-cache bytes per context token, read once from the GGUF header (or an MLX model directory's
/// `config.json`) and cached.
pub(crate) async fn kv_bytes_per_token(s: &AppState, path: &str) -> Option<u64> {
    if let Some(v) = s.kv_estimates.lock().unwrap().get(path) {
        return *v;
    }
    let p = std::path::PathBuf::from(path);
    let v = tokio::task::spawn_blocking(move || {
        if p.is_dir() {
            return crate::mlx::read_config(&p).and_then(|c| c.kv_bytes_per_token);
        }
        crate::gguf::read_file(&p).ok().and_then(|i| i.kv_bytes_per_token)
    })
    .await
    .ok()
    .flatten();
    s.kv_estimates.lock().unwrap().insert(path.to_string(), v);
    v
}

pub(crate) async fn memory_model(
    s: &AppState,
    path: &str,
    mmproj: Option<&str>,
    format: &str,
    weights: u64,
    ctx_max: Option<i64>,
) -> Option<crate::context::MemoryModel> {
    let kv = kv_bytes_per_token(s, path).await;
    let cache_dir = s.data_dir.join("cache");
    crate::context::memory_model(s.runtime.llama_server(), &cache_dir, path, mmproj, format, weights, kv, ctx_max).await
}

async fn with_state(s: &AppState, row: ModelRow) -> Model {
    let st = s.runtime.state_of(&row.id).await;
    let usage = s.runtime.usage_of(&row.id).await;
    let kv = kv_bytes_per_token(s, &row.primary_path).await;
    let mem = row.memory_model(s).await;
    Model {
        loaded: st.is_some(),
        state: st.as_ref().map(|(n, _)| *n),
        error: st.and_then(|(_, e)| e),
        max_ctx_fit: mem.map(|m| m.max_ctx(s.gpu_budget(), row.ctx_max)),
        memory_base_bytes: mem.map(|m| m.base as u64),
        memory_per_token_bytes: mem.map(|m| m.per_token),
        memory_measured: mem.is_some_and(|m| m.exact),
        kv_bytes_per_token: kv,
        idle_seconds: usage.map(|(idle, _)| idle),
        leases: usage.map_or(0, |(_, l)| l),
        row,
    }
}

pub async fn list(State(s): State<Shared>) -> ApiResult<Json<Vec<Model>>> {
    let mut out = Vec::new();
    for row in all_models(&s).await? {
        out.push(with_state(&s, row).await);
    }
    Ok(Json(out))
}

/// Speed and benchmark standing of a library model.
#[derive(Serialize)]
pub struct Insight {
    model_id: String,
    /// Median decode tokens/s of the model's latest chat replies.
    measured_tps: Option<f64>,
    measured_replies: u32,
    /// Decode tokens/s estimated from this Mac's memory bandwidth and the weights read per token.
    est_tps: Option<f64>,
    /// The repo the ranks belong to: the model's own, or the nearest one it derives from.
    ranked_as: Option<String>,
    ranks: Vec<crate::catalog::bench::BenchRank>,
}

/// Speeds and leaderboard ranks of every library model. Hub lookups (repo ancestry, configs,
/// leaderboards) are cached, so only the first call after a start waits on the network.
pub async fn insights(State(s): State<Shared>) -> ApiResult<Json<Vec<Insight>>> {
    use crate::catalog::{bench, params::name_params, shape, speed};
    use futures::StreamExt;

    let rows = all_models(&s).await?;
    let mut measured = crate::chat::measured_speeds(&s).await?;
    let state: &AppState = &s;
    // Ollama names are not Hugging Face repos.
    let repos: Vec<Option<String>> = rows.iter().map(|r| (r.source != "ollama").then(|| r.repo.clone())).collect();
    let lookups = futures::stream::iter(repos)
        .map(|repo| async move {
            match repo {
                Some(repo) => tokio::join!(shape::lineage(state, &repo), shape::base_facts(state, &repo)),
                None => (Vec::new(), (None, None)),
            }
        })
        .buffered(8)
        .collect::<Vec<_>>();
    let (boards, lookups) = tokio::join!(bench::boards(state), lookups);
    let out = rows
        .into_iter()
        .zip(lookups)
        .map(|(row, (lineage, (total, facts)))| {
            let shape = shape::resolve(None, name_params(&row.repo).total, total, facts);
            let est_tps = speed::variant_tps(row.size_bytes.max(0) as u64, &shape, &row.repo, &row.format, s.mem_bandwidth_gbps);
            let (ranked_as, ranks) = bench::standing(&boards, &lineage).map_or((None, Vec::new()), |(r, ranks)| (Some(r), ranks));
            let (measured_tps, measured_replies) = measured.remove(&row.id).map_or((None, 0), |(t, n)| (Some(t), n));
            Insight { model_id: row.id, measured_tps, measured_replies, est_tps, ranked_as, ranks }
        })
        .collect();
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct UpdateReq {
    display_name: Option<String>,
    load_ctx: Option<i64>,
    load_ngl: Option<i64>,
}

pub async fn update(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<UpdateReq>,
) -> ApiResult<Json<Model>> {
    let before = get_model(&s, &id).await?;
    if let Some(name) = &req.display_name {
        if name.trim().is_empty() {
            return Err(ApiError::bad_request("invalid_name", "display name cannot be empty"));
        }
    }
    let ctx = req.load_ctx.map(|c| c.clamp(512, before.ctx_max.unwrap_or(i64::MAX).max(512)));
    // Only growing the context can push the model past the GPU budget; shrinking is always allowed.
    if let Some(c) = ctx.filter(|c| *c > before.load_ctx) {
        let mem = before.memory_model(&s).await;
        crate::context::check_fits(mem, s.gpu_budget(), before.ctx_max, c)
            .map_err(|msg| ApiError::new(axum::http::StatusCode::UNPROCESSABLE_ENTITY, "context_too_large", msg))?;
    }
    let ngl = req.load_ngl.map(|n| n.clamp(0, 999));
    sqlx::query(
        "UPDATE models SET display_name = COALESCE(?, display_name), load_ctx = COALESCE(?, load_ctx),
         load_ngl = COALESCE(?, load_ngl) WHERE id = ?",
    )
    .bind(req.display_name.as_deref().map(str::trim))
    .bind(ctx)
    .bind(ngl)
    .bind(&id)
    .execute(&s.db)
    .await?;
    let after = get_model(&s, &id).await?;
    let reload = (after.load_ctx != before.load_ctx || after.load_ngl != before.load_ngl)
        && s.runtime.is_loaded(&id).await;
    if reload {
        s.runtime.unload(&s, &id).await;
        s.runtime.load(&s, &after.load_spec()).await?;
    }
    if after.display_name != before.display_name || after.load_ctx != before.load_ctx {
        crate::agents::spawn_sync(&s);
    }
    Ok(Json(with_state(&s, after).await))
}

/// Raises a GGUF chat model's context to the largest that fits the GPU budget (agent sessions want
/// long contexts). A loaded instance is unloaded; the next request reloads it lazily. MLX rows are
/// returned unchanged: mlx_lm.server takes no context flag.
pub async fn raise_ctx_to_fit(s: &Shared, id: &str) -> ApiResult<ModelRow> {
    let row = get_model(s, id).await?;
    if row.format != "gguf" || row.is_embedding {
        return Ok(row);
    }
    let Some(fit) = row.memory_model(s).await.map(|m| m.max_ctx(s.gpu_budget(), row.ctx_max)) else {
        return Ok(row);
    };
    if fit <= row.load_ctx {
        return Ok(row);
    }
    sqlx::query("UPDATE models SET load_ctx = ? WHERE id = ?").bind(fit).bind(id).execute(&s.db).await?;
    if s.runtime.is_loaded(id).await {
        s.runtime.unload(s, id).await;
    }
    get_model(s, id).await
}

pub async fn remove(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    let row = get_model(&s, &id).await?;
    s.runtime.unload(&s, &id).await;
    // MLX models are their directory; GGUF models live in their variant directory.
    let dir = if row.format == "mlx" { Some(Path::new(&row.primary_path)) } else { Path::new(&row.primary_path).parent() };
    if let Some(dir) = dir {
        remove_model_dir(&s, dir).await;
    }
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM models WHERE id = ?").bind(&id).execute(&mut *tx).await?;
    sqlx::query("UPDATE chats SET model_id = NULL WHERE model_id = ?").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    s.emit(Event::ModelRemoved { id });
    crate::agents::spawn_sync(&s);
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn load(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    let row = get_model(&s, &id).await?;
    s.runtime.load(&s, &row.load_spec()).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn unload(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    get_model(&s, &id).await?;
    s.runtime.unload(&s, &id).await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn runtime_list(State(s): State<Shared>) -> Json<Vec<RuntimeInfo>> {
    Json(s.runtime.list().await)
}

const GIB: u64 = 1024 * 1024 * 1024;
/// Free memory a load should leave for macOS and other apps.
const PREFLIGHT_HEADROOM: u64 = 4 * GIB;

/// Advisory memory check before a manual load (the load itself only enforces the GPU fit).
#[derive(Serialize)]
pub struct Preflight {
    /// `ok`, `tight` (little headroom or elevated pressure), `swap` (does not fit in free
    /// memory) or `too_large` (exceeds the GPU budget; the load would be refused).
    verdict: &'static str,
    message: String,
    need_bytes: Option<u64>,
    available_bytes: u64,
    /// Resident memory of the model the load would evict.
    freed_bytes: u64,
    swap_used_bytes: u64,
    pressure: u8,
    evicts: Option<String>,
    heavy_apps: Vec<crate::processes::AppUsage>,
}

fn gb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / GIB as f64)
}

fn verdict(need: Option<u64>, available: u64, freed: u64, pressure: u8) -> (&'static str, String) {
    let Some(need) = need else { return ("ok", "Memory need unknown.".into()) };
    let free = available + freed;
    if need > free {
        return (
            "swap",
            format!("Needs ~{} GB but only {} GB is free; macOS will swap and everything slows down.", gb(need), gb(free)),
        );
    }
    if free - need < PREFLIGHT_HEADROOM {
        return ("tight", "Leaves under 4 GB free for other apps.".into());
    }
    if pressure >= 2 {
        return ("tight", "Memory pressure is already elevated.".into());
    }
    ("ok", "Enough memory is free.".into())
}

pub async fn preflight(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Preflight>> {
    let row = get_model(&s, &id).await?;
    let latest = s.metrics.latest();
    let (available, swap_used, pressure) = match &latest {
        Some(l) => (l.mem_available_bytes, l.swap_used_bytes, l.pressure),
        None => {
            let shared = s.clone();
            let (a, sw) = tokio::task::spawn_blocking(move || {
                shared.metrics.with_system(|sm| {
                    sm.sys.refresh_memory();
                    (sm.sys.available_memory(), sm.sys.used_swap())
                })
            })
            .await
            .map_err(|e| ApiError::internal(format!("memory probe failed: {e}")))?;
            (a, sw, 0)
        }
    };
    let mut out = Preflight {
        verdict: "ok",
        message: "Already loaded.".into(),
        need_bytes: None,
        available_bytes: available,
        freed_bytes: 0,
        swap_used_bytes: swap_used,
        pressure,
        evicts: None,
        heavy_apps: Vec::new(),
    };
    if s.runtime.is_loaded(&id).await {
        return Ok(Json(out));
    }
    let mem = row.memory_model(&s).await;
    out.need_bytes = mem.map(|m| m.required(row.load_ctx));
    if row.format != "mlx" && !row.is_embedding {
        if let Err(msg) = crate::context::check_fits(mem, s.gpu_budget(), None, row.load_ctx) {
            out.verdict = "too_large";
            out.message = msg;
            return Ok(Json(out));
        }
    }
    out.evicts = s.runtime.eviction_victim(&id).await;
    out.freed_bytes = out
        .evicts
        .as_ref()
        .and_then(|v| latest.as_ref()?.models.iter().find(|m| &m.model_id == v).map(|m| m.rss_bytes))
        .unwrap_or(0);
    let (v, message) = verdict(out.need_bytes, available, out.freed_bytes, pressure);
    out.verdict = v;
    out.message = message;
    if matches!(v, "tight" | "swap") {
        out.heavy_apps = crate::processes::heavy_apps(&s).await;
    }
    Ok(Json(out))
}

/// OpenAI-style model slugs: lowercase display name, non-alphanumerics → `-`, deduplicated with `-2`, `-3`...
pub fn slugs(models: &[ModelRow]) -> Vec<(String, &ModelRow)> {
    let mut seen = std::collections::HashMap::<String, u32>::new();
    models
        .iter()
        .map(|m| {
            let mut base = String::new();
            for c in m.display_name.to_lowercase().chars() {
                if c.is_ascii_alphanumeric() {
                    base.push(c);
                } else if !base.ends_with('-') {
                    base.push('-');
                }
            }
            let base = base.trim_matches('-').to_string();
            let n = seen.entry(base.clone()).or_insert(0);
            *n += 1;
            let slug = if *n == 1 { base } else { format!("{base}-{n}") };
            (slug, m)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preflight_verdicts() {
        assert_eq!(verdict(None, 0, 0, 4), ("ok", "Memory need unknown.".into()));
        assert_eq!(verdict(Some(30 * GIB), 40 * GIB, 0, 1).0, "ok");
        let (v, msg) = verdict(Some(30 * GIB), 20 * GIB, 5 * GIB, 1);
        assert_eq!(v, "swap");
        assert_eq!(msg, "Needs ~30.0 GB but only 25.0 GB is free; macOS will swap and everything slows down.");
        // Evicting a model frees enough, but leaves under 4 GB.
        assert_eq!(verdict(Some(30 * GIB), 20 * GIB, 12 * GIB, 1), ("tight", "Leaves under 4 GB free for other apps.".into()));
        assert_eq!(verdict(Some(10 * GIB), 40 * GIB, 0, 2), ("tight", "Memory pressure is already elevated.".into()));
    }
}
