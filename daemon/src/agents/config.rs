//! Writes the `localllm` provider into each harness's own global config, preserving the user's
//! formatting and comments.

use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use jsonc_parser::cst::{CstInputValue, CstObject, CstRootNode};
use jsonc_parser::ParseOptions;

use super::harness::{self, ConfigKind, Harness};
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::models::{all_models, slugs};
use crate::settings;
use crate::state::{AppState, Shared};

/// One chat model as a harness sees it.
#[derive(Clone, Debug)]
pub struct Entry {
    pub slug: String,
    pub name: String,
    pub vision: bool,
    pub ctx: i64,
    pub max_out: i64,
}

/// Every chat model the OpenAI server serves, by its slug.
pub async fn model_entries(s: &AppState) -> ApiResult<Vec<Entry>> {
    let all = all_models(s).await?;
    Ok(slugs(&all)
        .into_iter()
        .filter(|(_, m)| !m.is_embedding)
        .map(|(slug, m)| Entry {
            slug,
            name: m.display_name.clone(),
            vision: m.has_vision,
            ctx: m.load_ctx,
            max_out: (m.load_ctx / 4).min(16384),
        })
        .collect())
}

pub fn connected_key(id: &str) -> String {
    format!("agent_connected_{id}")
}

pub async fn is_connected(s: &AppState, id: &str) -> ApiResult<bool> {
    Ok(settings::get_setting(s, &connected_key(id)).await?.as_deref() == Some("true"))
}

fn base_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/v1")
}

/// Starts the OpenAI server, writes the provider block and marks the harness connected.
pub async fn connect(s: &Shared, id: &str) -> ApiResult<()> {
    let h = harness::get(id).ok_or_else(|| ApiError::not_found("harness"))?;
    let port = settings::ensure_openai_server(s).await?;
    settings::set_setting(s, &connected_key(id), "true").await?;
    let r = write(s, h, port).await;
    s.emit(Event::AgentHarnesses {});
    r
}

/// Removes the provider block and marks the harness disconnected.
pub async fn disconnect(s: &Shared, id: &str) -> ApiResult<()> {
    let h = harness::get(id).ok_or_else(|| ApiError::not_found("harness"))?;
    settings::delete_setting(s, &connected_key(id)).await?;
    let r = {
        let _guard = s.agents.config_lock.lock().await;
        apply(s, h, |text| remove(h.config, text), String::new())
    };
    s.emit(Event::AgentHarnesses {});
    r
}

/// Rewrites every connected harness's block (models or port changed).
pub async fn sync_connected(s: Shared) {
    let port = match settings::openai_port(&s).await {
        Ok(p) => p,
        Err(e) => return tracing::warn!("agent config sync: {e}"),
    };
    let mut changed = false;
    for h in &harness::HARNESSES {
        if !is_connected(&s, h.id).await.unwrap_or(false) {
            continue;
        }
        changed = true;
        if let Err(e) = write(&s, h, port).await {
            tracing::warn!(harness = h.id, "agent config sync: {e}");
        }
    }
    if changed {
        s.emit(Event::AgentHarnesses {});
    }
}

async fn write(s: &Shared, h: &'static Harness, port: u16) -> ApiResult<()> {
    let _guard = s.agents.config_lock.lock().await;
    let entries = model_entries(s).await?;
    let base = base_url(port);
    let snippet = snippet(h.config, &base, &entries);
    apply(s, h, |text| upsert(h.config, text, &base, &entries), snippet)
}

/// Edits the harness's config file with `edit`, recording the outcome in `config_errors`.
fn apply(
    s: &AppState,
    h: &'static Harness,
    edit: impl FnOnce(&str) -> Result<Option<String>, String>,
    snippet: String,
) -> ApiResult<()> {
    let path = h.config_path();
    let result = edit_file(&path, edit);
    let mut errors = s.agents.config_errors.lock().unwrap();
    match result {
        Ok(()) => {
            errors.remove(h.id);
            Ok(())
        }
        Err(msg) => {
            let message = format!("Could not update {}: {msg}", path.display());
            errors.insert(h.id, (message.clone(), snippet));
            Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "config_edit_failed", message))
        }
    }
}

