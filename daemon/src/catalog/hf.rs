//! Hugging Face Hub provider.

use serde::Deserialize;

use super::params::{name_params, plausible_total};
use super::quant::{group_variants, FileEntry};
use super::shape::{self, Shape};
use super::{
    get_json, mlx_view, scan, sort, speed, task, CatalogDetail, CatalogItem, Filters, Fit, SearchPage, SortOption, TaskOption,
    SCAN_PAGES,
};
use crate::error::ApiResult;
use crate::state::AppState;

const BASE: &str = "https://huggingface.co";
const PAGE_SIZE: usize = 30;

#[derive(Deserialize)]
struct HfModel {
    id: String,
    #[serde(default)]
    downloads: u64,
    likes: Option<u64>,
    #[serde(rename = "lastModified")]
    last_modified: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    gated: serde_json::Value,
    #[serde(rename = "cardData")]
    card_data: Option<serde_json::Value>,
    gguf: Option<HfGguf>,
    library_name: Option<String>,
    pipeline_tag: Option<String>,
    safetensors: Option<HfSafetensors>,
}

impl HfModel {
    fn is_mlx(&self) -> bool {
        self.library_name.as_deref() == Some("mlx") || self.tags.iter().any(|t| t == "mlx")
    }

    fn base_model(&self) -> Option<String> {
        let b = self.card_data.as_ref()?.get("base_model")?;
        b.as_str().map(String::from).or_else(|| b.get(0).and_then(|x| x.as_str()).map(String::from))
    }

    /// LoRA/adapter repos: the Hub tags them `base_model:adapter:<base>`. Adapter GGUFs carry no
    /// hyperparameters, so a reported context length means real model weights (mis-tagged merge).
    fn is_adapter(&self) -> bool {
        self.tags.iter().any(|t| t.starts_with("base_model:adapter:"))
            && self.gguf.as_ref().and_then(|g| g.context_length).is_none()
    }

    fn license(&self) -> Option<String> {
        self.card_data.as_ref()?.get("license").and_then(|l| match l {
            serde_json::Value::String(s) => Some(s.clone()),
            serde_json::Value::Array(a) => {
                Some(a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).filter(|s| !s.is_empty())
            }
            _ => None,
        })
    }
}

#[derive(Deserialize)]
struct HfGguf {
    architecture: Option<String>,
    context_length: Option<u64>,
    total: Option<u64>,
}

/// `safetensors` is `{ parameters: { dtype: count }, total }`; see [`shape::safetensors_total`].
type HfSafetensors = serde_json::Value;

#[derive(Deserialize)]
struct TreeEntry {
    #[serde(rename = "type")]
    kind: String,
    path: String,
    #[serde(default)]
    size: u64,
    lfs: Option<Lfs>,
}

#[derive(Deserialize)]
struct Lfs {
    oid: String,
}

/// `gated` is `false` or `"auto"`/`"manual"`.
fn is_gated(v: &serde_json::Value) -> bool {
    matches!(v.as_str(), Some("auto" | "manual"))
}

fn to_item(m: &HfModel, format: &'static str) -> CatalogItem {
    let (author, name) = m.id.split_once('/').unwrap_or(("", &m.id));
    let np = name_params(&m.id);
    let metadata = m.gguf.as_ref().and_then(|g| g.total).or_else(|| m.safetensors.as_ref().and_then(shape::safetensors_total));
    CatalogItem {
        source: "hf".into(),
        id: m.id.clone(),
        name: name.into(),
        author: author.into(),
        downloads: m.downloads,
        likes: m.likes,
        updated: m.last_modified.clone(),
        tags: m.tags.clone(),
        gated: is_gated(&m.gated),
        format,
        params: plausible_total(np.total, metadata),
        active_params: np.active,
        aux_params: 0,
        task: m.pipeline_tag.clone(),
        base_model: m.tags.iter().find_map(|t| t.strip_prefix("base_model:quantized:")).map(String::from),
        est_tps: None,
    }
}

/// The detail item's counts: from its base model, else from its own `config.json` (MLX repos).
async fn resolve_item(s: &AppState, mut item: CatalogItem, own_config: Option<&serde_json::Value>) -> CatalogItem {
    match shape::base_of(&item.tags) {
        Some(base) => {
            let resolved = shape::lookup(s, &base, &item).await;
            item.apply(resolved);
        }
        None => {
            if let Some(c) = own_config {
                item.apply(Shape::new(item.params, shape::config_facts(c)));
            }
        }
    }
    item
}

pub(crate) async fn authed(s: &AppState, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    match s.hf_token().await {
        Some(t) => req.bearer_auth(t),
        None => req,
    }
}

