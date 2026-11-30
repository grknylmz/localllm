pub mod bench;
pub mod fit;
pub mod hf;
pub mod modelscope;
mod msgit;
pub mod ollama;
pub mod params;
pub mod quant;
pub mod shape;
pub mod speed;

use std::future::Future;

use axum::extract::{Query, State};
use axum::Json;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::state::{AppState, Shared};
use quant::FileEntry;

#[derive(Debug, Clone, Serialize)]
pub struct CatalogItem {
    pub source: String,
    pub id: String,
    pub name: String,
    pub author: String,
    pub downloads: u64,
    pub likes: Option<u64>,
    pub updated: Option<String>,
    pub tags: Vec<String>,
    pub gated: bool,
    /// Weight format the result is offered in: `gguf` or `mlx`.
    pub format: &'static str,
    /// Total parameter count.
    pub params: Option<u64>,
    /// MoE parameters read per token (from the base model's config, else the name).
    pub active_params: Option<u64>,
    /// Parameters in lookup tables kept in host memory (Engram n-grams, per-layer embeddings);
    /// included in `params`, but neither on the GPU nor read per token.
    pub aux_params: u64,
    /// Pipeline tag / ModelScope task name; `None` for Ollama.
    pub task: Option<String>,
    /// Repo this one quantizes (for benchmark lookup).
    pub base_model: Option<String>,
    /// Estimated decode tokens/s on this Mac; filled by `search`, never by providers.
    pub est_tps: Option<f64>,
}

impl CatalogItem {
    pub fn shape(&self) -> shape::Shape {
        shape::Shape { total: self.params, active: self.active_params, aux: self.aux_params }
    }

    /// Fills counts from a resolved shape, keeping what it doesn't know. An `A3B`-style active
    /// count in the name is the publisher's and wins over one derived from the config.
    pub fn apply(&mut self, s: shape::Shape) {
        self.params = s.total.or(self.params);
        self.active_params = self.active_params.or(s.active);
        self.aux_params = s.aux;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteFile {
    pub path: String,
    pub url: String,
    pub size: u64,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Fit {
    Fits,
    Tight,
    TooLarge,
}

#[derive(Debug, Clone, Serialize)]
pub struct Variant {
    pub key: String,
    pub quant: Option<String>,
    pub files: Vec<RemoteFile>,
    pub size_bytes: u64,
    /// GPU memory the variant needs at a modest context (weights on the GPU plus KV/compute headroom).
    pub required_bytes: u64,
    pub mmproj: Option<RemoteFile>,
    pub fit: Fit,
    /// Ollama default sampling params (from the params layer); not exposed in the catalog API.
    #[serde(skip)]
    pub params: Option<serde_json::Value>,
    /// Estimated decode tokens/s on this Mac.
    pub est_tps: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogDetail {
    pub item: CatalogItem,
    pub description: Option<String>,
    pub license: Option<String>,
    pub ctx_max: Option<u64>,
    pub arch: Option<String>,
    pub has_vision: bool,
    pub variants: Vec<Variant>,
    pub recommended: Option<String>,
    /// `gguf` (llama-server) or `mlx` (one variant with all repo files).
    pub format: &'static str,
    /// MLX server that would run it: `mlx_lm` or `mlx_vlm`; `None` for GGUF.
    pub engine: Option<&'static str>,
    /// Why this model cannot be downloaded and run (e.g. an architecture no MLX engine can load).
    pub unsupported: Option<String>,
}

#[derive(Deserialize)]
pub struct SearchQuery {
    source: String,
    #[serde(default)]
    q: String,
    author: Option<String>,
    sort: Option<String>,
    #[serde(default)]
    page: u32,
    /// `mlx` searches MLX repos (Hugging Face and ModelScope), `any` both runtimes; default GGUF.
    format: Option<String>,
    /// One of the source's `task_options`.
    task: Option<String>,
    /// Parameter range in billions, inclusive.
    params_min: Option<u32>,
    params_max: Option<u32>,
    /// Only models that fit this Mac's GPU budget at a usable quantization.
    #[serde(default)]
    fits: bool,
}

/// A provider-supported result ordering. `id` is shared across providers where the meaning matches.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SortOption {
    pub id: &'static str,
    pub label: &'static str,
}

pub const fn sort(id: &'static str, label: &'static str) -> SortOption {
    SortOption { id, label }
}

/// A task filter a provider supports, limited to tasks this app can run.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct TaskOption {
    pub id: &'static str,
    pub label: &'static str,
}

pub const fn task(id: &'static str, label: &'static str) -> TaskOption {
    TaskOption { id, label }
}

/// Task filters per source and runtime; empty for unknown combinations.
pub fn task_options(source: &str, mlx: bool) -> &'static [TaskOption] {
    match (source, mlx) {
        ("hf", false) => hf::TASKS,
        ("hf", true) => hf::MLX_TASKS,
        ("ollama", false) => ollama::TASKS,
        ("modelscope", false) => modelscope::TASKS,
        ("modelscope", true) => modelscope::MLX_TASKS,
        _ => &[],
    }
}

/// Inclusive parameter range in billions; unset bounds are open.
#[derive(Debug, Clone, Copy, Default)]
pub struct ParamRange {
    pub min_b: Option<u32>,
    pub max_b: Option<u32>,
}

impl ParamRange {
    pub fn is_set(&self) -> bool {
        self.min_b.is_some() || self.max_b.is_some()
    }

