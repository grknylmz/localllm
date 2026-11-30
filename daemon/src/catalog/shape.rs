//! What a model reads per token and keeps on the GPU, from its `config.json` and parameter count.
//!
//! Mixture-of-experts models stream only the routed experts each token picks, so their decode
//! speed follows the active count, not the total. Some architectures also carry large lookup
//! tables (Engram n-gram embeddings, Gemma per-layer embeddings) that llama.cpp keeps in host
//! memory and indexes a few rows per token: they count toward the download but neither toward
//! the GPU budget nor toward the bytes read per token.

use std::collections::HashMap;
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures::StreamExt;
use serde_json::Value;

use super::params::{consistent, name_params};
use super::{hf, CatalogItem};
use crate::state::AppState;

/// Facts from a `config.json` that do not depend on the total parameter count.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConfigFacts {
    /// Parameters in routed experts a token does not use; `None` for dense models.
    pub inactive: Option<u64>,
    /// Parameters in host-side lookup tables.
    pub aux: u64,
}

/// A model's parameter counts as the catalog reports them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Shape {
    pub total: Option<u64>,
    /// Parameters read per token; MoE models only.
    pub active: Option<u64>,
    /// Host-side lookup-table parameters (included in `total`).
    pub aux: u64,
}

impl Shape {
    /// Applies `facts` to a total count; the active count is dropped when it doesn't add up.
    pub fn new(total: Option<u64>, facts: ConfigFacts) -> Self {
        let aux = total.filter(|t| facts.aux < *t).map_or(0, |_| facts.aux);
        let active = total.zip(facts.inactive).and_then(|(t, i)| t.checked_sub(aux)?.checked_sub(i)).filter(|a| *a > 0);
        Shape { total, active, aux }
    }

    /// Parameters streamed from memory per generated token.
    pub fn streamed(&self) -> Option<u64> {
        self.active.or(self.total.map(|t| t - self.aux)).filter(|n| *n > 0)
    }
}

/// The language model's settings: multimodal configs nest them.
fn text_config(cfg: &Value) -> &Value {
    ["text_config", "llm_config", "language_config"].iter().find_map(|k| cfg.get(*k).filter(|v| v.is_object())).unwrap_or(cfg)
}

fn int(t: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| t.get(*k).and_then(Value::as_u64)).filter(|n| *n > 0)
}

/// Sum of every integer in a (nested) array or object.
fn sum_ints(v: &Value) -> u64 {
    match v {
        Value::Number(n) => n.as_u64().unwrap_or(0),
        Value::Array(a) => a.iter().map(sum_ints).sum(),
        Value::Object(o) => o.values().map(sum_ints).sum(),
        _ => 0,
    }
}

/// Routed-expert parameters a token skips: (experts − picked) × gate/up/down × MoE layers. MTP
/// draft layers count as MoE layers here too: they are in the checkpoint but plain decoding
/// never runs them.
fn inactive_experts(t: &Value) -> Option<u64> {
    let experts = int(t, &["num_experts", "n_routed_experts", "num_local_experts", "moe_num_experts"])?;
    let picked = int(t, &["num_experts_per_tok", "experts_per_token", "num_experts_per_token", "moe_topk", "top_k_experts"])?;
    let hidden = int(t, &["hidden_size", "d_model"])?;
    let ffn = int(t, &["moe_intermediate_size", "expert_intermediate_size", "routed_expert_hidden_size", "intermediate_size"])?;
    let layers = int(t, &["num_hidden_layers", "num_layers"])?;
    let dense = int(t, &["first_k_dense_replace"]).unwrap_or(0)
        + t.get("mlp_only_layers").and_then(Value::as_array).map_or(0, |a| a.len() as u64);
    let moe_layers = layers.saturating_sub(dense) / int(t, &["decoder_sparse_step"]).unwrap_or(1)
        + int(t, &["mtp_num_hidden_layers", "num_nextn_predict_layers"]).unwrap_or(0);
    (experts > picked).then(|| (experts - picked) * 3 * hidden * ffn * moe_layers).filter(|n| *n > 0)
}

