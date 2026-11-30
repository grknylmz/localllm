//! Ollama provider: ollama.com HTML for search/tags, registry.ollama.ai for manifests and blobs.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use axum::http::StatusCode;
use futures::{StreamExt, TryStreamExt};
use regex::Regex;
use scraper::{Html, Selector};
use serde::Deserialize;

use super::params::name_params;
use super::quant::parse_quant;
use super::{
    get_json, scan, send_ok, sort, task, CatalogDetail, CatalogItem, Filters, Fit, ParamRange, RemoteFile, SearchPage,
    SortOption, TaskOption, Variant, SCAN_PAGES,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

const SITE: &str = "https://ollama.com";
const REGISTRY: &str = "https://registry.ollama.ai";
const MANIFEST_ACCEPT: &str = "application/vnd.docker.distribution.manifest.v2+json";
/// A tags-page row: `qwen3:30b-a3b ad815644918f • 19GB • 256K context window • …`.
static TAG_ROW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b([0-9a-f]{12}) • [^•]+ • (\d+(?:\.\d+)?)([KM]?) context window").unwrap());

static DOWNLOADS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([\d,]+) downloads?$").unwrap());
static MODEL_HREF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/(?:library/)?([A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?)$").unwrap());
static SIZE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d+(\.\d+)?[bm]$").unwrap());
const CAPABILITIES: [&str; 6] = ["vision", "tools", "thinking", "embedding", "audio", "cloud"];

fn sel(s: &str) -> Selector {
    Selector::parse(s).expect("valid selector")
}

pub const SORTS: &[SortOption] = &[
    sort("downloads", "Most popular"),
    sort("newest", "Newest"),
    sort("context", "Largest context"),
    sort("name", "Name"),
];

/// ollama.com's `c` capability filter.
pub const TASKS: &[TaskOption] =
    &[task("vision", "Vision"), task("tools", "Tools"), task("thinking", "Thinking"), task("embedding", "Embedding")];

/// Maps a shared sort id to ollama.com's `o` search parameter.
fn order_param(sort: &str) -> &'static str {
    match sort {
        "newest" => "newest",
        "context" => "context",
        "name" => "name",
        _ => "popular",
    }
}

/// Parses an ollama.com search page (library and community models). `tags[0]` is the description;
/// the rest are size and capability tags.
pub fn parse_search(html: &str) -> Vec<CatalogItem> {
    let doc = Html::parse_document(html);
    let (a_sel, name_sel, p_sel, span_sel) = (sel(r#"li a[href^="/"]"#), sel("h2 span"), sel("p"), sel("span"));
    let mut out = Vec::new();
    for a in doc.select(&a_sel) {
        let Some(href) = a.value().attr("href") else { continue };
        let Some(id) = MODEL_HREF_RE.captures(href).map(|c| c[1].to_string()) else { continue };
        // Result cards always carry an <h2> title; navigation links do not.
        let Some(name) = a.select(&name_sel).next().map(|n| n.text().collect::<String>().trim().to_string()) else {
            continue;
        };
        let description =
            a.select(&p_sel).next().map(|p| p.text().collect::<String>().trim().to_string()).unwrap_or_default();
        let mut downloads = 0u64;
        let mut updated = None;
        let mut sizes = Vec::new();
        let mut caps = Vec::new();
        for span in a.select(&span_sel) {
            if let Some(title) = span.value().attr("title") {
                if let Some(c) = DOWNLOADS_RE.captures(title) {
                    downloads = c[1].replace(',', "").parse().unwrap_or(0);
                } else if let Some(date) = title.strip_prefix("Updated ") {
                    updated = chrono::NaiveDate::parse_from_str(date.trim(), "%B %d, %Y").ok().map(|d| d.to_string());
                }
            }
            let text = span.text().collect::<String>();
            let text = text.trim();
            if SIZE_RE.is_match(text) {
                sizes.push(text.to_string());
            } else if CAPABILITIES.contains(&text) && !caps.iter().any(|c| c == text) {
                caps.push(text.to_string());
            }
        }
        let mut tags = vec![description];
        tags.extend(sizes);
        tags.extend(caps);
        let author = id.split_once('/').map_or("library", |(user, _)| user).to_string();
        let name = if name.is_empty() { id.clone() } else { name };
        out.push(CatalogItem {
            source: "ollama".into(),
            id,
            name,
            author,
            downloads,
            likes: None,
            updated,
            tags,
            gated: false,
            format: "gguf",
            params: None,
            active_params: None,
            aux_params: 0,
            task: None,
            base_model: None,
            est_tps: None,
        });
    }
    out
}

/// Registry/site path for a model id: `library/<name>` or `<user>/<model>`.
fn model_path(id: &str) -> String {
    if id.contains('/') { id.to_string() } else { format!("library/{id}") }
}

/// A tag listed on a model's tags page, with the short digest of its weights and its context window.
#[derive(Debug, Clone, PartialEq)]
pub struct TagRow {
    pub tag: String,
    pub digest: Option<String>,
    pub ctx: Option<u64>,
}

/// Tag rows of a tags page. Each `div.group` row links its tag and reads
/// `<digest> • <size> • <ctx> context window`; tags linked elsewhere get no digest or context.
pub fn parse_tag_rows(html: &str, path: &str) -> Vec<TagRow> {
    let doc = Html::parse_document(html);
    let prefix = format!("/{path}:");
    let tag_of = |a: scraper::ElementRef| a.value().attr("href")?.strip_prefix(&prefix).filter(|t| !t.is_empty()).map(String::from);
    let mut rows: Vec<TagRow> = Vec::new();
    for group in doc.select(&sel("div.group")) {
        let Some(tag) = group.select(&sel("a[href]")).find_map(tag_of) else { continue };
        if rows.iter().any(|r| r.tag == tag) {
            continue;
        }
        let text = group.text().collect::<Vec<_>>().join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
        let caps = TAG_ROW_RE.captures(&text);
        let ctx = caps.as_ref().and_then(|c| {
            let n: f64 = c[2].parse().ok()?;
            let unit = match &c[3] {
                "K" => 1024.0,
                "M" => 1024.0 * 1024.0,
                _ => 1.0,
            };
            Some((n * unit).round() as u64)
        });
        rows.push(TagRow { tag, digest: caps.map(|c| c[1].to_string()), ctx });
    }
    for tag in doc.select(&sel("a[href]")).filter_map(tag_of) {
        if !rows.iter().any(|r| r.tag == tag) {
            rows.push(TagRow { tag, digest: None, ctx: None });
        }
    }
    rows
}

/// One row per distinct weights digest, preferring a descriptive tag over the `latest` alias.
fn distinct_rows(rows: Vec<TagRow>) -> Vec<TagRow> {
    let mut out: Vec<TagRow> = Vec::new();
    for row in rows {
        match row.digest.as_ref().and_then(|d| out.iter().position(|o| o.digest.as_ref() == Some(d))) {
            Some(i) if out[i].tag == "latest" => out[i] = row,
            Some(_) => {}
            None => out.push(row),
        }
    }
    out
}

fn meta_description(html: &str) -> Option<String> {
    let doc = Html::parse_document(html);
    doc.select(&sel(r#"meta[name="description"]"#))
        .next()
        .and_then(|m| m.value().attr("content"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Parameter count of a size tag (`4b`, `270m`).
fn size_count(tag: &str) -> Option<u64> {
    if !SIZE_RE.is_match(tag) {
        return None;
    }
    let (num, unit) = tag.split_at(tag.len() - 1);
    let n: f64 = num.parse().ok()?;
    Some((n * if unit == "b" { 1e9 } else { 1e6 }).round() as u64)
}

/// Drops size tags outside `range` (keeping the description and capabilities); false when no size is left.
fn keep_sizes(item: &mut CatalogItem, range: ParamRange) -> bool {
    let mut kept = 0;
    let mut index = 0;
    item.tags.retain(|t| {
        index += 1;
        if index == 1 {
            return true;
        }
        match size_count(t) {
            Some(n) if range.contains(n) => {
                kept += 1;
                true
            }
            Some(_) => false,
            None => true,
        }
    });
    kept > 0
}

/// ollama.com has no size filter, so a parameter range scans several pages and filters size tags here.
pub async fn search(s: &AppState, f: &Filters<'_>, page: u32) -> ApiResult<SearchPage> {
    let range = f.params;
    let max_pages = if range.is_set() { SCAN_PAGES } else { 1 };
    scan(page, None, max_pages, |i| !range.is_set() || keep_sizes(i, range), move |p| fetch_page(s, f, p)).await
}

/// ollama.com search query; later pages come from its infinite-scroll endpoint (`page=N` with an
/// htmx request header), which ignores the older `p=` parameter.
fn search_params(f: &Filters<'_>, page: u32) -> Vec<(&'static str, String)> {
    let mut params = vec![("o", order_param(f.sort).to_string()), ("page", (page + 1).to_string())];
    // An empty `q=` returns no results on ollama.com; omit it to browse.
    if !f.q.is_empty() {
        params.push(("q", f.q.to_string()));
    }
    if let Some(c) = f.task {
        params.push(("c", c.to_string()));
    }
    params
}

async fn fetch_page(s: &AppState, f: &Filters<'_>, page: u32) -> ApiResult<Vec<CatalogItem>> {
    let req = s.http.get(format!("{SITE}/search")).query(&search_params(f, page)).header("HX-Request", "true");
    let html = send_ok(req).await?.text().await?;
    let items = parse_search(&html);
    if items.is_empty() && html.contains("<h2") && html.contains("data-result-count") && !html.contains(r#"data-result-count="0""#) {
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "upstream_parse_error", "could not parse ollama.com search results"));
    }
    Ok(items)
}

#[derive(Deserialize)]
struct Manifest {
    config: Option<Layer>,
    #[serde(default)]
    layers: Vec<Layer>,
}

#[derive(Deserialize, Clone)]
struct Layer {
    #[serde(rename = "mediaType")]
    media_type: String,
    digest: String,
    size: u64,
}

#[derive(Deserialize)]
struct ModelConfig {
    model_family: Option<String>,
    file_type: Option<String>,
}

pub fn blob_url(path: &str, digest: &str) -> String {
    format!("{REGISTRY}/v2/{path}/blobs/{digest}")
}

fn tag_quant(tag: &str) -> Option<String> {
    parse_quant(&tag.to_lowercase().replace("fp16", "f16").replace("fp32", "f32"))
}

pub async fn detail(s: &AppState, id: &str) -> ApiResult<CatalogDetail> {
    let path = model_path(id);
    let html = send_ok(s.http.get(format!("{SITE}/{path}/tags"))).await?.text().await?;
    let rows = distinct_rows(parse_tag_rows(&html, &path));
    if rows.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "upstream_parse_error", format!("no tags found for {id}")));
    }
    let ctx_max = rows.iter().filter_map(|r| r.ctx).max();
    let description = meta_description(&html);

    let manifests: Vec<(String, Manifest)> = futures::stream::iter(rows.into_iter().map(|r| r.tag))
        .map(|tag| {
            let url = format!("{REGISTRY}/v2/{path}/manifests/{tag}");
            async move {
                let m: Manifest = get_json(s.http.get(url).header("Accept", MANIFEST_ACCEPT)).await?;
                Ok::<_, ApiError>((tag, m))
            }
        })
        .buffered(8)
        .try_collect()
        .await?;

    // Drop `latest` (and other aliases) when another tag already points at the same model blob.
    let mut by_digest: HashMap<String, usize> = HashMap::new();
    let mut picked: Vec<(String, Manifest)> = Vec::new();
    for (tag, m) in manifests {
        let Some(model) = m.layers.iter().find(|l| l.media_type == "application/vnd.ollama.image.model") else {
            continue;
        };
        match by_digest.get(&model.digest) {
            Some(&i) if picked[i].0 == "latest" => picked[i] = (tag, m),
            Some(_) => {}
            None => {
                by_digest.insert(model.digest.clone(), picked.len());
                picked.push((tag, m));
            }
        }
    }

    // Small JSON blobs: params (sampling defaults) and config (quant for bare tags, family).
    let mut blob_digests: HashSet<String> = HashSet::new();
    for (tag, m) in &picked {
        if let Some(p) = m.layers.iter().find(|l| l.media_type == "application/vnd.ollama.image.params") {
            blob_digests.insert(p.digest.clone());
        }
        if tag_quant(tag).is_none() {
            if let Some(c) = &m.config {
                blob_digests.insert(c.digest.clone());
            }
        }
    }
    let blobs: HashMap<String, serde_json::Value> = futures::stream::iter(blob_digests)
        .map(|d| {
            let url = blob_url(&path, &d);
            async move { (d, get_json::<serde_json::Value>(s.http.get(url)).await.ok()) }
        })
        .buffer_unordered(8)
        .filter_map(|(d, v)| async move { v.map(|v| (d, v)) })
        .collect()
        .await;

    let mut arch = None;
    let mut variants = Vec::new();
    for (tag, m) in picked {
        let model = m.layers.iter().find(|l| l.media_type == "application/vnd.ollama.image.model").unwrap();
        let projector = m.layers.iter().find(|l| l.media_type == "application/vnd.ollama.image.projector");
        let params = m
            .layers
            .iter()
            .find(|l| l.media_type == "application/vnd.ollama.image.params")
            .and_then(|l| blobs.get(&l.digest).cloned());
        let config: Option<ModelConfig> = m
            .config
            .as_ref()
            .and_then(|c| blobs.get(&c.digest))
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        if arch.is_none() {
            arch = config.as_ref().and_then(|c| c.model_family.clone());
        }
        let quant = tag_quant(&tag)
            .or_else(|| config.as_ref().and_then(|c| c.file_type.clone()).map(|f| f.to_uppercase()))
            .unwrap_or_else(|| "default".into());
        let to_file = |l: &Layer, name: &str| RemoteFile {
            path: name.into(),
            url: blob_url(&path, &l.digest),
            size: l.size,
            sha256: l.digest.strip_prefix("sha256:").map(String::from),
        };
        let mmproj = projector.map(|p| to_file(p, "mmproj.gguf"));
        variants.push(Variant {
            key: tag,
            quant: Some(quant),
            files: vec![to_file(model, "model.gguf")],
            size_bytes: model.size + mmproj.as_ref().map_or(0, |p| p.size),
            required_bytes: 0,
            mmproj,
            fit: Fit::Fits,
            params,
            est_tps: None,
        });
    }
    variants.sort_by_key(|v| v.size_bytes);

    let author = id.split_once('/').map_or("library", |(u, _)| u).to_string();
    Ok(CatalogDetail {
        item: CatalogItem {
            source: "ollama".into(),
            id: id.into(),
            name: id.into(),
            author,
            downloads: 0,
            likes: None,
            updated: None,
            tags: vec![description.clone().unwrap_or_default()],
            gated: false,
            format: "gguf",
            params: name_params(id).total,
            active_params: name_params(id).active,
            aux_params: 0,
            task: None,
            base_model: None,
            est_tps: None,
        },
        description,
        license: None,
        ctx_max,
        arch,
        has_vision: variants.iter().any(|v| v.mmproj.is_some()),
        variants,
        recommended: None,
        format: "gguf",
        engine: None,
        unsupported: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_search_fixture() {
        let html = include_str!("../../tests/fixtures/ollama_search.html");
        let items = parse_search(html);
        assert!(!items.is_empty());
        let first = &items[0];
        assert!(first.name.starts_with("qwen3"), "first item {}", first.name);
        assert!(first.downloads > 0);
        let qwen3 = items.iter().find(|i| i.name == "qwen3").expect("qwen3 listed");
        assert!(qwen3.tags.iter().any(|t| t == "4b"), "tags {:?}", qwen3.tags);
        assert_eq!(qwen3.author, "library");
        assert!(items.iter().all(|i| i.updated.as_deref().is_some_and(|d| d.len() == 10)), "ISO dates parsed");
    }

    #[test]
    fn later_pages_use_the_infinite_scroll_endpoint() {
        let f = Filters {
            q: "",
            author: None,
            sort: "downloads",
            mlx: false,
            task: Some("tools"),
            params: ParamRange::default(),
            fits_budget: None,
        };
        let p = search_params(&f, 1);
        assert!(p.contains(&("page", "2".into())) && !p.iter().any(|(k, _)| *k == "p" || *k == "q"), "{p:?}");
        assert!(p.contains(&("c", "tools".into())));
        // The htmx fragment for page 2 holds the next 20 models, not page 1 again.
        let page1 = parse_search(include_str!("../../tests/fixtures/ollama_search_page1.html"));
        let page2 = parse_search(include_str!("../../tests/fixtures/ollama_search_page2.html"));
        assert_eq!(page2.len(), 20);
        assert!(page2.iter().all(|i| !page1.iter().any(|j| j.id == i.id)), "page 2 repeats page 1");
    }

    #[test]
    fn tag_rows_carry_digest_and_context() {
        let rows = parse_tag_rows(include_str!("../../tests/fixtures/ollama_tags_qwen3.html"), "library/qwen3");
        let row = |t: &str| rows.iter().find(|r| r.tag == t).unwrap_or_else(|| panic!("{t} missing"));
        assert_eq!(row("latest"), &TagRow { tag: "latest".into(), digest: Some("500a1f067a9f".into()), ctx: Some(40_960) });
        assert_eq!(row("30b-a3b").ctx, Some(262_144));
        assert!(rows.len() > 40, "every tag is listed, not the first 40: {}", rows.len());
        let distinct = distinct_rows(rows.clone());
        // `latest` aliases another tag's weights and gives way to it.
        assert!(!distinct.iter().any(|r| r.tag == "latest"));
        assert!(distinct.iter().any(|r| r.digest.as_deref() == Some("500a1f067a9f")));
        assert!(distinct.len() < rows.len());
    }

    #[test]
    fn parses_community_models_from_newest_sort() {
        let html = include_str!("../../tests/fixtures/ollama_search_newest.html");
        let items = parse_search(html);
        assert_eq!(items.len(), 20);
        let first = &items[0];
        assert_eq!(first.id, "sosecretyes/garavan");
        assert_eq!(first.author, "sosecretyes");
        assert_eq!(first.downloads, 1); // "1 download" (singular)
        assert_eq!(first.updated.as_deref(), Some("2026-11-28"));
        assert_eq!(order_param("downloads"), "popular");
    }

    #[test]
    fn tag_quants() {
        assert_eq!(tag_quant("1b-instruct-q4_K_M").as_deref(), Some("Q4_K_M"));
        assert_eq!(tag_quant("1b-instruct-fp16").as_deref(), Some("F16"));
        assert_eq!(tag_quant("1b"), None);
        assert_eq!(tag_quant("latest"), None);
    }

    #[test]
    fn keeps_sizes_in_range() {
        let html = include_str!("../../tests/fixtures/ollama_search.html");
        let all = parse_search(html);
        let range = ParamRange { min_b: None, max_b: Some(3) };
        let kept: Vec<CatalogItem> = all.clone().into_iter().filter_map(|mut i| keep_sizes(&mut i, range).then_some(i)).collect();
        assert!(!kept.is_empty() && kept.len() < all.len(), "kept {} of {}", kept.len(), all.len());
        for i in &kept {
            let sizes: Vec<u64> = i.tags[1..].iter().filter_map(|t| size_count(t)).collect();
            assert!(!sizes.is_empty(), "{} has no size left", i.id);
            assert!(sizes.iter().all(|n| *n <= 3_000_000_000), "{}: {:?}", i.id, i.tags);
        }
        let qwen3 = kept.iter().find(|i| i.name == "qwen3").expect("qwen3 has small sizes");
        assert!(qwen3.tags.iter().any(|t| t == "tools"), "capabilities kept: {:?}", qwen3.tags);
        assert_eq!(size_count("270m"), Some(270_000_000));
    }
}