    pub fn contains(&self, n: u64) -> bool {
        const B: u64 = 1_000_000_000;
        self.min_b.is_none_or(|m| n >= m as u64 * B) && self.max_b.is_none_or(|m| n <= m as u64 * B)
    }
}

/// Validated search filters passed to the providers.
pub struct Filters<'a> {
    pub q: &'a str,
    pub author: Option<&'a str>,
    pub sort: &'static str,
    pub mlx: bool,
    pub task: Option<&'static str>,
    pub params: ParamRange,
    /// GPU budget when only models that fit it are wanted.
    pub fits_budget: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct SearchPage {
    pub items: Vec<CatalogItem>,
    /// Upstream page to request next; `None` when the source is exhausted.
    pub next_page: Option<u32>,
}

/// Upstream pages scanned per request when filtering locally.
pub const SCAN_PAGES: u32 = 5;
/// Kept items that end a local-filter scan early.
pub const SCAN_TARGET: usize = 12;

/// Fetches upstream pages from `start`, keeping items `keep` accepts (it may trim them), until
/// `SCAN_TARGET` items are kept, `max_pages` are scanned or the source runs out. A page shorter than
/// `page_size` (or empty) means the source is exhausted.
pub async fn scan<F, Fut>(
    start: u32,
    page_size: Option<usize>,
    max_pages: u32,
    keep: impl Fn(&mut CatalogItem) -> bool,
    mut fetch: F,
) -> ApiResult<SearchPage>
where
    F: FnMut(u32) -> Fut,
    Fut: Future<Output = ApiResult<Vec<CatalogItem>>>,
{
    let mut items = Vec::new();
    let mut p = start;
    loop {
        let batch = fetch(p).await?;
        let n = batch.len();
        items.extend(batch.into_iter().filter_map(|mut i| keep(&mut i).then_some(i)));
        if n == 0 || page_size.is_some_and(|size| n < size) {
            return Ok(SearchPage { items, next_page: None });
        }
        if items.len() >= SCAN_TARGET || p - start + 1 >= max_pages {
            return Ok(SearchPage { items, next_page: Some(p + 1) });
        }
        p += 1;
    }
}

/// Sort options per source; the first entry is the default.
pub fn sort_options(source: &str) -> Option<&'static [SortOption]> {
    Some(match source {
        "hf" => hf::SORTS,
        "ollama" => ollama::SORTS,
        "modelscope" => modelscope::SORTS,
        _ => return None,
    })
}

