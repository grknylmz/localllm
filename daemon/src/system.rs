//! Host facts and the GPU memory budget.
//!
//! On Apple Silicon the GPU may wire only part of unified memory: Metal's recommended working-set
//! size (the `iogpu.wired_limit_mb` sysctl when set, otherwise a macOS default of roughly
//! 75–84% of RAM). That limit, not total RAM, decides what a model can load, so the budget is
//! read from llama.cpp's own device probe and refreshed when the user changes the limit.

use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use axum::extract::State;
use axum::Json;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::settings::{delete_setting, get_setting, set_setting};
use crate::state::{AppState, Shared};

const MIB: u64 = 1024 * 1024;
/// Memory always left to macOS and other apps when raising the limit.
const MIN_SYSTEM_RESERVE: u64 = 4 * 1024 * MIB;
/// Settings key holding the limit the user applied (macOS forgets it at restart).
const SAVED_LIMIT_KEY: &str = "gpu_wired_limit_mb";

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum BudgetSource {
    /// Metal's working-set limit as reported by llama.cpp.
    Metal,
    /// `iogpu.wired_limit_mb` (device probe unavailable).
    Sysctl,
    /// 70% of RAM: neither probe worked.
    Estimate,
}

#[derive(Debug, Clone, Copy)]
pub struct GpuBudget {
    pub bytes: u64,
    pub source: BudgetSource,
}

static METAL_DEVICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"MTL\d+:[^(]*\((\d+) MiB,").unwrap());

/// Total MiB of the first Metal device in `llama-server --list-devices` output.
fn parse_metal_mib(output: &str) -> Option<u64> {
    METAL_DEVICE.captures(output).and_then(|c| c[1].parse().ok()).filter(|n| *n > 0)
}

pub(crate) async fn sysctl(name: &str) -> Option<String> {
    let out = tokio::process::Command::new("/usr/sbin/sysctl").args(["-n", name]).output().await.ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `iogpu.wired_limit_mb`; 0 means the macOS default is in effect.
async fn wired_limit_mb() -> u64 {
    sysctl("iogpu.wired_limit_mb").await.and_then(|v| v.parse().ok()).unwrap_or(0)
}

static GPU_CORES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""gpu-core-count" = (\d+)"#).unwrap());
static APPLE_CHIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^Apple M(\d+)(?: (Pro|Max|Ultra))?\b").unwrap());

/// Unified memory bandwidth (GB/s) from Apple's specs; binned Max chips (<40 GPU cores) are slower.
pub fn bandwidth_gbps(chip: &str, gpu_cores: Option<u32>, total_ram: u64) -> Option<f64> {
    let c = APPLE_CHIP.captures(chip)?;
    let generation: u32 = c[1].parse().ok()?;
    let binned = gpu_cores.is_some_and(|n| n < 40);
    Some(match (generation, c.get(2).map(|m| m.as_str())) {
        (1, None) => 68.0,
        (1 | 2, Some("Pro")) => 200.0,
        (1 | 2, Some("Max")) => 400.0,
        (1 | 2, Some("Ultra")) => 800.0,
        (2 | 3, None) => 100.0,
        (3, Some("Pro")) => 150.0,
        (3, Some("Max")) => if binned { 300.0 } else { 400.0 },
        (3, Some("Ultra")) => 819.0,
        (4, None) => 120.0,
        (4, Some("Pro")) => 273.0,
        (4, Some("Max")) => if binned { 410.0 } else { 546.0 },
        (5, None) => 153.0,
        (5, Some("Pro")) => 307.0,
        (5, Some("Max")) => if binned { 460.0 } else { 614.0 },
        (5, Some("Ultra")) => 1228.0,
        (6, None) => if total_ram <= 16 * 1024 * MIB { 153.0 } else { 170.0 },
        _ => return None,
    })
}

async fn gpu_core_count() -> Option<u32> {
    let out = tokio::process::Command::new("/usr/sbin/ioreg").args(["-rc", "AGXAccelerator", "-d1"]).output().await.ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    GPU_CORES.captures(&text).and_then(|c| c[1].parse().ok())
}

pub async fn probe_bandwidth(total_ram: u64) -> Option<f64> {
    let chip = sysctl("machdep.cpu.brand_string").await?;
    bandwidth_gbps(&chip, gpu_core_count().await, total_ram)
}

/// Asks the bundled llama-server for the Metal device limit; falls back to the sysctl, then 70% of RAM.
pub async fn probe_gpu_budget(llama_server: &Path, total_ram: u64) -> GpuBudget {
    let mut cmd = tokio::process::Command::new(llama_server);
    cmd.arg("--list-devices").kill_on_drop(true);
    if let Some(dir) = llama_server.parent() {
        cmd.current_dir(dir);
    }
    if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        if let Some(mib) = parse_metal_mib(&text) {
            return GpuBudget { bytes: mib * MIB, source: BudgetSource::Metal };
        }
        tracing::warn!("no Metal device in llama-server --list-devices output");
    }
    match wired_limit_mb().await {
        0 => GpuBudget { bytes: (total_ram as f64 * 0.70) as u64, source: BudgetSource::Estimate },
        mb => GpuBudget { bytes: mb * MIB, source: BudgetSource::Sysctl },
    }
}