pub fn resolve_url(repo: &str, path: &str) -> String {
    format!("{BASE}/{repo}/resolve/main/{path}")
}

pub const SORTS: &[SortOption] = &[
    sort("downloads", "Most downloaded"),
    sort("trending", "Trending"),
    sort("likes", "Most liked"),
    sort("updated", "Recently updated"),
    sort("newest", "Newest"),
];

pub const TASKS: &[TaskOption] = &[
    task("text-generation", "Text Generation"),
    task("image-text-to-text", "Image-Text-to-Text"),
    task("feature-extraction", "Feature Extraction"),
    task("sentence-similarity", "Sentence Similarity"),
];
/// mlx_lm serves language models only.
pub const MLX_TASKS: &[TaskOption] = TASKS.split_at(2).0;
/// Pipeline tags kept when no task is picked: the task chips plus multimodal chat models (Gemma's
/// official GGUFs are `any-to-any`) whose text side llama.cpp runs.
const ANY_TASK: &[&str] = &[
    "text-generation",
    "image-text-to-text",
    "feature-extraction",
    "sentence-similarity",
    "any-to-any",
    "audio-text-to-text",
    "video-text-to-text",
    "text2text-generation",
];
const MLX_ANY_TASK: &[&str] = &["text-generation", "image-text-to-text", "any-to-any"];

/// Maps a shared sort id to the Hub API `sort` field (always descending).
fn sort_field(sort: &str) -> &'static str {
    match sort {
        "trending" => "trendingScore",
        "likes" => "likes",
        "updated" => "lastModified",
        "newest" => "createdAt",
        _ => "downloads",
    }
}

/// Hub API query for a filtered page. `filter=mlx` also covers speech, image and embedding
/// conversions; MLX searches without a task drop those in [`search`].
fn query_params(f: &Filters<'_>, page: u32) -> Vec<(&'static str, String)> {
    let mut params: Vec<(&'static str, String)> = vec![
        ("filter", if f.mlx { "mlx" } else { "gguf" }.into()),
        ("sort", sort_field(f.sort).into()),
        ("direction", "-1".into()),
        ("limit", PAGE_SIZE.to_string()),
        ("skip", (page as usize * PAGE_SIZE).to_string()),
    ];
    for e in ["downloads", "likes", "lastModified", "gated", "tags", "safetensors", "gguf", "pipeline_tag"] {
        params.push(("expand[]", e.into()));
    }
    if let Some(t) = f.task {
        params.push(("pipeline_tag", t.into()));
    }
    let range = match (f.params.min_b, f.params.max_b) {
        (Some(a), Some(b)) => Some(format!("min:{a}B,max:{b}B")),
        (Some(a), None) => Some(format!("min:{a}B")),
        (None, Some(b)) => Some(format!("min:0,max:{b}B")),
        (None, None) => None,
    };
    if let Some(r) = range {
        params.push(("num_parameters", r));
    }
    if !f.q.is_empty() {
        params.push(("search", f.q.into()));
    }
    if let Some(a) = f.author {
        params.push(("author", a.into()));
    }
    params
}

/// GGUF or MLX repos. The Hub filters by format, task and its own parameter counts; results are
/// then checked here against resolved counts (range, "fits"), and searches without a task keep
/// models this app can run (GGUF: also untagged repos). Local checks may scan a few pages.
pub async fn search(s: &AppState, f: &Filters<'_>, page: u32) -> ApiResult<SearchPage> {
    let format = if f.mlx { "mlx" } else { "gguf" };
    let any_task = f.task.is_none();
    let runnable = if f.mlx { MLX_ANY_TASK } else { ANY_TASK };
    let keep = |i: &mut CatalogItem| {
        let task_ok = !any_task
            || match i.task.as_deref() {
                Some(t) => runnable.contains(&t),
                None => !f.mlx,
            };
        let size_ok = i.params.is_none_or(|p| f.params.contains(p));
        let fits_ok =
            f.fits_budget.is_none_or(|b| speed::model_fit(&i.shape(), i.format, &i.id, b).is_none_or(|fit| fit != Fit::TooLarge));
        task_ok && size_ok && fits_ok
    };
    let local = any_task || f.params.is_set() || f.fits_budget.is_some();
    scan(page, Some(PAGE_SIZE), if local { SCAN_PAGES } else { 1 }, keep, move |p| async move {
        let req = authed(s, s.http.get(format!("{BASE}/api/models")).query(&query_params(f, p))).await;
        let models: Vec<HfModel> = get_json(req).await?;
        let mut items: Vec<CatalogItem> = models.iter().map(|m| to_item(m, format)).collect();
        shape::resolve_items(s, &mut items, |i| shape::base_of(&i.tags)).await;
        Ok(items)
    })
    .await
}

