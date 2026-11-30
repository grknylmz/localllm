//! Decode speed estimates from memory bandwidth: every generated token streams the (active) weights
//! once, so tokens/s ≈ bandwidth × efficiency / bytes read per token.

use super::fit::{self, FITS_SHARE, GIB, OVERHEAD};
use super::params::{mlx_bits, name_params};
use super::shape::Shape;
use super::{CatalogItem, Fit};

/// Average bits per weight of Q4_K_M.
pub const GGUF_DEFAULT_BITS: f64 = 4.85;
/// The smallest GGUF quant class a model still runs well at (Q3_K_M / unsloth UD-Q3_K_XL average
/// ~3.8 bits): a model "fits this Mac" when it fits at this size.
pub const GGUF_FLOOR_BITS: f64 = 3.8;
pub const MLX_DEFAULT_BITS: f64 = 4.0;
/// Group-64 scales and biases add about half a bit per weight.
const MLX_SCALE_BITS: f64 = 0.5;
/// Share of peak bandwidth a dense decode reaches. Measured on an M5 Max (614 GB/s): MLX
/// Qwen3.6-27B 8-bit at 17.2 tok/s and Nanbeige4.3-33B 4-bit at 28.8 tok/s (81–87%); llama.cpp
/// decodes the same models 10–15% slower.
const EFFICIENCY_GGUF: f64 = 0.72;
const EFFICIENCY_MLX: f64 = 0.82;
/// MoE decode reaches about half the dense share (routing, scattered expert reads): on an M5 Max
/// Qwen3.8-Flash-Next (~8B active by config) runs 47–60 tok/s at 4-bit (46 on llama.cpp), and
/// gpt-oss-120b (~5.7B) about 90 on MLX.
const MOE_FACTOR: f64 = 0.5;
/// Fixed time per generated token (sampling, kernel launches) that small models can't stream
/// away: M5 Max runs of 4–8B 8-bit models land 1–2.3 ms per token above their bandwidth time.
const TOKEN_OVERHEAD_S: f64 = 0.0015;

pub fn bytes_per_param(format: &str, name: &str) -> f64 {
    if format == "mlx" {
        (mlx_bits(name).map_or(MLX_DEFAULT_BITS, f64::from) + MLX_SCALE_BITS) / 8.0
    } else {
        GGUF_DEFAULT_BITS / 8.0
    }
}

/// Bytes per parameter of the smallest build worth running: an MLX repo is one fixed width, a
/// GGUF repo offers a range of quants down to [`GGUF_FLOOR_BITS`].
fn floor_bytes_per_param(format: &str, name: &str) -> f64 {
    if format == "mlx" {
        bytes_per_param(format, name)
    } else {
        GGUF_FLOOR_BITS / 8.0
    }
}

/// Tokens/s rounded to one decimal: the time to stream a token's bytes plus a fixed overhead.
pub fn decode_tps(bandwidth_gbps: f64, bytes_per_token: f64, format: &str, moe: bool) -> f64 {
    let eff = if format == "mlx" { EFFICIENCY_MLX } else { EFFICIENCY_GGUF } * if moe { MOE_FACTOR } else { 1.0 };
    let secs = bytes_per_token / (bandwidth_gbps * 1e9 * eff) + TOKEN_OVERHEAD_S;
    (10.0 / secs).round() / 10.0
}

/// Estimate for a model at the format's default quantization.
pub fn shape_tps(shape: &Shape, format: &str, name: &str, bandwidth: Option<f64>) -> Option<f64> {
    let n = shape.streamed()?;
    Some(decode_tps(bandwidth?, n as f64 * bytes_per_param(format, name), format, shape.active.is_some()))
}

/// Estimate for a search result at the format's default quantization.
pub fn item_tps(item: &CatalogItem, bandwidth: Option<f64>) -> Option<f64> {
    shape_tps(&item.shape(), item.format, &item.id, bandwidth)
}

/// Estimate for a downloadable variant: it streams the share of its file that the model reads per
/// token (active experts, no lookup tables). Without a known shape, an `A3B`-style name decides.
pub fn variant_tps(size_bytes: u64, shape: &Shape, name: &str, format: &str, bandwidth: Option<f64>) -> Option<f64> {
    let bw = bandwidth?;
    if size_bytes == 0 {
        return None;
    }
    let (share, moe) = match (shape.total, shape.streamed()) {
        (Some(t), Some(n)) => (n as f64 / t as f64, shape.active.is_some()),
        _ => match name_params(name) {
            super::params::NameParams { total: Some(t), active: Some(a) } if a < t => (a as f64 / t as f64, true),
            _ => (1.0, false),
        },
    };
    Some(decode_tps(bw, size_bytes as f64 * share, format, moe))
}

/// Largest GPU-resident parameter count that still gets `Fit::Fits` at [`GGUF_FLOOR_BITS`] (the
/// inverse of `fit::fit`).
pub fn fits_max_params(gpu_budget: u64) -> Option<u64> {
    let max_weights = (gpu_budget as f64 * FITS_SHARE - GIB) / OVERHEAD;
    (max_weights > 0.0).then(|| (max_weights / (GGUF_FLOOR_BITS / 8.0)) as u64)
}