pub async fn sorts() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "hf": hf::SORTS, "ollama": ollama::SORTS, "modelscope": modelscope::SORTS }))
}

/// Filter options per source and runtime, benchmarks, and the hardware facts the sidebar shows.
pub async fn filters(State(s): State<Shared>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "tasks": {
            "hf": { "gguf": hf::TASKS, "mlx": hf::MLX_TASKS },
            "ollama": { "gguf": ollama::TASKS },
            "modelscope": { "gguf": modelscope::TASKS, "mlx": modelscope::MLX_TASKS },
        },
        "runtimes": { "hf": ["gguf", "mlx"], "ollama": ["gguf"], "modelscope": ["gguf", "mlx"] },
        "benchmarks": bench::BENCHMARKS,
        "fits_max_params": speed::fits_max_params(s.gpu_budget()),
        "memory_bandwidth_gbps": s.mem_bandwidth_gbps,
    }))
}

#[derive(Deserialize)]
pub struct DetailQuery {
    source: String,
    id: String,
    /// `mlx` forces the MLX view of a repo; otherwise detected from its files and tags.
    format: Option<String>,
}

/// `format=any` pages both runtimes at once: `page` packs the GGUF cursor in the high 16 bits and
/// the MLX cursor in the low 16 bits; [`ANY_DONE`] marks a runtime with nothing more to give.
const ANY_DONE: u32 = 0xFFFF;

async fn search_source(s: &AppState, source: &str, f: &Filters<'_>, page: u32) -> ApiResult<SearchPage> {
    match source {
        "hf" => hf::search(s, f, page).await,
        "ollama" => ollama::search(s, f, page).await,
        _ => modelscope::search(s, f, page).await,
    }
}

/// Merges two result lists that are each in `sort` order (alternating when the sort has no
/// comparable field), dropping repeats of a repo id.
fn merge(a: Vec<CatalogItem>, b: Vec<CatalogItem>, sort: &str) -> Vec<CatalogItem> {
    let first = |x: &CatalogItem, y: &CatalogItem, turn_a: bool| match sort {
        "downloads" => x.downloads >= y.downloads,
        "likes" => x.likes.unwrap_or(0) >= y.likes.unwrap_or(0),
        "updated" => x.updated >= y.updated,
        _ => turn_a,
    };
    let (mut a, mut b) = (a.into_iter().peekable(), b.into_iter().peekable());
    let mut out: Vec<CatalogItem> = Vec::new();
    let mut turn_a = true;
    loop {
        let next = match (a.peek(), b.peek()) {
            (Some(x), Some(y)) => {
                if first(x, y, turn_a) {
                    a.next()
                } else {
                    b.next()
                }
            }
            (Some(_), None) => a.next(),
            (None, Some(_)) => b.next(),
            (None, None) => break,
        };
        turn_a = !turn_a;
        if let Some(item) = next.filter(|i| !out.iter().any(|o| o.id == i.id)) {
            out.push(item);
        }
    }
    out
}