/// Reads `path` (empty when missing), applies `edit` and writes the result atomically after a
/// one-time backup. `edit` returning `None` means nothing to change.
fn edit_file(path: &Path, edit: impl FnOnce(&str) -> Result<Option<String>, String>) -> Result<(), String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let Some(out) = edit(&text)? else { return Ok(()) };
    if out == text {
        return Ok(());
    }
    write_atomic(path, &out).map_err(|e| e.to_string())
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(suffix);
    PathBuf::from(p)
}

fn write_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let backup = sibling(path, ".localllm-backup");
    if path.exists() && !backup.exists() {
        std::fs::copy(path, &backup)?;
    }
    let tmp = sibling(path, ".localllm-tmp");
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, path)
}

/// Writes (or replaces) the provider into `text`; the result is validated before it is returned.
fn upsert(kind: ConfigKind, text: &str, base: &str, entries: &[Entry]) -> Result<Option<String>, String> {
    let out = match kind {
        ConfigKind::OmpYaml => omp_upsert(text, base, entries)?,
        ConfigKind::PiJson => json_upsert(text, &["providers"], pi_value(base, entries))?,
        ConfigKind::OpenCodeJson => {
            if is_opencode_v2(text)? {
                json_upsert(text, &["providers"], opencode_v2_value(base, entries))?
            } else {
                json_upsert(text, &["provider"], opencode_v1_value(base, entries))?
            }
        }
    };
    validate(kind, &out, base)?;
    Ok(Some(out))
}

fn remove(kind: ConfigKind, text: &str) -> Result<Option<String>, String> {
    match kind {
        ConfigKind::OmpYaml => Ok(omp_remove(text)),
        ConfigKind::PiJson => json_remove(text, &["providers"]),
        ConfigKind::OpenCodeJson => json_remove(text, &["providers", "provider"]),
    }
}

/// The block a user can paste by hand when the automatic edit fails.
fn snippet(kind: ConfigKind, base: &str, entries: &[Entry]) -> String {
    match kind {
        ConfigKind::OmpYaml => format!("providers:\n{}", omp_block("  ", base, entries)),
        ConfigKind::PiJson => json_upsert("", &["providers"], pi_value(base, entries)).unwrap_or_default(),
        ConfigKind::OpenCodeJson => {
            json_upsert("", &["provider"], opencode_v1_value(base, entries)).unwrap_or_default()
        }
    }
}

fn validate(kind: ConfigKind, out: &str, base: &str) -> Result<(), String> {
    let (value, pointer) = match kind {
        ConfigKind::OmpYaml => {
            let v: serde_yaml::Value = serde_yaml::from_str(out).map_err(|e| format!("result is not valid YAML: {e}"))?;
            let url = v.get("providers").and_then(|p| p.get("localllm")).and_then(|l| l.get("baseUrl")).and_then(|u| u.as_str());
            return if url == Some(base) { Ok(()) } else { Err("providers.localllm.baseUrl did not round-trip".into()) };
        }
        ConfigKind::PiJson => (parse_json(out)?, "/providers/localllm/baseUrl"),
        ConfigKind::OpenCodeJson => {
            let v = parse_json(out)?;
            let p = if v.get("providers").is_some() { "/providers/localllm/settings/baseURL" } else { "/provider/localllm/options/baseURL" };
            (v, p)
        }
    };
    if value.pointer(pointer).and_then(|u| u.as_str()) == Some(base) {
        Ok(())
    } else {
        Err(format!("{pointer} did not round-trip"))
    }
}

fn parse_json(text: &str) -> Result<serde_json::Value, String> {
    jsonc_parser::parse_to_serde_value::<serde_json::Value>(text, &ParseOptions::default())
        .map_err(|e| format!("not valid JSON: {e}"))
}

// ---- omp (YAML, managed marker block) ----

const OMP_START: &str = "# >>> localllm";
const OMP_END: &str = "# <<< localllm";

fn omp_block(u: &str, base: &str, entries: &[Entry]) -> String {
    let q = |s: &str| serde_json::to_string(s).unwrap_or_default();
    let mut b = format!(
        "{u}{OMP_START} (managed by LocalLLM; edits inside are overwritten)\n{u}localllm:\n{u}{u}baseUrl: {}\n{u}{u}api: openai-completions\n{u}{u}auth: none\n",
        q(base)
    );
    if entries.is_empty() {
        b += &format!("{u}{u}models: []\n");
    } else {
        b += &format!("{u}{u}models:\n");
        for e in entries {
            let input = if e.vision { "[text, image]" } else { "[text]" };
            b += &format!(
                "{u}{u}{u}- id: {}\n{u}{u}{u}  name: {}\n{u}{u}{u}  input: {input}\n{u}{u}{u}  contextWindow: {}\n{u}{u}{u}  maxTokens: {}\n",
                q(&e.slug),
                q(&e.name),
                e.ctx,
                e.max_out
            );
        }
    }
    b += &format!("{u}{OMP_END}\n");
    b
}

