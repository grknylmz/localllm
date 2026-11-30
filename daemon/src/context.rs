//! Context-window sizing: GPU memory a model needs at a given context length, the largest context
//! that fits the GPU budget, and the default context for newly added models.
//!
//! For GGUF models the memory curve comes from llama.cpp itself: `llama-server` projects its device
//! memory (weights + KV cache + compute buffers) before loading any tensors, so two short probe
//! runs at different context sizes give an exact linear model. KV-only estimates are wrong in
//! both directions: hybrid/sliding-window models need far less KV than the attention shape
//! suggests, while compute buffers grow with the context and can be as large as the KV cache.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

const MIB: f64 = 1024.0 * 1024.0;
const GIB: f64 = 1024.0 * MIB;
/// New models default to at most this many tokens: bigger windows fit on large Macs but make every
/// long prompt slower to process, so users opt in from the Library or the chat's model line.
pub const DEFAULT_CTX_CAP: i64 = 32_768;
/// Used when nothing is known about the model's memory curve.
const FALLBACK_CTX: i64 = 8_192;
const MIN_CTX: i64 = 2_048;
const PROBE_LOW_CTX: i64 = 4_096;
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// Device memory as a function of context length: `base + per_token × ctx` bytes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MemoryModel {
    pub base: f64,
    pub per_token: f64,
    /// Measured by llama.cpp (true) or estimated from weights and KV size (false).
    pub exact: bool,
}

impl MemoryModel {
    /// Fallback when llama.cpp cannot be probed (MLX, or the probe failed). For llama.cpp the
    /// compute buffers scale with the context about as much as the KV cache, so count it twice;
    /// MLX allocates its cache lazily and has no context-sized compute buffers.
    pub fn estimate(weights: u64, kv_per_token: Option<u64>, mlx: bool) -> Option<Self> {
        let kv = kv_per_token.filter(|k| *k > 0)? as f64;
        Some(MemoryModel {
            base: weights as f64 * 1.05 + GIB,
            per_token: if mlx { kv } else { kv * 2.0 },
            exact: false,
        })
    }

    pub fn required(&self, ctx: i64) -> u64 {
        (self.base + self.per_token * ctx.max(0) as f64) as u64
    }

    /// Largest context (multiple of 1024, at most `ctx_max`) that fits; 0 if the weights alone don't.
    pub fn max_ctx(&self, gpu_budget: u64, ctx_max: Option<i64>) -> i64 {
        let free = usable_budget(gpu_budget) - self.base;
        let tokens = if free <= 0.0 || self.per_token <= 0.0 { 0 } else { (free / self.per_token) as i64 / 1024 * 1024 };
        match ctx_max {
            Some(m) if m > 0 => tokens.min(m),
            _ => tokens,
        }
    }
}

/// Matches llama.cpp's own fit target (1 GiB free) plus 3% for other apps' GPU memory.
pub fn usable_budget(gpu_budget: u64) -> f64 {
    gpu_budget as f64 * 0.97 - GIB
}

static PROBED: LazyLock<Mutex<HashMap<String, Option<MemoryModel>>>> = LazyLock::new(Default::default);
/// One probe at a time: concurrent model lists must not probe (or crash on) the same file twice.
static PROBE_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);
const CACHE_FILE: &str = "memory-curves.json";

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredCurve {
    base: f64,
    per_token: f64,
}

/// Results survive restarts, keyed by file identity: probing is slow for big models, and a model
/// whose architecture crashes llama.cpp's fit step must not be retried at every launch.
fn load_cache(dir: &Path) -> HashMap<String, Option<MemoryModel>> {
    let Ok(bytes) = std::fs::read(dir.join(CACHE_FILE)) else { return HashMap::new() };
    let stored: HashMap<String, Option<StoredCurve>> = serde_json::from_slice(&bytes).unwrap_or_default();
    stored
        .into_iter()
        .map(|(k, v)| (k, v.map(|c| MemoryModel { base: c.base, per_token: c.per_token, exact: true })))
        .collect()
}

fn save_cache(dir: &Path, cache: &HashMap<String, Option<MemoryModel>>) {
    let stored: HashMap<&String, Option<StoredCurve>> =
        cache.iter().map(|(k, v)| (k, v.map(|m| StoredCurve { base: m.base, per_token: m.per_token }))).collect();
    if let Ok(json) = serde_json::to_vec_pretty(&stored) {
        let _ = std::fs::create_dir_all(dir);
        let tmp = dir.join(format!("{CACHE_FILE}.tmp"));
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(tmp, dir.join(CACHE_FILE));
        }
    }
}