pub async fn search(State(s): State<Shared>, Query(q): Query<SearchQuery>) -> ApiResult<Json<SearchPage>> {
    let author = q.author.as_deref().filter(|a| !a.is_empty() && *a != "all" && *a != "any");
    let mlx_ok = q.source == "hf" || q.source == "modelscope";
    let runtimes: &[bool] = match q.format.as_deref().filter(|f| !f.is_empty()) {
        None | Some("gguf") => &[false],
        Some("mlx") if mlx_ok => &[true],
        Some("mlx") => {
            return Err(ApiError::bad_request("bad_format", "MLX models are only available from Hugging Face and ModelScope"))
        }
        Some("any") if mlx_ok => &[false, true],
        // Ollama only has GGUF.
        Some("any") => &[false],
        Some(f) => return Err(ApiError::bad_request("bad_format", format!("unknown format '{f}'; use gguf, mlx or any"))),
    };
    let packed = runtimes.len() == 2;
    let options = sort_options(&q.source)
        .ok_or_else(|| ApiError::bad_request("bad_source", format!("unknown source '{}'", q.source)))?;
    let sort = match q.sort.as_deref().filter(|s| !s.is_empty()) {
        None => options[0].id,
        Some(id) => options.iter().find(|o| o.id == id).map(|o| o.id).ok_or_else(|| {
            let valid: Vec<&str> = options.iter().map(|o| o.id).collect();
            ApiError::bad_request("bad_sort", format!("'{id}' is not a valid sort for {}; use one of {}", q.source, valid.join(", ")))
        })?,
    };
    // A task narrows the search to the runtimes that offer it; no task means any runnable model.
    let requested = q.task.as_deref().filter(|t| !t.is_empty() && *t != "any");
    let plans: Vec<(bool, Option<&'static str>)> = runtimes
        .iter()
        .filter_map(|&mlx| match requested {
            None => Some((mlx, None)),
            Some(t) => task_options(&q.source, mlx).iter().find(|o| o.id == t).map(|o| (mlx, Some(o.id))),
        })
        .collect();
    if let (Some(t), true) = (requested, plans.is_empty()) {
        let mut valid: Vec<&str> = runtimes.iter().flat_map(|&mlx| task_options(&q.source, mlx).iter().map(|o| o.id)).collect();
        valid.sort_unstable();
        valid.dedup();
        return Err(ApiError::bad_request("bad_task", format!("'{t}' is not a task filter for {}; use one of {}", q.source, valid.join(", "))));
    }
    let mut params = ParamRange { min_b: q.params_min, max_b: q.params_max };
    if let (Some(a), Some(b)) = (params.min_b, params.max_b) {
        if a > b {
            return Err(ApiError::bad_request("bad_params", "params_min must not exceed params_max"));
        }
    }
    // "Fits my Mac" bounds the total count at the most a usable quant can hold (providers that
    // filter by size use it); items with known counts are then checked exactly.
    let fits_budget = q.fits.then(|| s.gpu_budget());
    if let Some(cap) = fits_budget.and_then(speed::fits_max_params) {
        let cap_b = cap.div_ceil(1_000_000_000) as u32;
        params.max_b = Some(params.max_b.map_or(cap_b, |m| m.min(cap_b)));
    }
    let filters = |mlx: bool, task| Filters { q: &q.q, author, sort, mlx, task, params, fits_budget };

    let mut page = if packed {
        let cursors = [q.page >> 16, q.page & ANY_DONE];
        let run = |mlx: bool| {
            let cursor = cursors[mlx as usize];
            let plan = plans.iter().find(|(m, _)| *m == mlx).filter(|_| cursor != ANY_DONE);
            let f = plan.map(|&(mlx, task)| filters(mlx, task));
            let s = &s;
            let source = q.source.as_str();
            async move {
                match f {
                    Some(f) => search_source(s, source, &f, cursor).await.map(Some),
                    None => Ok(None),
                }
            }
        };
        let (gguf, mlx) = tokio::join!(run(false), run(true));
        let (gguf, mlx) = (gguf?, mlx?);
        let next = |p: &Option<SearchPage>| p.as_ref().and_then(|p| p.next_page).map_or(ANY_DONE, |n| n.min(ANY_DONE - 1));
        let (ng, nm) = (next(&gguf), next(&mlx));
        SearchPage {
            items: merge(gguf.map(|p| p.items).unwrap_or_default(), mlx.map(|p| p.items).unwrap_or_default(), sort),
            next_page: (ng != ANY_DONE || nm != ANY_DONE).then_some(ng << 16 | nm),
        }
    } else {
        let &(mlx, task) = plans.first().expect("one runtime, checked above");
        search_source(&s, &q.source, &filters(mlx, task), q.page).await?
    };
    for item in &mut page.items {
        item.est_tps = speed::item_tps(item, s.mem_bandwidth_gbps);
    }
    Ok(Json(page))
}

pub async fn detail(State(s): State<Shared>, Query(q): Query<DetailQuery>) -> ApiResult<Json<CatalogDetail>> {
    Ok(Json(resolve_detail(&s, &q.source, &q.id, q.format.as_deref() == Some("mlx")).await?))
}

/// Fetches a model's detail from its source, with fit badges and recommendation filled in.
pub async fn resolve_detail(s: &AppState, source: &str, id: &str, force_mlx: bool) -> ApiResult<CatalogDetail> {
    let mut d = match source {
        "hf" => hf::detail(s, id, force_mlx).await?,
        "ollama" => ollama::detail(s, id).await?,
        "modelscope" => modelscope::detail(s, id, force_mlx).await?,
        other => return Err(ApiError::bad_request("bad_source", format!("unknown source '{other}'"))),
    };
    let budget = s.gpu_budget();
    let shape = d.item.shape();
    for v in &mut d.variants {
        fit::assess(v, &shape, budget);
        v.est_tps = speed::variant_tps(v.size_bytes, &shape, &format!("{}:{}", d.item.id, v.key), d.format, s.mem_bandwidth_gbps);
    }
    d.recommended = fit::recommend(&d.variants, budget);
    Ok(d)
}

/// The MLX view of a repo: one variant with every file the MLX engines need; architecture,
/// context and quantization from `config.json`; the engine that would run it.
pub(crate) async fn mlx_view(
    s: &AppState,
    item: CatalogItem,
    base_model: Option<String>,
    license: Option<String>,
    files: &[FileEntry],
    config: Option<serde_json::Value>,
    url: impl Fn(&str) -> String,
) -> ApiResult<CatalogDetail> {
    let cfg = config.as_ref().map(crate::mlx::parse_config).unwrap_or_default();
    let variant = crate::mlx::variant(files, &cfg, url);
    // The installed engines know which architectures they can load; without them the check waits for install.
    let plan = match variant {
        Some(_) => Some(crate::mlx::plan(s, &cfg).await?),
        None => None,
    };
    let kind = plan.as_ref().map(|p| p.kind);
    let unsupported = plan.as_ref().and_then(|p| p.unsupported.clone());
    let mut description = base_model.map(|b| format!("MLX conversion of {b}"));
    if let Some(note) = plan.as_ref().and_then(|p| p.note.clone()) {
        description = Some(match description {
            Some(d) => format!("{d}\n{note}"),
            None => note,
        });
    }

    Ok(CatalogDetail {
        item,
        description,
        license,
        ctx_max: cfg.ctx_max,
        arch: cfg.model_type.clone(),
        has_vision: cfg.vision && kind == Some(crate::mlx::Kind::Vlm),
        variants: variant.into_iter().collect(),
        recommended: None,
        format: "mlx",
        engine: kind.map(crate::mlx::Kind::name),
        unsupported,
    })
}

/// Sends a request and returns the response if it is 2xx, otherwise a 502 `upstream_error`, or a
/// 429 `rate_limited` with the source's retry delay.
pub async fn send_ok(req: reqwest::RequestBuilder) -> ApiResult<reqwest::Response> {
    let resp = req.send().await?;
    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let host = resp.url().host_str().unwrap_or("The model source").to_string();
        let retry = resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
        let when = retry.map_or("shortly".to_string(), |s| format!("in {s}s"));
        let hint = if host.ends_with("huggingface.co") { " A Hugging Face token (Settings) raises the limit." } else { "" };
        return Err(ApiError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            format!("{host} is rate-limiting requests from this network; try again {when}.{hint}"),
        ));
    }
    if !status.is_success() {
        let url = resp.url().to_string();
        let body = resp.text().await.unwrap_or_default();
        let snippet: String = body.chars().take(300).collect();
        return Err(ApiError::upstream(format!("{url} returned {status}: {snippet}")));
    }
    Ok(resp)
}

