//! ModelScope provider.

use std::time::Duration;

use axum::http::{header, StatusCode};
use serde::Deserialize;

use super::params::{name_params, plausible_total};
use super::quant::{group_variants, FileEntry};
use super::shape;
use super::{
    get_json, mlx_view, scan, sort, speed, task, CatalogDetail, CatalogItem, Filters, Fit, SearchPage, SortOption, TaskOption,
    Variant, SCAN_PAGES,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

const BASE: &str = "https://modelscope.cn";
const RATE_LIMIT_CODE: i64 = 10013201001;
const PAGE_SIZE: usize = 30;

/// Sends a ModelScope API request, retrying once after 2s when rate limited.
async fn ms_json(build: impl Fn() -> reqwest::RequestBuilder) -> ApiResult<serde_json::Value> {
    for attempt in 0..2 {
        let resp = build().send().await?;
        let status = resp.status();
        let url = resp.url().to_string();
        let body = resp.bytes().await?;
        let json: Option<serde_json::Value> = serde_json::from_slice(&body).ok();
        let rate_limited = json.as_ref().and_then(|j| j.get("Code")).and_then(|c| c.as_i64()) == Some(RATE_LIMIT_CODE)
            || status == StatusCode::TOO_MANY_REQUESTS;
        if rate_limited {
            if attempt == 0 {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "ModelScope is rate limiting requests; try again shortly"));
        }
        if !status.is_success() {
            let snippet: String = String::from_utf8_lossy(&body).chars().take(300).collect();
            return Err(ApiError::upstream(format!("{url} returned {status}: {snippet}")));
        }
        return json.ok_or_else(|| ApiError::upstream(format!("{url} returned invalid JSON")));
    }
    unreachable!()
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MsModel {
    path: String,
    name: String,
    #[serde(default)]
    downloads: u64,
    #[serde(default)]
    tags: Option<Vec<String>>,
    #[serde(default)]
    stars: Option<serde_json::Value>,
    #[serde(default)]
    last_updated_time: Option<serde_json::Value>,
    #[serde(default)]
    model_infos: Option<serde_json::Value>,
    #[serde(default)]
    base_model: Option<Vec<String>>,
    #[serde(default)]
    base_model_relation: Option<String>,
    #[serde(default)]
    tasks: Option<Vec<MsTask>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MsTask {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MsFile {
    path: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(rename = "Type", default)]
    kind: String,
}

/// A parameter count that may arrive as a number or a numeric string.
fn as_count(v: &serde_json::Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).filter(|n| *n > 0)
}

/// The GGUF count, else the safetensors count unless it is packed (quantized weights stored as
/// `U32`); the size in the name wins when the metadata contradicts it or is missing.
fn model_params(name: &str, infos: Option<&serde_json::Value>) -> Option<u64> {
    let metadata = infos.and_then(|infos| {
        infos.pointer("/gguf/model_size").and_then(as_count).or_else(|| {
            let packed = infos.pointer("/safetensor/tensor_type").is_some_and(|t| t.to_string().contains("U32"));
            infos.pointer("/safetensor/model_size").and_then(as_count).filter(|_| !packed)
        })
    });
    plausible_total(name_params(name).total, metadata)
}

fn to_item(m: MsModel, format: &'static str) -> CatalogItem {
    let params = model_params(&m.name, m.model_infos.as_ref());
    let task = m.tasks.unwrap_or_default().into_iter().map(|t| t.name).find(|n| !n.is_empty());
    let base_model = if m.base_model_relation.as_deref() == Some("quantized") {
        m.base_model.and_then(|b| b.into_iter().next())
    } else {
        None
    };
    CatalogItem {
        source: "modelscope".into(),
        id: format!("{}/{}", m.path, m.name),
        active_params: name_params(&m.name).active,
        name: m.name,
        author: m.path,
        downloads: m.downloads,
        likes: m.stars.as_ref().and_then(serde_json::Value::as_u64),
        updated: m
            .last_updated_time
            .as_ref()
            .and_then(serde_json::Value::as_i64)
            .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
            .map(|d| d.to_rfc3339()),
        tags: m.tags.unwrap_or_default(),
        gated: false,
        format,
        params,
        aux_params: 0,
        task,
        base_model,
        est_tps: None,
    }
}

pub fn resolve_url(id: &str, path: &str) -> String {
    format!("{BASE}/models/{id}/resolve/master/{path}")
}

pub const SORTS: &[SortOption] = &[
    sort("recommended", "Recommended"),
    sort("downloads", "Most downloaded"),
    sort("likes", "Most liked"),
    sort("updated", "Recently updated"),
];

pub const TASKS: &[TaskOption] = &[
    task("text-generation", "Text Generation"),
    task("image-text-to-text", "Image-Text-to-Text"),
    task("feature-extraction", "Feature Extraction"),
    task("sentence-embedding", "Sentence Embedding"),
];
/// mlx_lm serves language models only.
pub const MLX_TASKS: &[TaskOption] = TASKS.split_at(2).0;

/// Maps a shared sort id to the dolphin search API's `SortBy`.
fn sort_by(sort: &str) -> &'static str {
    match sort {
        "downloads" => "DownloadsCount",
        "likes" => "StarsCount",
        "updated" => "GmtModified",
        _ => "Default",
    }
}