/// Cache key: path plus size and modification time, so a replaced file is measured again.
fn file_key(model_path: &str, mmproj: Option<&str>) -> String {
    let id = std::fs::metadata(model_path)
        .map(|m| {
            let mtime = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
            format!("{}:{mtime}", m.len())
        })
        .unwrap_or_default();
    format!("{model_path}|{}|{id}", mmproj.unwrap_or(""))
}

/// Parses llama.cpp's fit log line: "projected to use 61055 MiB of device memory vs. …".
fn parse_projection(line: &str) -> Option<f64> {
    let rest = line.split("projected to use ").nth(1)?;
    let mib: f64 = rest.split_whitespace().next()?.parse().ok()?;
    rest.contains("MiB of device memory").then_some(mib * MIB)
}

/// Runs `llama-server` just long enough to print its device-memory projection for `ctx`.
async fn probe_projection(llama_server: &Path, model: &str, mmproj: Option<&str>, ctx: i64) -> Option<f64> {
    let mut cmd = Command::new(llama_server);
    // The probe is killed right after the projection, long before the server binds its port.
    let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port().to_string();
    cmd.args(["-m", model, "-c", &ctx.to_string(), "--fit", "on", "--host", "127.0.0.1", "--port", &port, "-v"]);
    if let Some(mm) = mmproj {
        cmd.args(["--mmproj", mm]);
    }
    if let Some(dir) = llama_server.parent() {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = cmd.spawn().ok()?;
    let mut lines = BufReader::new(child.stderr.take()?).lines();
    let found = tokio::time::timeout(PROBE_TIMEOUT, async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(bytes) = parse_projection(&line) {
                return Some(bytes);
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    let _ = child.kill().await;
    found
}

/// Device-memory curve for a model, measured once by llama.cpp and cached (estimated for MLX or
/// when probing fails).
pub async fn memory_model(
    llama_server: &Path,
    cache_dir: &Path,
    model_path: &str,
    mmproj: Option<&str>,
    format: &str,
    weights: u64,
    kv_per_token: Option<u64>,
    ctx_max: Option<i64>,
) -> Option<MemoryModel> {
    if format == "mlx" {
        return MemoryModel::estimate(weights, kv_per_token, true);
    }
    let estimate = || MemoryModel::estimate(weights, kv_per_token, false);
    let key = file_key(model_path, mmproj);
    let cached = |key: &str| -> Option<Option<MemoryModel>> {
        let mut map = PROBED.lock().unwrap();
        if map.is_empty() {
            *map = load_cache(cache_dir);
        }
        map.get(key).copied()
    };
    if let Some(m) = cached(&key) {
        return m.or_else(estimate);
    }
    let _probe = PROBE_LOCK.lock().await;
    if let Some(m) = cached(&key) {
        return m.or_else(estimate);
    }
    let high = ctx_max.filter(|m| *m > PROBE_LOW_CTX).unwrap_or(131_072);
    let low = probe_projection(llama_server, model_path, mmproj, PROBE_LOW_CTX).await;
    let high_bytes = match low {
        Some(_) => probe_projection(llama_server, model_path, mmproj, high).await,
        None => None,
    };
    let measured = match (low, high_bytes) {
        (Some(lo), Some(hi)) if hi > lo => {
            let per_token = (hi - lo) / (high - PROBE_LOW_CTX) as f64;
            Some(MemoryModel { base: lo - per_token * PROBE_LOW_CTX as f64, per_token, exact: true })
        }
        _ => None,
    };
    match measured {
        Some(m) => tracing::info!(model = model_path, base_gib = m.base / GIB, per_token_kib = m.per_token / 1024.0, "measured memory curve"),
        None => tracing::warn!(model = model_path, "llama.cpp memory probe failed; using an estimate"),
    }
    let mut map = PROBED.lock().unwrap();
    map.insert(key, measured);
    save_cache(cache_dir, &map);
    measured.or_else(estimate)
}

/// Context for a newly added model: as large as fits, capped at [`DEFAULT_CTX_CAP`] and the model's
/// maximum; 8k when nothing is known.
pub fn default_ctx(mem: Option<MemoryModel>, gpu_budget: u64, ctx_max: Option<i64>) -> i64 {
    let model_max = ctx_max.filter(|m| *m > 0).unwrap_or(i64::MAX);
    let fit = mem.map_or(FALLBACK_CTX, |m| m.max_ctx(gpu_budget, ctx_max));
    fit.min(DEFAULT_CTX_CAP).min(model_max).max(MIN_CTX.min(model_max))
}

/// Human-readable token count: 704k, 32k, 2048.
pub fn fmt_tokens(t: i64) -> String {
    if t >= 1024 && t % 1024 == 0 { format!("{}k", t / 1024) } else { t.to_string() }
}

/// `Err(message)` when the model at `ctx` tokens would exceed the GPU budget.
pub fn check_fits(mem: Option<MemoryModel>, gpu_budget: u64, ctx_max: Option<i64>, ctx: i64) -> Result<(), String> {
    let Some(mem) = mem else { return Ok(()) };
    let max = mem.max_ctx(gpu_budget, ctx_max);
    if ctx <= max {
        return Ok(());
    }
    let need = mem.required(ctx) as f64 / GIB;
    let budget = gpu_budget as f64 / GIB;
    Err(if max < MIN_CTX {
        format!("Not enough GPU memory: this model needs ~{need:.0} GB but the GPU budget is {budget:.0} GB, even with a minimal context.")
    } else {
        format!(
            "Context {} needs ~{need:.0} GB of GPU memory (budget {budget:.0} GB). The largest context that fits is {}.",
            fmt_tokens(ctx),
            fmt_tokens(max)
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Measured with llama-server b12774 for Inkling-2-Mini-Uncensored Q8_0 (26.5 GB weights) on a
    /// 120,832 MiB Metal device: 165,267 MiB projected at 1,048,576 tokens, and llama.cpp's own fit
    /// reduced the context to 704,000 tokens to save 45,465 MiB.
    fn inkling() -> MemoryModel {
        let per_token = 45_465.0 * MIB / (1_048_576 - 704_000) as f64;
        MemoryModel { base: 165_267.0 * MIB - per_token * 1_048_576.0, per_token, exact: true }
    }
    const BUDGET: u64 = 120_832 * 1024 * 1024;

    #[test]
    fn rejects_the_reported_877k_inkling_context() {
        let m = inkling();
        let max = m.max_ctx(BUDGET, Some(1_048_576));
        // llama.cpp's own answer is 704,000 with a 1 GiB margin; ours also keeps 3% for other apps.
        assert!((640 * 1024..=704_000).contains(&max), "max={max}");
        assert_eq!(max % 1024, 0);
        assert!(m.required(898_048) > BUDGET, "877k must exceed the device");
        let err = check_fits(Some(m), BUDGET, Some(1_048_576), 898_048).unwrap_err();
        assert!(err.contains("877k") && err.contains("largest context that fits"), "{err}");
        assert!(check_fits(Some(m), BUDGET, Some(1_048_576), max).is_ok());
    }

    #[test]
    fn kv_only_guesses_are_replaced_by_the_measured_curve() {
        // The old estimate (weights + 96 KiB KV per token) claimed ~909k would fit.
        let estimate = MemoryModel::estimate(28_461_905_376, Some(98_304), false).unwrap();
        assert!(estimate.max_ctx(BUDGET, None) < 704_000, "fallback must be conservative");
        assert!(!estimate.exact);
    }

    #[test]
    fn default_is_capped_and_respects_model_max_and_unknowns() {
        let m = inkling();
        assert_eq!(default_ctx(Some(m), BUDGET, Some(1_048_576)), DEFAULT_CTX_CAP);
        assert_eq!(default_ctx(Some(m), BUDGET, Some(4096)), 4096);
        assert_eq!(default_ctx(None, BUDGET, Some(40_960)), FALLBACK_CTX);
        let tight = default_ctx(Some(m), 32 * 1024 * 1024 * 1024, Some(1_048_576));
        assert!((MIN_CTX..DEFAULT_CTX_CAP).contains(&tight), "tight={tight}");
    }

    #[test]
    fn probe_results_and_failures_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("llctx-cache-{}", std::process::id()));
        let mut cache = HashMap::new();
        cache.insert("a.gguf||1:2".to_string(), Some(inkling()));
        cache.insert("crashes.gguf||3:4".to_string(), None); // fit step segfaulted: never retried
        save_cache(&dir, &cache);
        let loaded = load_cache(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        let a = loaded["a.gguf||1:2"].unwrap();
        assert!((a.per_token - inkling().per_token).abs() < 1e-6 && a.exact);
        assert_eq!(loaded["crashes.gguf||3:4"], None);
        assert!(file_key("/nonexistent.gguf", None).ends_with('|'), "missing files still get a key");
    }

    #[test]
    fn parses_llama_cpp_projection_line() {
        let l = "0.00.184.609 I common_params_fit_impl: projected to use 61055 MiB of device memory vs. 120831 MiB of free device memory";
        assert_eq!(parse_projection(l), Some(61_055.0 * MIB));
        assert_eq!(parse_projection("I llama_context: n_ctx = 8192"), None);
        assert_eq!(fmt_tokens(704 * 1024), "704k");
    }
}
