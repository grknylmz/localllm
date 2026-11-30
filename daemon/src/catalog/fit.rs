//! Hardware fit estimation and quant recommendation, measured against the GPU memory budget
//! (the Metal working-set limit, not total RAM).

use super::shape::Shape;
use super::{Fit, Variant};

pub(crate) const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
/// KV cache and compute buffers at a modest context, as a share of the weights (plus 1 GiB).
pub(crate) const OVERHEAD: f64 = 1.10;
/// Share of the budget a `Fits` model may take, leaving room for longer contexts.
pub(crate) const FITS_SHARE: f64 = 0.90;

const PREFERENCE: [&str; 8] = ["Q4_K_M", "Q4_K_XL", "Q5_K_M", "Q4_K_S", "Q6_K", "Q8_0", "IQ4_XS", "Q4_0"];

/// Weights plus ~10% and 1 GiB for the KV cache and compute buffers at a modest context.
pub fn required_bytes(resident_bytes: u64) -> f64 {
    resident_bytes as f64 * OVERHEAD + GIB
}

/// The part of a weights file that lives on the GPU: lookup tables llama.cpp keeps in host memory
/// (`shape.aux`) are left out, in proportion to their share of the parameters.
pub fn resident_bytes(size_bytes: u64, shape: &Shape) -> u64 {
    match shape.total {
        Some(total) if shape.aux > 0 => (size_bytes as f64 * (total - shape.aux) as f64 / total as f64) as u64,
        _ => size_bytes,
    }
}

/// Sets a variant's GPU requirement and fit verdict.
pub fn assess(v: &mut Variant, shape: &Shape, gpu_budget: u64) {
    let resident = resident_bytes(v.size_bytes, shape);
    v.required_bytes = required_bytes(resident) as u64;
    v.fit = fit(resident, gpu_budget);
}

/// `Fits` leaves ~10% of the budget for longer contexts; `Tight` still loads but leaves little room.
pub fn fit(resident_bytes: u64, gpu_budget: u64) -> Fit {
    let req = required_bytes(resident_bytes);
    let budget = gpu_budget as f64;
    if req <= budget * FITS_SHARE {
        Fit::Fits
    } else if req <= budget {
        Fit::Tight
    } else {
        Fit::TooLarge
    }
}

/// Ollama bare tags report quant "default", which is Q4_K_M in practice.
fn normalized_quant(v: &Variant) -> Option<&str> {
    match v.quant.as_deref() {
        Some("default") => Some("Q4_K_M"),
        q => q,
    }
}

/// Picks a variant among those already [`assess`]ed.
pub fn recommend(variants: &[Variant], gpu_budget: u64) -> Option<String> {
    let fits = |v: &&Variant| v.fit == Fit::Fits;
    let budget = gpu_budget as f64;

    // A higher-precision quant when it takes well under the budget.
    let upgrade = variants
        .iter()
        .filter(|v| matches!(normalized_quant(v), Some("Q6_K" | "Q8_0")))
        .filter(|v| v.required_bytes as f64 <= budget * 0.6)
        .max_by_key(|v| v.size_bytes);
    if let Some(v) = upgrade {
        return Some(v.key.clone());
    }

    for pref in PREFERENCE {
        if let Some(v) = variants.iter().filter(fits).find(|v| normalized_quant(v) == Some(pref)) {
            return Some(v.key.clone());
        }
    }

    variants.iter().filter(fits).min_by_key(|v| v.size_bytes).map(|v| v.key.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(quant: &str, size: u64) -> Variant {
        Variant {
            key: quant.into(),
            quant: Some(quant.into()),
            files: vec![],
            size_bytes: size,
            required_bytes: 0,
            mmproj: None,
            fit: Fit::Fits,
            params: None,
            est_tps: None,
        }
    }

    fn assessed(mut vars: Vec<Variant>, shape: &Shape, budget: u64) -> Vec<Variant> {
        vars.iter_mut().for_each(|v| assess(v, shape, budget));
        vars
    }

    #[test]
    fn recommends_upgrade_or_q4() {
        let gb = 1_000_000_000u64;
        let gib = 1024 * 1024 * 1024u64;
        let vars = || vec![v("Q4_K_M", 25 * gb / 10), v("Q8_0", 43 * gb / 10), v("BF16", 8 * gb)];
        let none = Shape::default();
        assert_eq!(recommend(&assessed(vars(), &none, 16 * gib), 16 * gib).as_deref(), Some("Q8_0"));
        assert_eq!(recommend(&assessed(vars(), &none, 8 * gib), 8 * gib).as_deref(), Some("Q4_K_M"));
    }

    #[test]
    fn falls_back_to_smallest_fitting_or_none() {
        let gib = 1024 * 1024 * 1024u64;
        let none = Shape::default();
        let vars = assessed(vec![v("Q3_K_S", 2 * gib), v("Q2_K", gib)], &none, 8 * gib);
        assert_eq!(recommend(&vars, 8 * gib).as_deref(), Some("Q2_K"));
        assert_eq!(recommend(&assessed(vec![v("F32", 100 * gib)], &none, 8 * gib), 8 * gib), None);
    }

    #[test]
    fn host_side_lookup_tables_do_not_count_against_the_gpu() {
        // Qwen3.8-Flash-Next on a 128 GB M5 Max: 51.2B of its 180B parameters are the Engram table.
        let budget = 110_100 * 1024 * 1024;
        let gb = 1_000_000_000u64;
        let qfn = Shape { total: Some(180 * gb), active: Some(10 * gb), aux: 51_200_000_000 };
        let vars = || vec![v("IQ4_XS", 93_700_000_000), v("Q4_K_XL", 111_300_000_000), v("Q8_0", 188_200_000_000)];
        let with_tables = assessed(vars(), &qfn, budget);
        assert_eq!(with_tables.iter().map(|v| v.fit).collect::<Vec<_>>(), [Fit::Fits, Fit::Fits, Fit::TooLarge]);
        assert_eq!(recommend(&with_tables, budget).as_deref(), Some("Q4_K_XL"));
        assert!(with_tables[1].required_bytes < 90 * gb, "{}", with_tables[1].required_bytes);
        // Without the table share the same file would not load.
        let size_only = assessed(vars(), &Shape { aux: 0, ..qfn }, budget);
        assert_eq!(size_only[1].fit, Fit::TooLarge);
    }

    #[test]
    fn fit_is_measured_against_the_gpu_budget() {
        let gib = 1024 * 1024 * 1024u64;
        // 128 GB Mac with the default ~107.5 GiB Metal limit: a 90 GiB model fits now
        // (it was "too large" under the old 70%-of-RAM rule).
        let budget = 110_100 * 1024 * 1024;
        assert_eq!(fit(80 * gib, budget), Fit::Fits);
        assert_eq!(fit(92 * gib, budget), Fit::Tight);
        assert_eq!(fit(100 * gib, budget), Fit::TooLarge);
    }
}