/// Host-side lookup tables: Engram n-gram embeddings (Qwen4-exp, DeepSeek-V4.1, Hy4) and Gemma
/// per-layer embeddings.
fn aux_params(t: &Value) -> u64 {
    let hidden = int(t, &["hidden_size"]).unwrap_or(0);
    if let Some(rows) = int(t, &["ngram_vocab_size_base"]) {
        return rows * hidden;
    }
    if let (Some(rows), Some(dim)) = (t.get("engram_num_embeddings"), int(t, &["engram_head_dim"])) {
        return sum_ints(rows) * dim;
    }
    if let (Some(rows), Some(embed), Some(heads)) = (
        t.get("engram_layer_head_vocab_sizes"),
        int(t, &["engram_n_embed_per_ngram"]),
        int(t, &["engram_n_head_per_ngram"]),
    ) {
        return sum_ints(rows) * (embed / heads);
    }
    match (int(t, &["vocab_size_per_layer_input"]), int(t, &["hidden_size_per_layer_input"]), int(t, &["num_hidden_layers"])) {
        (Some(v), Some(d), Some(l)) => v * d * l,
        _ => 0,
    }
}

pub fn config_facts(cfg: &Value) -> ConfigFacts {
    let t = text_config(cfg);
    ConfigFacts { inactive: inactive_experts(t), aux: aux_params(t) }
}

/// A repo's parameter count and the repo it is built from, per the Hub API.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoInfo {
    pub total: Option<u64>,
    pub parent: Option<String>,
}

/// `config.json` facts and repo info per Hugging Face repo, cached for the session. Failures
/// that may be transient (network, 5xx) are not cached; after a rate limit (429) lookups pause
/// for [`RATE_LIMIT_PAUSE`] so the catalog doesn't add to the Hub's quota while it recovers.
#[derive(Default)]
pub struct ShapeCache {
    configs: Mutex<HashMap<String, Option<ConfigFacts>>>,
    infos: Mutex<HashMap<String, Option<RepoInfo>>>,
    paused_until: Mutex<Option<Instant>>,
}

const LOOKUP_TIMEOUT: Duration = Duration::from_secs(8);
const RATE_LIMIT_PAUSE: Duration = Duration::from_secs(60);
/// Repos followed up a chain of quantizations (a GGUF of a GGUF of the original).
const MAX_HOPS: usize = 3;

/// GETs JSON; `Err(())` for failures worth retrying later, `Ok(None)` for definitive ones.
async fn fetch_json(s: &AppState, url: String) -> Result<Option<Value>, ()> {
    let paused = &s.model_shapes.paused_until;
    if paused.lock().unwrap().is_some_and(|t| Instant::now() < t) {
        return Err(());
    }
    let resp = hf::authed(s, s.http.get(url).timeout(LOOKUP_TIMEOUT)).await.send().await.map_err(|_| ())?;
    let status = resp.status();
    if status.as_u16() == 429 {
        *paused.lock().unwrap() = Some(Instant::now() + RATE_LIMIT_PAUSE);
        tracing::warn!("Hugging Face rate limit: pausing model lookups for {}s", RATE_LIMIT_PAUSE.as_secs());
        return Err(());
    }
    if status.is_server_error() {
        return Err(());
    }
    if !status.is_success() {
        return Ok(None);
    }
    Ok(resp.json::<Value>().await.ok())
}

async fn cached<T: Clone>(
    map: &Mutex<HashMap<String, Option<T>>>,
    repo: &str,
    load: impl Future<Output = Result<Option<T>, ()>>,
) -> Option<T> {
    if let Some(v) = map.lock().unwrap().get(repo) {
        return v.clone();
    }
    let v = load.await.ok()?;
    map.lock().unwrap().insert(repo.to_string(), v.clone());
    v
}

/// MoE and lookup-table facts from a repo's `config.json`.
pub async fn repo_config(s: &AppState, repo: &str) -> Option<ConfigFacts> {
    cached(&s.model_shapes.configs, repo, async {
        Ok(fetch_json(s, hf::resolve_url(repo, "config.json")).await?.map(|c| config_facts(&c)))
    })
    .await
}