fn indent_of(line: &str) -> &str {
    &line[..line.len() - line.trim_start().len()]
}

/// Line indices of the managed block's first and last line.
fn omp_markers(lines: &[&str]) -> Option<(usize, usize)> {
    let start = lines.iter().position(|l| l.trim_start().starts_with(OMP_START))?;
    let end = lines[start..].iter().position(|l| l.trim_start().starts_with(OMP_END))? + start;
    Some((start, end))
}

fn omp_upsert(text: &str, base: &str, entries: &[Entry]) -> Result<String, String> {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    if let Some((start, end)) = omp_markers(&lines) {
        let mut out: String = lines[..start].concat();
        out += &omp_block(indent_of(lines[start]), base, entries);
        out += &lines[end + 1..].concat();
        return Ok(out);
    }
    let providers_re = regex::Regex::new(r"^providers:\s*(#.*)?$").expect("valid regex");
    let Some(at) = lines.iter().position(|l| providers_re.is_match(l.trim_end_matches(['\n', '\r']))) else {
        let mut out = text.to_string();
        if !out.is_empty() {
            if !out.ends_with('\n') {
                out.push('\n');
            }
            out.push('\n');
        }
        out += "providers:\n";
        out += &omp_block("  ", base, entries);
        return Ok(out);
    };
    // The providers section: following lines until the next top-level key.
    let section: Vec<&str> = lines[at + 1..]
        .iter()
        .copied()
        .take_while(|l| l.trim().is_empty() || l.trim_start().starts_with('#') || !indent_of(l).is_empty())
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
        .collect();
    let unit = section.first().map_or("  ", |l| indent_of(l));
    let unmarked = section.iter().any(|l| {
        indent_of(l) == unit && ["localllm:", "\"localllm\":", "'localllm':"].iter().any(|k| l.trim_start().starts_with(k))
    });
    if unmarked {
        return Err("providers.localllm already exists and is not managed by LocalLLM".into());
    }
    let mut out: String = lines[..=at].concat();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out += &omp_block(unit, base, entries);
    out += &lines[at + 1..].concat();
    Ok(out)
}

fn omp_remove(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let (start, end) = omp_markers(&lines)?;
    Some(lines[..start].concat() + &lines[end + 1..].concat())
}

// ---- pi / opencode (JSON or JSONC, edited through a concrete syntax tree) ----