/// Fit of a model's smallest usable build: GPU-resident parameters (lookup tables excluded) at the
/// floor width for its format. `None` without a parameter count.
pub fn model_fit(shape: &Shape, format: &str, name: &str, gpu_budget: u64) -> Option<Fit> {
    let resident = shape.total?.checked_sub(shape.aux)?;
    Some(fit::fit((resident as f64 * floor_bytes_per_param(format, name)) as u64, gpu_budget))
}

#[cfg(test)]
mod tests {
    use super::*;

    const B: u64 = 1_000_000_000;
    const M5_MAX: f64 = 614.0;

    fn within(tps: Option<f64>, lo: f64, hi: f64) -> bool {
        tps.is_some_and(|t| (lo..=hi).contains(&t))
    }

    #[test]
    fn dense_estimates_track_m5_max_measurements() {
        let dense = |total| Shape { total: Some(total), active: None, aux: 0 };
        // Qwen3.6-27B 8-bit MLX: 17.2 tok/s measured.
        assert!(within(shape_tps(&dense(27 * B), "mlx", "Qwen3.6-27B-8bit", Some(M5_MAX)), 15.0, 19.0));
        // Nanbeige4.3-33B 4-bit MLX: 28.8 tok/s measured.
        assert!(within(shape_tps(&dense(33 * B), "mlx", "Nanbeige4.3-33B-4bit", Some(M5_MAX)), 25.0, 31.0));
        // A 29 GB Q8_0 GGUF of a 27B model decodes a little slower than MLX.
        assert!(within(variant_tps(29 * B, &dense(27 * B), "x", "gguf", Some(M5_MAX)), 13.0, 17.0));
    }

    #[test]
    fn moe_estimates_follow_active_parameters() {
        // Qwen3.8-Flash-Next: 180B total, 51.2B Engram table, ~7.9B active by config.
        let qfn = Shape { total: Some(180 * B), active: Some(7_900_000_000), aux: 51_200_000_000 };
        // 4-bit MLX measured 47–60 tok/s; llama.cpp IQ4_NL (~94 GB) 46 tok/s.
        assert!(within(shape_tps(&qfn, "mlx", "Qwen3.8-Flash-Next-4bit", Some(M5_MAX)), 40.0, 65.0));
        assert!(within(variant_tps(93_700_000_000, &qfn, "x", "gguf", Some(M5_MAX)), 38.0, 60.0));
        // gpt-oss-120b MXFP4 (63 GB, ~5.7B of 116.8B active): ~90 tok/s measured on MLX, less on llama.cpp.
        let gpt = Shape { total: Some(116_800_000_000), active: Some(5_750_000_000), aux: 0 };
        assert!(within(variant_tps(63_400_000_000, &gpt, "x", "gguf", Some(M5_MAX)), 55.0, 100.0));
        // Tiny models are capped by per-token overhead, not by bandwidth.
        let tiny = Shape { total: Some(135_000_000), active: None, aux: 0 };
        assert!(within(shape_tps(&tiny, "gguf", "SmolLM2-135M", Some(M5_MAX)), 300.0, 700.0));
        // Name-only fallback still treats `A3B` as MoE.
        let by_name = variant_tps(18 * B, &Shape::default(), "Qwen3-30B-A3B", "gguf", Some(M5_MAX));
        assert_eq!(by_name, Some(decode_tps(M5_MAX, 1.8e9, "gguf", true)));
        assert_eq!(variant_tps(18 * B, &qfn, "x", "gguf", None), None);
    }

    #[test]
    fn fits_means_a_usable_quant_fits() {
        let budget = 110_100 * 1024 * 1024; // 128 GB M5 Max
        let cap = fits_max_params(budget).unwrap();
        assert!((1.9e11..2.05e11).contains(&(cap as f64)), "{cap}");
        let size = (cap as f64 * GGUF_FLOOR_BITS / 8.0) as u64;
        assert_eq!(fit::fit(size, budget), Fit::Fits);
        assert_eq!(fits_max_params(GIB as u64), None);
        // Qwen3.8-Flash-Next fits (its n-gram table stays in host memory); a dense 235B does not.
        let qfn = Shape { total: Some(180 * B), active: None, aux: 51_200_000_000 };
        assert_eq!(model_fit(&qfn, "gguf", "x", budget), Some(Fit::Fits));
        let big = Shape { total: Some(235 * B), active: None, aux: 0 };
        assert_eq!(model_fit(&big, "gguf", "x", budget), Some(Fit::TooLarge));
        // An 8-bit MLX build of a 120B model is judged at 8 bits.
        let dense120 = Shape { total: Some(120 * B), active: None, aux: 0 };
        assert_eq!(model_fit(&dense120, "mlx", "x-8bit", budget), Some(Fit::TooLarge));
        assert_eq!(model_fit(&dense120, "mlx", "x-4bit", budget), Some(Fit::Fits));
    }
}