/// A repo's safetensors parameter count and base model.
async fn repo_info(s: &AppState, repo: &str) -> Option<RepoInfo> {
    cached(&s.model_shapes.infos, repo, async {
        let url = format!("https://huggingface.co/api/models/{repo}?expand[]=safetensors&expand[]=tags");
        Ok(fetch_json(s, url).await?.map(|info| RepoInfo {
            total: info.get("safetensors").and_then(safetensors_total),
            parent: info.get("tags").and_then(|t| serde_json::from_value::<Vec<String>>(t.clone()).ok()).and_then(|t| base_of(&t)),
        }))
    })
    .await
}

/// The per-dtype sum wins over `total` when larger: the Hub sometimes reports a `total` of a few
/// hundred thousand for a 35B model.
pub(crate) fn safetensors_total(st: &Value) -> Option<u64> {
    let total = st.get("total").and_then(Value::as_u64).unwrap_or(0);
    let by_dtype = st.get("parameters").map_or(0, sum_ints);
    Some(total.max(by_dtype)).filter(|n| *n > 0)
}

/// The repo a model is quantized, fine-tuned or merged from, per its `base_model:` tags.
pub fn base_of(tags: &[String]) -> Option<String> {
    ["base_model:quantized:", "base_model:finetune:", "base_model:merge:"]
        .iter()
        .find_map(|prefix| tags.iter().find_map(|t| t.strip_prefix(prefix)))
        .map(String::from)
}

/// Whether a count and config describe a model fully: a MoE's experts must fit inside its count
/// (packed FP4 checkpoints report too few parameters).
fn complete(total: Option<u64>, facts: Option<ConfigFacts>) -> bool {
    total.is_some() && facts.is_some_and(|f| f.inactive.is_none() || Shape::new(total, f).active.is_some())
}

/// Count and config of `repo`, or of the nearest ancestor where they are complete: GGUF repos
/// quantized from other GGUF repos and packed checkpoints defer to their base.
pub async fn base_facts(s: &AppState, repo: &str) -> (Option<u64>, Option<ConfigFacts>) {
    let mut repo = repo.to_string();
    let mut first = None;
    for _ in 0..MAX_HOPS {
        let (info, config) = tokio::join!(repo_info(s, &repo), repo_config(s, &repo));
        let total = info.as_ref().and_then(|i| i.total);
        if complete(total, config) {
            return (total, config);
        }
        if total.is_some() || config.is_some() {
            first.get_or_insert((total, config));
        }
        match info.and_then(|i| i.parent) {
            Some(parent) => repo = parent,
            None => break,
        }
    }
    first.unwrap_or_default()
}

/// `repo` and the repos it is quantized, fine-tuned or merged from, nearest first.
pub async fn lineage(s: &AppState, repo: &str) -> Vec<String> {
    let mut out = vec![repo.to_string()];
    for _ in 0..MAX_HOPS {
        let last = out.last().expect("starts with repo");
        let Some(parent) = repo_info(s, last).await.and_then(|i| i.parent) else { break };
        if out.iter().any(|r| r.eq_ignore_ascii_case(&parent)) {
            break;
        }
        out.push(parent);
    }
    out
}

/// The shape of a repo from its own count (`own`, maybe read from the wrong file), the size in its
/// name, and its base model's facts. Its own count stands when the name confirms it (distills,
/// MoE merges and drafters differ from the model they name as base) or the base agrees; it
/// takes the base's active count (pruning experts leaves the per-token count alone) and tables.
pub fn resolve(own: Option<u64>, named: Option<u64>, base_total: Option<u64>, facts: Option<ConfigFacts>) -> Shape {
    let total = match (own, base_total) {
        (Some(o), _) if named.is_some_and(|n| consistent(o, n)) => Some(o),
        (Some(o), Some(b)) if !consistent(o, b) => Some(b),
        (o, b) => o.or(b),
    };
    let facts = facts.unwrap_or_default();
    // The active count needs the base's own count: a repo's count may leave out parts the
    // config counts (MTP layers shipped as separate files).
    let base = Shape::new(base_total, facts);
    let mut shape = Shape::new(total, ConfigFacts { inactive: None, aux: facts.aux });
    shape.active = base.active.filter(|a| total.is_none_or(|t| *a < t));
    shape
}