fn obj(pairs: Vec<(&str, CstInputValue)>) -> CstInputValue {
    CstInputValue::Object(pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

fn s(v: &str) -> CstInputValue {
    CstInputValue::String(v.to_string())
}

fn input(e: &Entry) -> CstInputValue {
    let mut v = vec![s("text")];
    if e.vision {
        v.push(s("image"));
    }
    CstInputValue::Array(v)
}

fn pi_value(base: &str, entries: &[Entry]) -> CstInputValue {
    let models = entries
        .iter()
        .map(|e| {
            obj(vec![
                ("id", s(&e.slug)),
                ("name", s(&e.name)),
                ("input", input(e)),
                ("contextWindow", e.ctx.into()),
                ("maxTokens", e.max_out.into()),
            ])
        })
        .collect();
    obj(vec![
        ("name", s("LocalLLM")),
        ("baseUrl", s(base)),
        ("api", s("openai-completions")),
        ("apiKey", s("localllm")),
        ("models", CstInputValue::Array(models)),
    ])
}

fn opencode_v1_value(base: &str, entries: &[Entry]) -> CstInputValue {
    let models = entries
        .iter()
        .map(|e| {
            let limit = obj(vec![("context", e.ctx.into()), ("output", e.max_out.into())]);
            (e.slug.clone(), obj(vec![("name", s(&e.name)), ("limit", limit)]))
        })
        .collect();
    obj(vec![
        ("name", s("LocalLLM")),
        ("npm", s("@ai-sdk/openai-compatible")),
        ("options", obj(vec![("baseURL", s(base)), ("apiKey", s("localllm"))])),
        ("models", CstInputValue::Object(models)),
    ])
}

fn opencode_v2_value(base: &str, entries: &[Entry]) -> CstInputValue {
    let models = entries
        .iter()
        .map(|e| {
            let limit = obj(vec![("context", e.ctx.into()), ("output", e.max_out.into())]);
            (e.slug.clone(), obj(vec![("name", s(&e.name)), ("modelID", s(&e.slug)), ("limit", limit)]))
        })
        .collect();
    obj(vec![
        ("name", s("LocalLLM")),
        ("package", s("@opencode/ai/providers/openai-compatible")),
        ("settings", obj(vec![("baseURL", s(base)), ("apiKey", s("localllm"))])),
        ("models", CstInputValue::Object(models)),
    ])
}

fn parse_root(text: &str) -> Result<CstRootNode, String> {
    CstRootNode::parse(text, &ParseOptions::default()).map_err(|e| format!("not valid JSON: {e}"))
}

fn root_object(root: &CstRootNode) -> Result<CstObject, String> {
    root.object_value_or_create().ok_or_else(|| "the top-level value is not an object".to_string())
}

/// A V2 opencode config has a top-level `providers` key.
fn is_opencode_v2(text: &str) -> Result<bool, String> {
    let root = parse_root(text)?;
    Ok(root.object_value().is_some_and(|o| o.get("providers").is_some()))
}

/// Sets `<container>.localllm` (`path` has one element: the container key) to `value`.
fn json_upsert(text: &str, path: &[&str], value: CstInputValue) -> Result<String, String> {
    let root = parse_root(text)?;
    let top = root_object(&root)?;
    let container = top.object_value_or_create(path[0]).ok_or_else(|| format!("\"{}\" is not an object", path[0]))?;
    match container.get("localllm") {
        Some(prop) => prop.set_value(value),
        None => {
            container.append("localllm", value);
        }
    }
    let mut out = root.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

/// Removes `<container>.localllm` from each container key in `containers`.
fn json_remove(text: &str, containers: &[&str]) -> Result<Option<String>, String> {
    if text.trim().is_empty() {
        return Ok(None);
    }
    let root = parse_root(text)?;
    let Some(top) = root.object_value() else { return Ok(None) };
    let mut removed = false;
    for c in containers {
        if let Some(prop) = top.object_value(c).and_then(|o| o.get("localllm")) {
            prop.remove();
            removed = true;
        }
    }
    Ok(removed.then(|| root.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "http://127.0.0.1:11435/v1";

    fn entries(slug: &str) -> Vec<Entry> {
        vec![Entry { slug: slug.into(), name: "Qwen 3".into(), vision: false, ctx: 32768, max_out: 8192 }]
    }

    fn tmp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("localllm-agents-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn up(kind: ConfigKind, text: &str, slug: &str) -> Result<String, String> {
        upsert(kind, text, BASE, &entries(slug)).map(|o| o.unwrap())
    }

    #[test]
    fn omp_missing_file_gets_providers_block() {
        let out = up(ConfigKind::OmpYaml, "", "qwen-3").unwrap();
        assert!(out.starts_with("providers:\n  # >>> localllm"), "{out}");
        let v: serde_yaml::Value = serde_yaml::from_str(&out).unwrap();
        assert_eq!(v["providers"]["localllm"]["baseUrl"].as_str(), Some(BASE));
        assert_eq!(v["providers"]["localllm"]["models"][0]["id"].as_str(), Some("qwen-3"));
    }

    #[test]
    fn omp_keeps_siblings_indent_and_comments() {
        let orig = "# keep me\nproviders:\n   anthropic:\n      apiKey: x # inline\nother: 1\n";
        let out = up(ConfigKind::OmpYaml, orig, "qwen-3").unwrap();
        assert!(out.contains("\n   # >>> localllm"), "{out}");
        assert!(out.contains("\n   localllm:\n      baseUrl:"), "{out}");
        assert!(out.starts_with("# keep me\nproviders:\n"));
        assert!(out.ends_with("   anthropic:\n      apiKey: x # inline\nother: 1\n"));
        let v: serde_yaml::Value = serde_yaml::from_str(&out).unwrap();
        assert_eq!(v["providers"]["anthropic"]["apiKey"].as_str(), Some("x"));
        assert_eq!(v["providers"]["localllm"]["baseUrl"].as_str(), Some(BASE));

        let again = up(ConfigKind::OmpYaml, &out, "other-model").unwrap();
        assert!(again.contains("other-model") && !again.contains("qwen-3"));
        assert!(again.starts_with("# keep me\nproviders:\n   # >>> localllm"));
        assert!(again.ends_with("   anthropic:\n      apiKey: x # inline\nother: 1\n"));

        assert_eq!(omp_remove(&again).unwrap(), orig);
    }

    #[test]
    fn omp_refuses_unmanaged_localllm() {
        let dir = tmp();
        let path = dir.join("models.yml");
        let orig = "providers:\n  localllm:\n    baseUrl: http://x\n";
        std::fs::write(&path, orig).unwrap();
        let err = edit_file(&path, |t| upsert(ConfigKind::OmpYaml, t, BASE, &entries("a"))).unwrap_err();
        assert!(err.contains("not managed by LocalLLM"), "{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), orig);
        assert!(!sibling(&path, ".localllm-backup").exists());
    }

    #[test]
    fn pi_keeps_other_providers() {
        let orig = "{\n  \"providers\": {\n    \"ollama\": { \"baseUrl\": \"http://localhost:11434/v1\" }\n  }\n}\n";
        let out = up(ConfigKind::PiJson, orig, "qwen-3").unwrap();
        let v = parse_json(&out).unwrap();
        assert_eq!(v["providers"]["ollama"]["baseUrl"], "http://localhost:11434/v1");
        assert_eq!(v["providers"]["localllm"]["baseUrl"], BASE);
        assert_eq!(v["providers"]["localllm"]["models"][0]["id"], "qwen-3");
        assert_eq!(v["providers"]["localllm"]["models"][0]["input"], serde_json::json!(["text"]));
        let removed = json_remove(&out, &["providers"]).unwrap().unwrap();
        let v = parse_json(&removed).unwrap();
        assert!(v["providers"].get("localllm").is_none());
        assert!(v["providers"].get("ollama").is_some());
    }

    #[test]
    fn opencode_jsonc_keeps_comments_and_picks_shape() {
        let orig = "{\n  // my theme\n  \"theme\": \"dark\",\n}\n";
        let out = up(ConfigKind::OpenCodeJson, orig, "qwen-3").unwrap();
        assert!(out.contains("// my theme"), "{out}");
        let v = parse_json(&out).unwrap();
        assert_eq!(v["provider"]["localllm"]["npm"], "@ai-sdk/openai-compatible");
        assert_eq!(v["provider"]["localllm"]["models"]["qwen-3"]["limit"]["context"], 32768);

        let empty = up(ConfigKind::OpenCodeJson, "", "qwen-3").unwrap();
        assert_eq!(parse_json(&empty).unwrap()["provider"]["localllm"]["options"]["baseURL"], BASE);

        let v2 = "{\n  \"providers\": {}\n}\n";
        let out = up(ConfigKind::OpenCodeJson, v2, "qwen-3").unwrap();
        let v = parse_json(&out).unwrap();
        assert_eq!(v["providers"]["localllm"]["package"], "@opencode/ai/providers/openai-compatible");
        assert_eq!(v["providers"]["localllm"]["settings"]["baseURL"], BASE);
        assert_eq!(v["providers"]["localllm"]["models"]["qwen-3"]["modelID"], "qwen-3");
        assert!(v.get("provider").is_none());
    }

    #[test]
    fn backup_is_made_once() {
        let dir = tmp();
        let path = dir.join("models.json");
        std::fs::write(&path, "{}\n").unwrap();
        edit_file(&path, |t| upsert(ConfigKind::PiJson, t, BASE, &entries("a"))).unwrap();
        edit_file(&path, |t| upsert(ConfigKind::PiJson, t, BASE, &entries("b"))).unwrap();
        assert_eq!(std::fs::read_to_string(sibling(&path, ".localllm-backup")).unwrap(), "{}\n");
        assert!(std::fs::read_to_string(&path).unwrap().contains("\"b\""));
        assert!(!sibling(&path, ".localllm-tmp").exists());
    }
}