/// Dolphin search body: library (`gguf`/`mlx`) and task criteria.
fn search_body(f: &Filters<'_>, page: u32) -> serde_json::Value {
    let criterion = |category: &str, value: &str| {
        serde_json::json!({ "category": category, "predicate": "contains", "values": [value], "sub_values": [] })
    };
    let mut criteria = vec![criterion("libraries", if f.mlx { "mlx" } else { "gguf" })];
    if let Some(t) = f.task {
        criteria.push(criterion("tasks", t));
    }
    serde_json::json!({
        "PageSize": PAGE_SIZE,
        "PageNumber": page + 1,
        "SortBy": sort_by(f.sort),
        "Target": "",
        "SingleCriterion": [],
        "Criterion": criteria,
        "Name": f.q,
    })
}

/// ModelScope has no parameter criterion, so a parameter range scans several pages and filters
/// here; so do searches without a task, which keep models this app can run (and untagged repos).
pub async fn search(s: &AppState, f: &Filters<'_>, page: u32) -> ApiResult<SearchPage> {
    let format = if f.mlx { "mlx" } else { "gguf" };
    let range = f.params;
    let any_task = f.task.is_none();
    let runnable = if f.mlx { MLX_TASKS } else { TASKS };
    let local = range.is_set() || any_task || f.fits_budget.is_some();
    let max_pages = if local { SCAN_PAGES } else { 1 };
    let keep = |i: &mut CatalogItem| {
        (!range.is_set() || i.params.is_some_and(|p| range.contains(p)))
            && (!any_task || i.task.as_deref().is_none_or(|t| runnable.iter().any(|o| o.id == t)))
            && f.fits_budget.is_none_or(|b| speed::model_fit(&i.shape(), i.format, &i.id, b).is_none_or(|fit| fit != Fit::TooLarge))
    };
    scan(page, Some(PAGE_SIZE), max_pages, keep, move |p| async move {
        let body = search_body(f, p);
        let json = ms_json(|| s.http.put(format!("{BASE}/api/v1/dolphin/models")).json(&body)).await?;
        let models = json.pointer("/Data/Model/Models").cloned().unwrap_or(serde_json::Value::Array(vec![]));
        let models: Vec<MsModel> = serde_json::from_value(models)
            .map_err(|e| ApiError::upstream(format!("unexpected ModelScope search response: {e}")))?;
        let mut items: Vec<CatalogItem> = models.into_iter().map(|m| to_item(m, format)).collect();
        // ModelScope mirrors Hugging Face repo ids for the base models it quantizes.
        shape::resolve_items(s, &mut items, |i| i.base_model.clone()).await;
        Ok(items)
    })
    .await
}

/// File list via the REST endpoint (heavily rate-limited for anonymous clients).
async fn list_files_api(s: &AppState, id: &str) -> ApiResult<Vec<FileEntry>> {
    let json = ms_json(|| {
        s.http
            .get(format!("{BASE}/api/v1/models/{id}/repo/files"))
            .query(&[("Revision", "master"), ("Recursive", "true")])
    })
    .await?;
    let files = json.pointer("/Data/Files").cloned().unwrap_or(serde_json::Value::Array(vec![]));
    let files: Vec<MsFile> =
        serde_json::from_value(files).map_err(|e| ApiError::upstream(format!("unexpected ModelScope files response: {e}")))?;
    Ok(files
        .into_iter()
        .filter(|f| f.kind != "tree")
        .map(|f| FileEntry { path: f.path, size: f.size, sha256: f.sha256.filter(|h| h.len() == 64) })
        .collect())
}

/// Repo metadata (download count, license, architecture); failures are non-fatal.
async fn model_info(s: &AppState, id: &str) -> Option<serde_json::Value> {
    let resp = s.http.get(format!("{BASE}/api/v1/models/{id}")).send().await.ok()?;
    let json: serde_json::Value = resp.json().await.ok()?;
    json.get("Data").cloned().filter(|d| d.is_object())
}