/// Repo detail. Repos without GGUF files that are tagged MLX (or `force_mlx`) get the MLX view.
pub async fn detail(s: &AppState, repo: &str, force_mlx: bool) -> ApiResult<CatalogDetail> {
    let info_req = authed(
        s,
        s.http.get(format!("{BASE}/api/models/{repo}")).query(&[
            ("expand[]", "gguf"),
            ("expand[]", "cardData"),
            ("expand[]", "gated"),
            ("expand[]", "downloads"),
            ("expand[]", "likes"),
            ("expand[]", "lastModified"),
            ("expand[]", "tags"),
            ("expand[]", "library_name"),
            ("expand[]", "safetensors"),
            ("expand[]", "pipeline_tag"),
        ]),
    )
    .await;
    let tree_req =
        authed(s, s.http.get(format!("{BASE}/api/models/{repo}/tree/main")).query(&[("recursive", "true")])).await;
    let (info, tree) = tokio::try_join!(get_json::<HfModel>(info_req), get_json::<Vec<TreeEntry>>(tree_req))?;

    let files: Vec<FileEntry> = tree
        .into_iter()
        .filter(|e| e.kind == "file")
        .map(|e| FileEntry { path: e.path, size: e.size, sha256: e.lfs.map(|l| l.oid) })
        .collect();
    let has_gguf = files.iter().any(|f| f.path.to_ascii_lowercase().ends_with(".gguf"));
    if force_mlx || (!has_gguf && info.is_mlx()) {
        return mlx_detail(s, repo, info, &files).await;
    }
    let grouped = group_variants(&files, |p| resolve_url(repo, p));

    Ok(CatalogDetail {
        item: resolve_item(s, to_item(&info, "gguf"), None).await,
        description: info.base_model().map(|b| format!("GGUF quantizations of {b}")),
        license: info.license(),
        ctx_max: info.gguf.as_ref().and_then(|g| g.context_length),
        arch: info.gguf.as_ref().and_then(|g| g.architecture.clone()),
        has_vision: grouped.mmproj.is_some(),
        variants: grouped.variants,
        recommended: None,
        format: "gguf",
        engine: None,
        unsupported: info.is_adapter().then(|| crate::gguf::ADAPTER_MESSAGE.to_string()),
    })
}

/// MLX view from the repo's `config.json`.
async fn mlx_detail(s: &AppState, repo: &str, info: HfModel, files: &[FileEntry]) -> ApiResult<CatalogDetail> {
    let config = if files.iter().any(|f| f.path == "config.json") {
        let req = authed(s, s.http.get(resolve_url(repo, "config.json"))).await;
        get_json::<serde_json::Value>(req).await.ok()
    } else {
        None
    };
    let item = resolve_item(s, to_item(&info, "mlx"), config.as_ref()).await;
    mlx_view(s, item, info.base_model(), info.license(), files, config, |p| resolve_url(repo, p)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::ParamRange;

    fn filters(mlx: bool, task: Option<&'static str>, min_b: Option<u32>, max_b: Option<u32>) -> Filters<'static> {
        Filters { q: "", author: None, sort: "downloads", mlx, task, params: ParamRange { min_b, max_b }, fits_budget: None }
    }

    fn get<'a>(p: &'a [(&'static str, String)], key: &str) -> Vec<&'a str> {
        p.iter().filter(|(k, _)| *k == key).map(|(_, v)| v.as_str()).collect()
    }

    #[test]
    fn num_parameters_forms() {
        let p = query_params(&filters(false, None, Some(6), Some(128)), 0);
        assert_eq!(get(&p, "num_parameters"), ["min:6B,max:128B"]);
        let p = query_params(&filters(false, None, Some(500), None), 0);
        assert_eq!(get(&p, "num_parameters"), ["min:500B"]);
        let p = query_params(&filters(false, None, None, Some(2)), 1);
        assert_eq!(get(&p, "num_parameters"), ["min:0,max:2B"]);
        assert_eq!(get(&p, "skip"), ["30"]);
        assert_eq!(get(&p, "filter"), ["gguf"]);
        assert!(get(&p, "pipeline_tag").is_empty());
    }

    #[test]
    fn mlx_task_sets_pipeline_tag() {
        let p = query_params(&filters(true, Some("image-text-to-text"), None, None), 0);
        assert_eq!(get(&p, "filter"), ["mlx"]);
        assert_eq!(get(&p, "pipeline_tag"), ["image-text-to-text"]);
        assert!(get(&p, "num_parameters").is_empty());
        assert!(get(&p, "expand[]").contains(&"safetensors"));
    }
}