/// Resolves `item`, built from `base`.
pub async fn lookup(s: &AppState, base: &str, item: &CatalogItem) -> Shape {
    let (total, facts) = base_facts(s, base).await;
    resolve(item.params, name_params(&item.id).total, total, facts)
}

/// Replaces each item's counts with those resolved from its base model (Hub metadata of GGUF
/// repos often comes from the wrong file, and only configs reveal MoE and lookup tables). Each
/// base repo is looked up once.
pub async fn resolve_items(s: &AppState, items: &mut [CatalogItem], base: impl Fn(&CatalogItem) -> Option<String>) {
    let bases: Vec<Option<String>> = items.iter().map(base).collect();
    let mut repos: Vec<String> = bases.iter().flatten().cloned().collect();
    repos.sort_unstable();
    repos.dedup();
    let facts: HashMap<String, (Option<u64>, Option<ConfigFacts>)> = futures::stream::iter(repos)
        .map(|r| async move {
            let facts = base_facts(s, &r).await;
            (r, facts)
        })
        .buffer_unordered(8)
        .collect()
        .await;
    for (item, base) in items.iter_mut().zip(&bases) {
        if let Some(b) = base {
            let (total, config) = facts[b.as_str()];
            item.apply(resolve(item.params, name_params(&item.id).total, total, config));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const B: u64 = 1_000_000_000;

    fn approx(n: Option<u64>, billions: f64) -> bool {
        n.is_some_and(|n| ((n as f64 / 1e9) - billions).abs() < 0.6)
    }

    /// Text configs as published (trimmed to the fields that matter), with their Hub totals.
    fn qwen38_flash_next() -> Value {
        json!({"text_config": {"hidden_size": 2560, "moe_intermediate_size": 640, "num_experts": 512,
            "num_experts_per_tok": 10, "num_hidden_layers": 48, "ngram_vocab_size_base": 20_000_000,
            "mtp_num_hidden_layers": 1, "shared_expert_intermediate_size": 640}})
    }

    #[test]
    fn moe_active_counts_match_published_figures() {
        // gpt-oss-120b: 116.8B total, ~5.1B active.
        let gpt = json!({"hidden_size": 2880, "intermediate_size": 2880, "num_local_experts": 128,
            "experts_per_token": 4, "num_experts_per_tok": 4, "num_hidden_layers": 36});
        assert!(approx(Shape::new(Some(116_829_156_672), config_facts(&gpt)).active, 5.7));
        // Mixtral-8x7B: 46.7B total, 12.9B active.
        let mixtral = json!({"hidden_size": 4096, "intermediate_size": 14336, "num_local_experts": 8,
            "num_experts_per_tok": 2, "num_hidden_layers": 32});
        assert!(approx(Shape::new(Some(46_702_792_704), config_facts(&mixtral)).active, 12.9));
        // Inkling-2-Mini: 26.4B total, ~3.4B active (expert width under `intermediate_size`).
        let inkling = json!({"text_config": {"hidden_size": 2304, "num_hidden_layers": 24, "n_routed_experts": 128,
            "num_experts_per_tok": 8, "n_shared_experts": 0, "intermediate_size": 1152}});
        assert!(approx(Shape::new(Some(26_388_646_440), config_facts(&inkling)).active, 3.5));
        // Qwen3-Coder-Next: 79.7B total, ~3B active; every layer sparse.
        let next = json!({"decoder_sparse_step": 1, "hidden_size": 2048, "intermediate_size": 5120, "mlp_only_layers": [],
            "moe_intermediate_size": 512, "num_experts": 512, "num_experts_per_tok": 10, "num_hidden_layers": 48});
        assert!(approx(Shape::new(Some(79_674_391_296), config_facts(&next)).active, 3.9));
        // Dense configs have no active count.
        let dense = json!({"hidden_size": 5120, "intermediate_size": 17408, "num_hidden_layers": 64});
        assert_eq!(Shape::new(Some(27 * B), config_facts(&dense)), Shape { total: Some(27 * B), active: None, aux: 0 });
    }

    #[test]
    fn lookup_tables_are_neither_streamed_nor_resident() {
        // Qwen3.8-Flash-Next: 180B on the Hub, 51.2B of it the Engram n-gram table, ~6B active by
        // Alibaba's count (~8B here: shared experts, attention, output head).
        let s = Shape::new(Some(179_999_981_459), config_facts(&qwen38_flash_next()));
        assert_eq!(s.aux, 51_200_000_000);
        assert!(approx(s.active, 7.9), "{s:?}");
        // Gemma-4-E4B: 8B total, 2.8B of per-layer embeddings, dense.
        let gemma = json!({"text_config": {"hidden_size": 2560, "hidden_size_per_layer_input": 256, "num_hidden_layers": 42,
            "vocab_size_per_layer_input": 262144, "enable_moe_block": false, "num_experts": null}});
        let g = Shape::new(Some(7_996_156_490), config_facts(&gemma));
        assert_eq!((g.active, g.aux), (None, 2_818_572_288));
        assert!(approx(g.streamed(), 5.2));
        // Hy4-Flash: 63.4B Engram table from per-layer head vocab sizes.
        let hy = json!({"engram_layer_head_vocab_sizes": {"2": [[330_000_000], [0]], "12": [[330_000_000]]},
            "engram_n_embed_per_ngram": 768, "engram_n_head_per_ngram": 8, "hidden_size": 3072});
        assert_eq!(config_facts(&hy).aux, 660_000_000 * 96);
    }

    #[test]
    fn derivatives_take_the_base_models_counts() {
        let facts = Some(config_facts(&qwen38_flash_next()));
        let base = Some(179_999_981_459);
        // A GGUF whose Hub count came from the wrong file (2.99B) takes the base's.
        let q = resolve(Some(2_988_441_600), None, base, facts);
        assert_eq!(q.total, base);
        assert!(approx(q.active, 7.9));
        assert_eq!(q.aux, 51_200_000_000);
        // A REAP-pruned build keeps its own total and the base's active count.
        let pruned = resolve(Some(125_743_653_760), None, base, facts);
        assert_eq!(pruned.total, Some(125_743_653_760));
        assert!(approx(pruned.active, 7.9));
        // No base facts: own count, no active.
        assert_eq!(resolve(Some(7 * B), None, None, None), Shape { total: Some(7 * B), active: None, aux: 0 });
        // A 9B distill whose card names the 1.6T teacher as its base keeps its own count, and
        // the teacher's MoE and tables don't apply to it.
        let distill = resolve(Some(9 * B), Some(9 * B), Some(1_600 * B), facts);
        assert_eq!(distill, Shape { total: Some(9 * B), active: None, aux: 0 });
        // A 4x7B merge (24B in its name) built from a 7B base stays 24B.
        assert_eq!(resolve(Some(24_200_000_000), Some(24 * B), Some(7_240_000_000), None).total, Some(24_200_000_000));
    }

    #[test]
    fn packed_checkpoints_are_incomplete() {
        let facts = Some(config_facts(&qwen38_flash_next()));
        // An NVFP4 checkpoint counting packed bytes (119.6B) can't hold 118B of idle experts plus
        // a 51B table, so the walk goes on to its base.
        assert!(!complete(Some(119_600_000_000), facts));
        assert!(complete(Some(179_999_981_459), facts));
        assert!(!complete(None, facts));
        assert!(complete(Some(27 * B), Some(ConfigFacts::default())));
    }

    #[test]
    fn base_prefers_quantized_tag() {
        let tags = |t: &[&str]| t.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(base_of(&tags(&["base_model:Qwen/X", "base_model:finetune:Org/Y", "base_model:quantized:Qwen/X"])), Some("Qwen/X".into()));
        assert_eq!(base_of(&tags(&["base_model:finetune:Qwen/X"])), Some("Qwen/X".into()));
        assert_eq!(base_of(&tags(&["gguf"])), None);
        assert_eq!(safetensors_total(&json!({"parameters": {"BF16": 35_107_181_936u64}, "total": 664_944})), Some(35_107_181_936));
    }
}
