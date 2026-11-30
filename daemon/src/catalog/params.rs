//! Parameter counts and MLX bit widths read from model names (`Qwen3-30B-A3B`, `gemma-3-270m`, `4bit`).

use std::sync::LazyLock;

use regex::Regex;

/// A size like `30B`/`270m` standing alone; a letter or digit before it (`A3B`, `4bit`) disqualifies it.
static TOTAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)([bm])(?:$|[^a-z0-9])").unwrap());
/// MoE active parameters: `A3B`.
static ACTIVE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|[^a-z0-9.])a(\d+(?:\.\d+)?)b(?:$|[^a-z0-9])").unwrap());
/// Llama-4 style `17B-16E`: the size is the active count per token, not the total.
static EXPERTS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b-\d+e(?:$|[^a-z0-9])").unwrap());
static BITS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(\d{1,2})[-_]?bit").unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct NameParams {
    pub total: Option<u64>,
    pub active: Option<u64>,
}

fn count(num: &str, unit: f64) -> Option<u64> {
    num.parse::<f64>().ok().map(|n| (n * unit).round() as u64).filter(|n| *n > 0)
}

pub fn name_params(name: &str) -> NameParams {
    if let Some(c) = EXPERTS_RE.captures(name) {
        return NameParams { total: None, active: count(&c[1], 1e9) };
    }
    let total = TOTAL_RE.captures(name).and_then(|c| {
        let unit = if c[2].eq_ignore_ascii_case("b") { 1e9 } else { 1e6 };
        count(&c[1], unit)
    });
    // `0.1B-A0.1B` names a dense model; an active count is only meaningful below the total.
    let active = ACTIVE_RE.captures(name).and_then(|c| count(&c[1], 1e9)).filter(|a| total.is_none_or(|t| *a < t));
    NameParams { total, active }
}

/// Whether two parameter counts describe the same model (within 3×); Hub metadata read from a
/// projector, draft or lookup-table file is off by far more.
pub fn consistent(a: u64, b: u64) -> bool {
    a.saturating_mul(3) >= b && b.saturating_mul(3) >= a
}

/// The metadata count unless the size in the name contradicts it; then the name's.
pub fn plausible_total(name: Option<u64>, metadata: Option<u64>) -> Option<u64> {
    match (name, metadata) {
        (Some(n), Some(m)) if consistent(n, m) => Some(m),
        (Some(n), _) => Some(n),
        (None, m) => m,
    }
}

/// Quantization bits of an MLX conversion (`-4bit`, `8-bit`).
pub fn mlx_bits(name: &str) -> Option<u32> {
    BITS_RE.captures(name).and_then(|c| c[1].parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn np(total: Option<u64>, active: Option<u64>) -> NameParams {
        NameParams { total, active }
    }

    #[test]
    fn parses_names() {
        assert_eq!(name_params("Qwen3-30B-A3B-GGUF"), np(Some(30_000_000_000), Some(3_000_000_000)));
        assert_eq!(name_params("gemma-3-270m-it"), np(Some(270_000_000), None));
        assert_eq!(name_params("mlx-community/Qwen2.5-7B-Instruct-4bit"), np(Some(7_000_000_000), None));
        assert_eq!(mlx_bits("mlx-community/Qwen2.5-7B-Instruct-4bit"), Some(4));
        assert_eq!(name_params("Ornith-1.5-35B-A3B"), np(Some(35_000_000_000), Some(3_000_000_000)));
        assert_eq!(name_params("Llama-3.1-8B-Instruct"), np(Some(8_000_000_000), None));
        assert_eq!(name_params("audio.cpp-gguf"), np(None, None));
        assert_eq!(mlx_bits("audio.cpp-gguf"), None);
        assert_eq!(name_params("30b-a3b-q4_K_M"), np(Some(30_000_000_000), Some(3_000_000_000)));
        assert_eq!(name_params("meta-llama/Llama-4-Scout-17B-16E-Instruct"), np(None, Some(17_000_000_000)));
    }

    #[test]
    fn implausible_metadata_loses_to_the_name() {
        // Hub `safetensors.total` of ornith-ai/Ornith-1.0-35B is 664,944.
        assert_eq!(plausible_total(Some(35_000_000_000), Some(664_944)), Some(35_000_000_000));
        assert_eq!(plausible_total(Some(30_000_000_000), Some(30_532_122_624)), Some(30_532_122_624));
        assert_eq!(plausible_total(None, Some(176_943_899_520)), Some(176_943_899_520));
        assert_eq!(plausible_total(Some(8_000_000_000), None), Some(8_000_000_000));
        // An `A<n>B` no smaller than the total is not an MoE active count.
        assert_eq!(name_params("GLM-5.3-Flash-0.1B-A0.1B-F16.gguf"), NameParams { total: Some(100_000_000), active: None });
    }
}