/// Repo detail. Repos without GGUF files whose libraries include MLX (or `force_mlx`) get the MLX view.
pub async fn detail(s: &AppState, id: &str, force_mlx: bool) -> ApiResult<CatalogDetail> {
    // Git smart HTTP is not rate-limited; fall back to the REST listing if it fails.
    let (files, info) = tokio::join!(super::msgit::list_files(&s.http, id), model_info(s, id));
    let entries = match files {
        Ok(f) => f,
        Err(e) => {
            tracing::warn!(model = id, "ModelScope git listing failed, trying REST API: {e}");
            list_files_api(s, id).await?
        }
    };
    let (author, name) = id.split_once('/').unwrap_or(("", id));
    let info = info.unwrap_or_default();
    let str_at = |ptr: &str| info.pointer(ptr).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    let has_gguf = entries.iter().any(|f| f.path.to_ascii_lowercase().ends_with(".gguf"));
    let tagged_mlx = info
        .get("Libraries")
        .and_then(|l| l.as_array())
        .is_some_and(|l| l.iter().any(|x| x.as_str().is_some_and(|s| s.eq_ignore_ascii_case("mlx"))));
    let is_mlx = force_mlx || (!has_gguf && tagged_mlx);
    let base_model = str_at("/BaseModel/0");
    let quantized_from = base_model.clone().filter(|_| str_at("/BaseModelRelation").as_deref() == Some("quantized"));
    let mut item = CatalogItem {
        source: "modelscope".into(),
        id: id.into(),
        name: name.into(),
        author: author.into(),
        downloads: info.get("Downloads").and_then(|v| v.as_u64()).unwrap_or(0),
        likes: info.get("Stars").and_then(|v| v.as_u64()),
        updated: None,
        tags: info
            .get("Tags")
            .and_then(|t| t.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default(),
        gated: false,
        format: if is_mlx { "mlx" } else { "gguf" },
        params: model_params(id, info.get("ModelInfos")),
        active_params: name_params(id).active,
        aux_params: 0,
        task: None,
        base_model: quantized_from.clone(),
        est_tps: None,
    };
    if let Some(base) = quantized_from {
        let resolved = shape::lookup(s, &base, &item).await;
        item.apply(resolved);
    }
    if is_mlx {
        let config = if entries.iter().any(|f| f.path == "config.json") {
            get_json::<serde_json::Value>(s.http.get(resolve_url(id, "config.json"))).await.ok()
        } else {
            None
        };
        if let (None, Some(c)) = (&item.base_model, &config) {
            item.apply(shape::Shape::new(item.params, shape::config_facts(c)));
        }
        return mlx_view(s, item, base_model, str_at("/License"), &entries, config, |p| resolve_url(id, p)).await;
    }
    let grouped = group_variants(&entries, |p| resolve_url(id, p));
    let ctx_max = probe_ctx(s, &grouped.variants).await;
    Ok(CatalogDetail {
        item,
        description: str_at("/Description"),
        license: str_at("/License"),
        ctx_max,
        arch: str_at("/ModelInfos/gguf/architecture"),
        has_vision: grouped.mmproj.is_some(),
        variants: grouped.variants,
        recommended: None,
        format: "gguf",
        engine: None,
        unsupported: None,
    })
}

/// Header prefix fetched to read a GGUF's context length.
const HEADER_PREFIX: u64 = 4 * 1024 * 1024;

/// Context length from the header of the smallest variant's first file: ModelScope's API has no
/// GGUF metadata beyond size and architecture. Only a ranged (206) reply is read.
async fn probe_ctx(s: &AppState, variants: &[Variant]) -> Option<u64> {
    let file = variants.first()?.files.first()?;
    let resp = s
        .http
        .get(&file.url)
        .header(header::RANGE, format!("bytes=0-{}", HEADER_PREFIX - 1))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if resp.status() != StatusCode::PARTIAL_CONTENT {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    crate::gguf::read_info_prefix(&bytes).ok()?.context_length
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::ParamRange;

    fn filters(mlx: bool, task: Option<&'static str>) -> Filters<'static> {
        Filters { q: "qwen", author: None, sort: "downloads", mlx, task, params: ParamRange::default(), fits_budget: None }
    }

    #[test]
    fn gguf_body_without_task() {
        let b = search_body(&filters(false, None), 0);
        assert_eq!(b["Name"], "qwen");
        assert_eq!(b["PageNumber"], 1);
        assert_eq!(b["SortBy"], "DownloadsCount");
        assert_eq!(
            b["Criterion"],
            serde_json::json!([{ "category": "libraries", "predicate": "contains", "values": ["gguf"], "sub_values": [] }])
        );
    }

    #[test]
    fn mlx_body_with_task() {
        let b = search_body(&filters(true, Some("image-text-to-text")), 2);
        assert_eq!(b["PageNumber"], 3);
        assert_eq!(b["Criterion"][0]["values"], serde_json::json!(["mlx"]));
        assert_eq!(
            b["Criterion"][1],
            serde_json::json!({ "category": "tasks", "predicate": "contains", "values": ["image-text-to-text"], "sub_values": [] })
        );
    }

    #[test]
    fn params_skip_packed_safetensors() {
        let gguf = serde_json::json!({ "gguf": { "model_size": 8_000_000_000u64 } });
        assert_eq!(model_params("Some-Model-GGUF", Some(&gguf)), Some(8_000_000_000));
        let packed = serde_json::json!({ "safetensor": { "model_size": 1_000_000_000u64, "tensor_type": ["BF16", "U32"] } });
        assert_eq!(model_params("Some-Model-MLX", Some(&packed)), None);
        assert_eq!(model_params("Qwen3-8B-MLX-4bit", Some(&packed)), Some(8_000_000_000));
    }
}