pub async fn get_json<T: DeserializeOwned>(req: reqwest::RequestBuilder) -> ApiResult<T> {
    let resp = send_ok(req).await?;
    let url = resp.url().to_string();
    let bytes = resp.bytes().await?;
    serde_json::from_slice(&bytes).map_err(|e| ApiError::upstream(format!("unexpected response from {url}: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str) -> CatalogItem {
        CatalogItem {
            source: "hf".into(),
            id: id.into(),
            name: id.into(),
            author: String::new(),
            downloads: 0,
            likes: None,
            updated: None,
            tags: vec![],
            gated: false,
            format: "gguf",
            params: None,
            active_params: None,
            aux_params: 0,
            task: None,
            base_model: None,
            est_tps: None,
        }
    }

    /// Fake upstream: `pages[p]` items named `p-i`, empty past the end.
    async fn run(pages: &[usize], page_size: Option<usize>, max_pages: u32, keep: impl Fn(&mut CatalogItem) -> bool) -> SearchPage {
        let pages = pages.to_vec();
        scan(0, page_size, max_pages, keep, |p| {
            let n = pages.get(p as usize).copied().unwrap_or(0);
            async move { Ok((0..n).map(|i| item(&format!("{p}-{i}"))).collect()) }
        })
        .await
        .unwrap()
    }

    #[test]
    fn merge_keeps_sort_order_and_drops_repeats() {
        let dl = |id: &str, d: u64, mlx: bool| CatalogItem { downloads: d, format: if mlx { "mlx" } else { "gguf" }, ..item(id) };
        let ids = |v: Vec<CatalogItem>| v.into_iter().map(|i| format!("{}:{}", i.format, i.id)).collect::<Vec<_>>();
        let a = vec![dl("a", 90, false), dl("b", 40, false), dl("same", 10, false)];
        let b = vec![dl("x", 70, true), dl("same", 30, true), dl("y", 5, true)];
        assert_eq!(ids(merge(a.clone(), b.clone(), "downloads")), ["gguf:a", "mlx:x", "gguf:b", "mlx:same", "mlx:y"]);
        // No comparable field: alternate.
        assert_eq!(ids(merge(a, b, "trending")), ["gguf:a", "mlx:x", "gguf:b", "mlx:same", "mlx:y"]);
        assert_eq!(ids(merge(vec![], vec![dl("z", 1, true)], "downloads")), ["mlx:z"]);
    }

    #[tokio::test]
    async fn scan_stops_when_exhausted() {
        let r = run(&[3], None, 5, |_| false).await;
        assert_eq!((r.items.len(), r.next_page), (0, None), "empty page ends the source");
        let r = run(&[30, 7], Some(30), 5, |i| i.id.ends_with("-0")).await;
        assert_eq!((r.items.len(), r.next_page), (2, None), "short page ends the source");
    }

    #[tokio::test]
    async fn scan_caps_pages_and_counts_kept() {
        let every_tenth = |i: &mut CatalogItem| i.id.ends_with("-0");
        let r = run(&[10; 9], Some(10), 3, every_tenth).await;
        assert_eq!((r.items.len(), r.next_page), (3, Some(3)), "page cap");
        let r = run(&[30; 3], Some(30), 1, |_| true).await;
        assert_eq!((r.items.len(), r.next_page), (30, Some(1)), "single page");
        let r = run(&[10; 9], Some(10), 5, |i| i.id.ends_with('0') || i.id.ends_with('1') || i.id.ends_with('2')).await;
        assert_eq!((r.items.len(), r.next_page), (12, Some(4)), "stops at SCAN_TARGET");
        assert!(ParamRange { min_b: Some(6), max_b: Some(12) }.contains(12_000_000_000));
        assert!(!ParamRange { min_b: Some(6), max_b: None }.contains(5_999_999_999));
    }
}