pub async fn refresh_gpu_budget(s: &AppState) -> GpuBudget {
    let b = probe_gpu_budget(s.runtime.llama_server(), s.total_ram).await;
    *s.gpu_budget.write().unwrap() = b;
    tracing::info!(bytes = b.bytes, source = ?b.source, "GPU budget");
    b
}

#[derive(Serialize)]
pub struct SystemInfo {
    chip: String,
    total_ram_bytes: u64,
    /// Memory the GPU may use for models (Metal working-set limit).
    gpu_budget_bytes: u64,
    gpu_budget_source: BudgetSource,
    /// Current `iogpu.wired_limit_mb` (0 = macOS default).
    gpu_wired_limit_mb: u64,
    /// Limit the user applied from LocalLLM, if any; differs from the current one after a restart.
    gpu_saved_limit_mb: Option<u64>,
    /// Highest limit LocalLLM will set (RAM minus a 4 GiB reserve for macOS).
    gpu_max_limit_mb: u64,
    /// Unified memory bandwidth from the chip's specs; `None` off known Apple Silicon.
    memory_bandwidth_gbps: Option<f64>,
    free_disk_bytes: u64,
    uptime_secs: u64,
}

async fn info(s: &AppState) -> ApiResult<SystemInfo> {
    let chip = sysctl("machdep.cpu.brand_string").await.filter(|c| !c.is_empty()).unwrap_or_else(|| "Unknown".into());
    let budget = *s.gpu_budget.read().unwrap();
    Ok(SystemInfo {
        chip,
        total_ram_bytes: s.total_ram,
        gpu_budget_bytes: budget.bytes,
        gpu_budget_source: budget.source,
        gpu_wired_limit_mb: wired_limit_mb().await,
        gpu_saved_limit_mb: get_setting(s, SAVED_LIMIT_KEY).await?.and_then(|v| v.parse().ok()),
        gpu_max_limit_mb: max_limit_mb(s.total_ram),
        free_disk_bytes: s.free_disk(),
        uptime_secs: s.started.elapsed().as_secs(),
        memory_bandwidth_gbps: s.mem_bandwidth_gbps,
    })
}

fn max_limit_mb(total_ram: u64) -> u64 {
    total_ram.saturating_sub(MIN_SYSTEM_RESERVE) / MIB
}

pub async fn system(State(s): State<Shared>) -> ApiResult<Json<SystemInfo>> {
    Ok(Json(info(&s).await?))
}

#[derive(Deserialize)]
pub struct GpuLimitReq {
    /// New `iogpu.wired_limit_mb`; 0 restores the macOS default.
    limit_mb: u64,
}

/// Sets `iogpu.wired_limit_mb` through macOS's administrator prompt, then re-reads the budget.
pub async fn put_gpu_limit(State(s): State<Shared>, Json(req): Json<GpuLimitReq>) -> ApiResult<Json<SystemInfo>> {
    let max = max_limit_mb(s.total_ram);
    if req.limit_mb != 0 && !(8 * 1024..=max).contains(&req.limit_mb) {
        return Err(ApiError::bad_request(
            "invalid_gpu_limit",
            format!("the GPU limit must be between 8192 MB and {max} MB (RAM minus 4 GB for macOS), or 0 for the default"),
        ));
    }
    let script = format!(
        "do shell script \"/usr/sbin/sysctl iogpu.wired_limit_mb={}\" with administrator privileges with prompt \"LocalLLM wants to change how much memory the GPU may use for models.\"",
        req.limit_mb
    );
    let out = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .await
        .map_err(|e| ApiError::internal(format!("could not run osascript: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-128") || err.to_lowercase().contains("cancel") {
            return Err(ApiError::bad_request("cancelled", "the administrator prompt was cancelled; the GPU limit is unchanged"));
        }
        return Err(ApiError::internal(format!("sysctl failed: {}", err.trim())));
    }
    if req.limit_mb == 0 {
        delete_setting(&s, SAVED_LIMIT_KEY).await?;
    } else {
        set_setting(&s, SAVED_LIMIT_KEY, &req.limit_mb.to_string()).await?;
    }
    refresh_gpu_budget(&s).await;
    Ok(Json(info(&s).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_metal_device_line() {
        let out = "ggml_metal_init: …\nAvailable devices:\n  MTL0: Apple M5 Max (110100 MiB, 110100 MiB free)\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n";
        assert_eq!(parse_metal_mib(out), Some(110_100));
        assert_eq!(parse_metal_mib("Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n"), None);
    }

    #[test]
    fn max_limit_leaves_reserve() {
        assert_eq!(max_limit_mb(128 * 1024 * MIB), 124 * 1024);
    }

    #[test]
    fn bandwidth_by_chip() {
        let gib = 1024 * MIB;
        assert_eq!(bandwidth_gbps("Apple M5 Max", Some(40), 128 * gib), Some(614.0));
        assert_eq!(bandwidth_gbps("Apple M5 Max", Some(32), 128 * gib), Some(460.0));
        assert_eq!(bandwidth_gbps("Apple M4 Pro", None, 48 * gib), Some(273.0));
        assert_eq!(bandwidth_gbps("Apple M3 Max", Some(30), 36 * gib), Some(300.0));
        assert_eq!(bandwidth_gbps("Apple M6", None, 16 * gib), Some(153.0));
        assert_eq!(bandwidth_gbps("Apple M6", None, 32 * gib), Some(170.0));
        assert_eq!(bandwidth_gbps("Intel(R) Core(TM) i9", None, 32 * gib), None);
    }
}
