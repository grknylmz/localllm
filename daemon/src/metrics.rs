//! Whole-Mac resource sampler: CPU (total and per core), GPU utilization, memory breakdown and
//! pressure, swap, disk space and throughput, thermal state, and the CPU/RSS of model servers.
//!
//! One sample every [`SAMPLE_TICK`] goes to a live ring (and the event stream); every
//! [`BUCKET_SAMPLES`] samples are averaged into a `system_samples` row kept for 24 h.

use std::collections::VecDeque;
use std::ffi::CStr;
use std::str::FromStr;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::Json;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sysinfo::{DiskRefreshKind, Disks, Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::state::Shared;

pub const SAMPLE_TICK: Duration = Duration::from_secs(2);
/// Live samples kept in memory (10 min).
const LIVE_MAX: usize = 300;
/// Samples averaged into one persisted row (10 s).
const BUCKET_SAMPLES: usize = 5;
const BUCKET_SECS: i64 = 10;
const RETENTION_SECS: i64 = 86_400;
/// Persisted rows between retention sweeps (1 h).
const PRUNE_EVERY: u32 = 360;
/// How long a process-list request keeps the sampler refreshing every process.
const PROCS_WANTED_FOR: Duration = Duration::from_secs(10);
const GIB: u64 = 1024 * 1024 * 1024;
pub const LOW_DISK_BYTES: u64 = 10 * GIB;
const LOW_DISK_CLEAR_BYTES: u64 = 12 * GIB;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Thermal {
    #[default]
    Unknown,
    Nominal,
    Fair,
    Serious,
    Critical,
}

impl Thermal {
    pub fn as_int(self) -> u8 {
        self as u8
    }

    fn is_hot(self) -> bool {
        matches!(self, Thermal::Serious | Thermal::Critical)
    }
}

impl FromStr for Thermal {
    type Err = ();
    fn from_str(s: &str) -> Result<Self, ()> {
        Ok(match s {
            "unknown" => Thermal::Unknown,
            "nominal" => Thermal::Nominal,
            "fair" => Thermal::Fair,
            "serious" => Thermal::Serious,
            "critical" => Thermal::Critical,
            _ => return Err(()),
        })
    }
}

/// CPU and resident memory of a loaded model's server process.
#[derive(Debug, Clone, Serialize)]
pub struct ModelUsage {
    pub model_id: String,
    pub pid: u32,
    /// Percent of one core (can exceed 100).
    pub cpu_pct: f32,
    pub rss_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Sample {
    /// Unix milliseconds.
    pub ts: i64,
    pub cpu_pct: f32,
    pub cores: Vec<f32>,
    pub gpu_pct: Option<f32>,
    pub gpu_renderer_pct: Option<f32>,
    pub gpu_tiler_pct: Option<f32>,
    pub gpu_mem_bytes: Option<u64>,
    pub mem_total_bytes: u64,
    /// App + wired + compressed (Activity Monitor's "Memory Used").
    pub mem_used_bytes: u64,
    pub mem_available_bytes: u64,
    pub mem_app_bytes: u64,
    pub mem_wired_bytes: u64,
    pub mem_compressed_bytes: u64,
    pub mem_cached_bytes: u64,
    pub mem_free_bytes: u64,
    pub swap_total_bytes: u64,
    pub swap_used_bytes: u64,
    /// 0 unknown, 1 normal, 2 warn, 4 critical.
    pub pressure: u8,
    pub disk_total_bytes: u64,
    pub disk_free_bytes: u64,
    pub disk_read_bps: u64,
    pub disk_write_bps: u64,
    pub thermal: Thermal,
    pub models: Vec<ModelUsage>,
}

/// A performance level (e.g. `Super`, `Performance`) and the `cores` indices belonging to it.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CpuLevel {
    pub name: String,
    pub cores: Vec<usize>,
}

#[derive(Default)]
struct AlertState {
    low_disk: bool,
    pressure: u8,
    thermal_hot: bool,
}

/// sysinfo state shared by the sampler and the process endpoints.
pub struct Sampler {
    pub sys: System,
    disks: Option<Disks>,
    last_tick: Option<Instant>,
    procs_wanted_until: Option<Instant>,
    /// When every process was last refreshed.
    pub procs_refreshed_at: Option<Instant>,
    alerts: AlertState,
    bucket: Vec<Sample>,
    buckets_written: u32,
}

impl Default for Sampler {
    fn default() -> Self {
        Self {
            sys: System::new(),
            disks: None,
            last_tick: None,
            procs_wanted_until: None,
            procs_refreshed_at: None,
            alerts: AlertState::default(),
            bucket: Vec::with_capacity(BUCKET_SAMPLES),
            buckets_written: 0,
        }
    }
}

/// What every process refresh reads.
pub fn full_process_kind() -> ProcessRefreshKind {
    ProcessRefreshKind::nothing()
        .with_cpu()
        .with_memory()
        .with_disk_usage()
        .with_exe(UpdateKind::OnlyIfNotSet)
        .with_user(UpdateKind::OnlyIfNotSet)
}

impl Sampler {
    /// Refreshes every process (CPU, memory, disk, exe, user) and drops dead ones.
    pub fn refresh_all_processes(&mut self) {
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, full_process_kind());
        self.procs_refreshed_at = Some(Instant::now());
    }
}

#[derive(Default)]
pub struct Metrics {
    sampler: std::sync::Mutex<Sampler>,
    ring: std::sync::Mutex<VecDeque<Sample>>,
    topology: std::sync::RwLock<Vec<CpuLevel>>,
    thermal: std::sync::Mutex<Thermal>,
}

impl Metrics {
    pub fn latest(&self) -> Option<Sample> {
        self.ring.lock().unwrap().back().cloned()
    }

    /// Runs `f` with the sampler locked; call from blocking contexts (refreshes can take a while).
    pub fn with_system<R>(&self, f: impl FnOnce(&mut Sampler) -> R) -> R {
        f(&mut self.sampler.lock().unwrap())
    }

    /// Keeps the sampler refreshing every process for the next few ticks (process list open).
    pub fn want_processes(&self) {
        self.sampler.lock().unwrap().procs_wanted_until = Some(Instant::now() + PROCS_WANTED_FOR);
    }
}

#[derive(Debug, Default, PartialEq)]
struct GpuStats {
    util: Option<f32>,
    renderer: Option<f32>,
    tiler: Option<f32>,
    mem: Option<u64>,
}

static GPU_UTIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""Device Utilization %"=(\d+)"#).unwrap());
static GPU_RENDERER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""Renderer Utilization %"=(\d+)"#).unwrap());
static GPU_TILER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""Tiler Utilization %"=(\d+)"#).unwrap());
static GPU_MEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""In use system memory"=(\d+)"#).unwrap());
static VM_PAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"page size of (\d+) bytes").unwrap());

/// GPU statistics from `ioreg -r -d 1 -w 0 -c IOAccelerator` (`PerformanceStatistics`).
fn parse_gpu_stats(ioreg: &str) -> GpuStats {
    let num = |re: &Regex| re.captures(ioreg).and_then(|c| c[1].parse::<u64>().ok());
    GpuStats {
        util: num(&GPU_UTIL).map(|n| n as f32),
        renderer: num(&GPU_RENDERER).map(|n| n as f32),
        tiler: num(&GPU_TILER).map(|n| n as f32),
        mem: num(&GPU_MEM),
    }
}

#[derive(Debug, PartialEq)]
struct VmStat {
    app: u64,
    wired: u64,
    compressed: u64,
    cached: u64,
    free: u64,
}

/// Memory breakdown in bytes from `vm_stat` (Activity Monitor's categories).
fn parse_vm_stat(text: &str) -> Option<VmStat> {
    let page: u64 = VM_PAGE.captures(text.lines().next()?)?[1].parse().ok()?;
    let pages = |key: &str| {
        text.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            (k.trim() == key).then(|| v.trim().trim_end_matches('.').parse::<u64>().ok()).flatten()
        })
    };
    let free = pages("Pages free")?;
    let wired = pages("Pages wired down")?;
    let purgeable = pages("Pages purgeable")?;
    let file_backed = pages("File-backed pages")?;
    let anonymous = pages("Anonymous pages")?;
    let compressed = pages("Pages occupied by compressor")?;
    Some(VmStat {
        app: anonymous.saturating_sub(purgeable) * page,
        wired: wired * page,
        compressed: compressed * page,
        cached: (file_backed + purgeable) * page,
        free: free * page,
    })
}

/// Maps perflevels (`hw.perflevel{i}`, highest performance first) to `cpus()` indices: macOS
/// numbers the lowest perflevel's cores first, so the last level gets the low indices.
fn assign_cores(levels: &[(String, usize)], ncpu: usize) -> Vec<CpuLevel> {
    if levels.is_empty() || levels.iter().map(|(_, n)| n).sum::<usize>() != ncpu {
        return vec![CpuLevel { name: "CPU".into(), cores: (0..ncpu).collect() }];
    }
    let mut next = 0;
    let mut out: Vec<CpuLevel> = levels
        .iter()
        .rev()
        .map(|(name, n)| {
            let cores = (next..next + n).collect();
            next += n;
            CpuLevel { name: name.clone(), cores }
        })
        .collect();
    out.reverse();
    out
}

/// One persisted 10 s bucket.
#[derive(Debug, PartialEq)]
struct Row {
    ts: i64,
    cpu_pct: f64,
    gpu_pct: Option<f64>,
    mem_used_bytes: i64,
    mem_wired_bytes: i64,
    mem_compressed_bytes: i64,
    swap_used_bytes: i64,
    pressure: i64,
    disk_free_bytes: i64,
    disk_read_bps: i64,
    disk_write_bps: i64,
    thermal: i64,
}

/// Averages CPU, GPU and disk throughput; keeps the last memory, swap and disk-space values and
/// the worst pressure and thermal state. `bucket` must not be empty.
fn aggregate(bucket: &[Sample]) -> Row {
    let n = bucket.len() as f64;
    let last = bucket.last().unwrap();
    let gpus: Vec<f64> = bucket.iter().filter_map(|s| s.gpu_pct.map(f64::from)).collect();
    let avg_u64 = |f: fn(&Sample) -> u64| (bucket.iter().map(|s| f(s) as f64).sum::<f64>() / n) as i64;
    Row {
        ts: bucket[0].ts / 1000 / BUCKET_SECS * BUCKET_SECS,
        cpu_pct: bucket.iter().map(|s| s.cpu_pct as f64).sum::<f64>() / n,
        gpu_pct: (!gpus.is_empty()).then(|| gpus.iter().sum::<f64>() / gpus.len() as f64),
        mem_used_bytes: last.mem_used_bytes as i64,
        mem_wired_bytes: last.mem_wired_bytes as i64,
        mem_compressed_bytes: last.mem_compressed_bytes as i64,
        swap_used_bytes: last.swap_used_bytes as i64,
        pressure: bucket.iter().map(|s| s.pressure).max().unwrap_or(0) as i64,
        disk_free_bytes: last.disk_free_bytes as i64,
        disk_read_bps: avg_u64(|s| s.disk_read_bps),
        disk_write_bps: avg_u64(|s| s.disk_write_bps),
        thermal: bucket.iter().map(|s| s.thermal.as_int()).max().unwrap_or(0) as i64,
    }
}

/// Integer sysctl without spawning a process.
fn sysctl_int(name: &CStr) -> Option<i64> {
    let mut buf = [0u8; 8];
    let mut len = buf.len();
    // SAFETY: `buf` is valid for `len` bytes and sysctlbyname writes at most `len` bytes.
    let rc = unsafe { libc::sysctlbyname(name.as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
    if rc != 0 {
        return None;
    }
    match len {
        4 => Some(i32::from_ne_bytes(buf[..4].try_into().ok()?) as i64),
        8 => Some(i64::from_ne_bytes(buf)),
        _ => None,
    }
}

async fn read_topology(ncpu: usize) -> Vec<CpuLevel> {
    use crate::system::sysctl;
    let n: usize = sysctl("hw.nperflevels").await.and_then(|v| v.parse().ok()).unwrap_or(0);
    let mut levels = Vec::with_capacity(n);
    for i in 0..n {
        let name = sysctl(&format!("hw.perflevel{i}.name")).await.unwrap_or_else(|| format!("Level {i}"));
        let count = sysctl(&format!("hw.perflevel{i}.logicalcpu")).await.and_then(|v| v.parse().ok()).unwrap_or(0);
        levels.push((name, count));
    }
    assign_cores(&levels, ncpu)
}

async fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await.ok()?.ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn prune(s: &Shared) {
    let cutoff = chrono::Utc::now().timestamp() - RETENTION_SECS;
    if let Err(e) = sqlx::query("DELETE FROM system_samples WHERE ts < ?").bind(cutoff).execute(&s.db).await {
        tracing::warn!("system_samples retention: {e}");
    }
}

pub fn spawn_sampler(s: &Shared) {
    let s = s.clone();
    tokio::spawn(async move {
        let ncpu = s.metrics.with_system(|sm| {
            sm.sys.refresh_cpu_usage();
            sm.sys.cpus().len()
        });
        *s.metrics.topology.write().unwrap() = read_topology(ncpu).await;
        prune(&s).await;
        let mut tick = tokio::time::interval(SAMPLE_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            sample_once(&s).await;
        }
    });
}

async fn sample_once(s: &Shared) {
    let gpu = command_output("/usr/sbin/ioreg", &["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"])
        .await
        .map(|t| parse_gpu_stats(&t))
        .unwrap_or_default();
    let vm = command_output("/usr/bin/vm_stat", &[]).await.and_then(|t| parse_vm_stat(&t));
    let model_pids = s.runtime.pids().await;
    let thermal = *s.metrics.thermal.lock().unwrap();

    let shared = s.clone();
    let sample = tokio::task::spawn_blocking(move || {
        let s = shared;
        let mut sm = s.metrics.sampler.lock().unwrap();
        let now = Instant::now();
        let elapsed = sm.last_tick.map(|t| now.duration_since(t).as_secs_f64()).filter(|e| *e > 0.0);
        sm.last_tick = Some(now);
        sm.sys.refresh_cpu_usage();
        sm.sys.refresh_memory();

        let disk_kind = DiskRefreshKind::nothing().with_storage().with_io_usage();
        let disks = sm.disks.get_or_insert_with(|| Disks::new_with_refreshed_list_specifics(disk_kind));
        disks.refresh_specifics(false, disk_kind);
        let disk = disks
            .list()
            .iter()
            .filter(|d| s.data_dir.starts_with(d.mount_point()))
            .max_by_key(|d| d.mount_point().as_os_str().len());
        let per_sec = |bytes: u64| elapsed.map_or(0, |e| (bytes as f64 / e) as u64);
        let (disk_total, disk_free, read_bps, write_bps) = match disk {
            Some(d) => (d.total_space(), d.available_space(), per_sec(d.usage().read_bytes), per_sec(d.usage().written_bytes)),
            None => (fs2::total_space(&s.data_dir).unwrap_or(0), fs2::available_space(&s.data_dir).unwrap_or(0), 0, 0),
        };

        if sm.procs_wanted_until.is_some_and(|t| t > now) {
            sm.refresh_all_processes();
        } else if !model_pids.is_empty() {
            let pids: Vec<Pid> = model_pids.iter().map(|(_, p)| Pid::from_u32(*p)).collect();
            sm.sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&pids),
                true,
                ProcessRefreshKind::nothing().with_cpu().with_memory(),
            );
        }
        let models = model_pids
            .iter()
            .filter_map(|(id, pid)| {
                let p = sm.sys.process(Pid::from_u32(*pid))?;
                Some(ModelUsage { model_id: id.clone(), pid: *pid, cpu_pct: p.cpu_usage(), rss_bytes: p.memory() })
            })
            .collect();

        let pressure = sysctl_int(c"kern.memorystatus_vm_pressure_level").and_then(|v| u8::try_from(v).ok()).unwrap_or(0);
        let sys = &sm.sys;
        let (used, app, wired, compressed, cached, free) = match &vm {
            Some(v) => (v.app + v.wired + v.compressed, v.app, v.wired, v.compressed, v.cached, v.free),
            None => (sys.used_memory(), 0, 0, 0, 0, 0),
        };
        Sample {
            ts: chrono::Utc::now().timestamp_millis(),
            cpu_pct: sys.global_cpu_usage(),
            cores: sys.cpus().iter().map(|c| c.cpu_usage()).collect(),
            gpu_pct: gpu.util,
            gpu_renderer_pct: gpu.renderer,
            gpu_tiler_pct: gpu.tiler,
            gpu_mem_bytes: gpu.mem,
            mem_total_bytes: sys.total_memory(),
            mem_used_bytes: used,
            mem_available_bytes: sys.available_memory(),
            mem_app_bytes: app,
            mem_wired_bytes: wired,
            mem_compressed_bytes: compressed,
            mem_cached_bytes: cached,
            mem_free_bytes: free,
            swap_total_bytes: sys.total_swap(),
            swap_used_bytes: sys.used_swap(),
            pressure,
            disk_total_bytes: disk_total,
            disk_free_bytes: disk_free,
            disk_read_bps: read_bps,
            disk_write_bps: write_bps,
            thermal,
            models,
        }
    })
    .await;
    let sample = match sample {
        Ok(sample) => sample,
        Err(e) => {
            tracing::warn!("system sample failed: {e}");
            return;
        }
    };

    {
        let mut ring = s.metrics.ring.lock().unwrap();
        if ring.len() >= LIVE_MAX {
            ring.pop_front();
        }
        ring.push_back(sample.clone());
    }
    s.emit(Event::SystemSample { sample: sample.clone() });

    let (alerts, row, prune_now) = {
        let mut sm = s.metrics.sampler.lock().unwrap();
        let alerts = check_alerts(&mut sm.alerts, &sample);
        sm.bucket.push(sample);
        let mut row = None;
        let mut prune_now = false;
        if sm.bucket.len() >= BUCKET_SAMPLES {
            row = Some(aggregate(&sm.bucket));
            sm.bucket.clear();
            sm.buckets_written += 1;
            if sm.buckets_written % PRUNE_EVERY == 0 {
                prune_now = true;
            }
        }
        (alerts, row, prune_now)
    };
    for (kind, level, message) in alerts {
        s.emit(Event::SystemAlert { kind: kind.into(), level: level.into(), message });
    }
    if let Some(r) = row {
        let res = sqlx::query(
            "INSERT OR REPLACE INTO system_samples (ts, cpu_pct, gpu_pct, mem_used_bytes, mem_wired_bytes, mem_compressed_bytes,
             swap_used_bytes, pressure, disk_free_bytes, disk_read_bps, disk_write_bps, thermal)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(r.ts)
        .bind(r.cpu_pct)
        .bind(r.gpu_pct)
        .bind(r.mem_used_bytes)
        .bind(r.mem_wired_bytes)
        .bind(r.mem_compressed_bytes)
        .bind(r.swap_used_bytes)
        .bind(r.pressure)
        .bind(r.disk_free_bytes)
        .bind(r.disk_read_bps)
        .bind(r.disk_write_bps)
        .bind(r.thermal)
        .execute(&s.db)
        .await;
        if let Err(e) = res {
            tracing::warn!("system_samples insert: {e}");
        }
    }
    if prune_now {
        prune(s).await;
    }
}

fn gb(bytes: u64) -> String {
    format!("{:.1}", bytes as f64 / GIB as f64)
}

/// Alert transitions `(kind, level, message)` between the previous state and `sample`.
fn check_alerts(st: &mut AlertState, sample: &Sample) -> Vec<(&'static str, &'static str, String)> {
    let mut out = Vec::new();
    if sample.disk_total_bytes > 0 {
        let free = sample.disk_free_bytes;
        if !st.low_disk && free < LOW_DISK_BYTES {
            st.low_disk = true;
            out.push(("low_disk", "warn", format!("Only {} GB free on the disk holding LocalLLM data.", gb(free))));
        } else if st.low_disk && free > LOW_DISK_CLEAR_BYTES {
            st.low_disk = false;
            out.push(("low_disk", "ok", format!("{} GB free on the disk holding LocalLLM data again.", gb(free))));
        }
    }
    let p = sample.pressure;
    if p != 0 {
        if p >= 2 && p > st.pressure {
            if p >= 4 {
                out.push(("memory_pressure", "critical", "Memory pressure is critical: apps and models slow down. Quit apps or unload a model.".into()));
            } else {
                out.push(("memory_pressure", "warn", "Memory pressure is elevated: macOS is compressing memory.".into()));
            }
        } else if p == 1 && st.pressure >= 2 {
            out.push(("memory_pressure", "ok", "Memory pressure is back to normal.".into()));
        }
        st.pressure = p;
    }
    let hot = sample.thermal.is_hot();
    if hot && !st.thermal_hot {
        let (level, msg) = match sample.thermal {
            Thermal::Critical => ("critical", "The Mac is critically hot; macOS is throttling hard."),
            _ => ("serious", "The Mac is running hot; macOS is throttling performance."),
        };
        out.push(("thermal", level, msg.into()));
    } else if !hot && st.thermal_hot {
        out.push(("thermal", "ok", "Thermal state is back to normal.".into()));
    }
    st.thermal_hot = hot;
    out
}

#[derive(Serialize)]
pub struct Live {
    topology: Vec<CpuLevel>,
    samples: Vec<Sample>,
}

#[derive(Deserialize)]
pub struct LiveQuery {
    /// Return only the newest `last` samples.
    last: Option<usize>,
}

pub async fn live(State(s): State<Shared>, Query(q): Query<LiveQuery>) -> Json<Live> {
    let ring = s.metrics.ring.lock().unwrap();
    let skip = q.last.map_or(0, |n| ring.len().saturating_sub(n));
    Json(Live {
        topology: s.metrics.topology.read().unwrap().clone(),
        samples: ring.iter().skip(skip).cloned().collect(),
    })
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    range: String,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct HistoryPoint {
    /// Unix seconds, bucket start.
    ts: i64,
    cpu_pct: f64,
    gpu_pct: Option<f64>,
    mem_used_bytes: i64,
    mem_wired_bytes: i64,
    mem_compressed_bytes: i64,
    swap_used_bytes: i64,
    pressure: i64,
    disk_free_bytes: i64,
    disk_read_bps: i64,
    disk_write_bps: i64,
    thermal: i64,
}

#[derive(Serialize)]
pub struct History {
    bucket_secs: i64,
    points: Vec<HistoryPoint>,
}

pub async fn history(State(s): State<Shared>, Query(q): Query<HistoryQuery>) -> ApiResult<Json<History>> {
    let range: i64 = match q.range.as_str() {
        "1h" => 3600,
        "6h" => 21_600,
        "24h" => 86_400,
        _ => return Err(ApiError::bad_request("invalid_range", "range must be 1h, 6h or 24h")),
    };
    let bucket = (range / 360).max(BUCKET_SECS);
    let since = chrono::Utc::now().timestamp() - range;
    let points = sqlx::query_as::<_, HistoryPoint>(
        "SELECT (ts / ?1) * ?1 AS ts, AVG(cpu_pct) AS cpu_pct, AVG(gpu_pct) AS gpu_pct,
         CAST(AVG(mem_used_bytes) AS INTEGER) AS mem_used_bytes, CAST(AVG(mem_wired_bytes) AS INTEGER) AS mem_wired_bytes,
         CAST(AVG(mem_compressed_bytes) AS INTEGER) AS mem_compressed_bytes, MAX(swap_used_bytes) AS swap_used_bytes,
         MAX(pressure) AS pressure, MIN(disk_free_bytes) AS disk_free_bytes,
         CAST(AVG(disk_read_bps) AS INTEGER) AS disk_read_bps, CAST(AVG(disk_write_bps) AS INTEGER) AS disk_write_bps,
         MAX(thermal) AS thermal
         FROM system_samples WHERE ts >= ?2 GROUP BY 1 ORDER BY 1",
    )
    .bind(bucket)
    .bind(since)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(History { bucket_secs: bucket, points }))
}

#[derive(Deserialize)]
pub struct ThermalReq {
    state: String,
}

/// Thermal state reported by the Electron main process (`powerMonitor`).
pub async fn put_thermal(State(s): State<Shared>, Json(req): Json<ThermalReq>) -> ApiResult<Json<serde_json::Value>> {
    let t = Thermal::from_str(&req.state).map_err(|_| {
        ApiError::bad_request("invalid_thermal", "state must be unknown, nominal, fair, serious or critical")
    })?;
    *s.metrics.thermal.lock().unwrap() = t;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const IOREG: &str = r#"+-o AGXAcceleratorG17X  <class AGXAcceleratorG17X, id 0x1000004a1, registered, matched, active, busy 0 (0 ms), retain 89>
    {
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=40927657984,"Tiler Utilization %"=17,"recoveryCount"=0,"lastRecoveryTime"=0,"Renderer Utilization %"=29,"TiledSceneBytes"=1048576,"Device Utilization %"=30,"SplitSceneCount"=0,"Allocated PB Size"=264503296,"In use system memory"=1246314496}
    }
"#;

    const VM_STAT: &str = "Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                  6900296.
Pages active:                                 658149.
Pages inactive:                               611736.
Pages speculative:                            115318.
Pages throttled:                                   0.
Pages wired down:                             247344.
Pages purgeable:                               35936.
\"Translation faults\":                        5194178.
File-backed pages:                            762624.
Anonymous pages:                              622579.
Pages stored in compressor:                     1200.
Pages occupied by compressor:                    300.
";

    #[test]
    fn parses_gpu_stats() {
        let g = parse_gpu_stats(IOREG);
        assert_eq!(g, GpuStats { util: Some(30.0), renderer: Some(29.0), tiler: Some(17.0), mem: Some(1_246_314_496) });
        assert_eq!(parse_gpu_stats("nothing here"), GpuStats::default());
    }

    #[test]
    fn parses_vm_stat() {
        let p = 16384;
        let v = parse_vm_stat(VM_STAT).unwrap();
        assert_eq!(v.wired, 247_344 * p);
        assert_eq!(v.app, (622_579 - 35_936) * p);
        assert_eq!(v.cached, (762_624 + 35_936) * p);
        assert_eq!(v.compressed, 300 * p);
        assert_eq!(v.free, 6_900_296 * p);
        assert_eq!(parse_vm_stat("garbage\nPages free: 1."), None);
        assert_eq!(parse_vm_stat(&VM_STAT.replace("Anonymous pages", "Anon")), None);
    }

    #[test]
    fn assigns_low_indices_to_last_perflevel() {
        let levels = vec![("Super".to_string(), 6), ("Performance".to_string(), 12)];
        let got = assign_cores(&levels, 18);
        assert_eq!(
            got,
            vec![
                CpuLevel { name: "Super".into(), cores: (12..18).collect() },
                CpuLevel { name: "Performance".into(), cores: (0..12).collect() },
            ]
        );
        assert_eq!(assign_cores(&levels, 16), vec![CpuLevel { name: "CPU".into(), cores: (0..16).collect() }]);
    }

    fn sample(ts: i64, cpu: f32, gpu: Option<f32>, mem: u64, pressure: u8, thermal: Thermal) -> Sample {
        Sample {
            ts,
            cpu_pct: cpu,
            cores: vec![],
            gpu_pct: gpu,
            gpu_renderer_pct: None,
            gpu_tiler_pct: None,
            gpu_mem_bytes: None,
            mem_total_bytes: 100,
            mem_used_bytes: mem,
            mem_available_bytes: 0,
            mem_app_bytes: 0,
            mem_wired_bytes: mem / 2,
            mem_compressed_bytes: 0,
            mem_cached_bytes: 0,
            mem_free_bytes: 0,
            swap_total_bytes: 0,
            swap_used_bytes: 0,
            pressure,
            disk_total_bytes: 100 * GIB,
            disk_free_bytes: 50 * GIB,
            disk_read_bps: 100,
            disk_write_bps: 300,
            thermal,
            models: vec![],
        }
    }

    #[test]
    fn aggregates_bucket() {
        let b = [
            sample(1_700_000_003_500, 10.0, Some(20.0), 10, 1, Thermal::Nominal),
            sample(1_700_000_005_500, 20.0, None, 30, 4, Thermal::Serious),
            sample(1_700_000_007_500, 30.0, Some(40.0), 20, 2, Thermal::Fair),
        ];
        let r = aggregate(&b);
        assert_eq!(r.ts, 1_700_000_000);
        assert_eq!(r.cpu_pct, 20.0);
        assert_eq!(r.gpu_pct, Some(30.0));
        assert_eq!(r.mem_used_bytes, 20);
        assert_eq!(r.mem_wired_bytes, 10);
        assert_eq!(r.pressure, 4);
        assert_eq!(r.thermal, 3);
        assert_eq!(r.disk_write_bps, 300);
        let none = aggregate(&[sample(0, 1.0, None, 1, 1, Thermal::Unknown)]);
        assert_eq!(none.gpu_pct, None);
    }

    #[test]
    fn alerts_fire_on_transitions_only() {
        let mut st = AlertState::default();
        let mut s = sample(0, 0.0, None, 0, 1, Thermal::Nominal);
        assert!(check_alerts(&mut st, &s).is_empty());
        s.pressure = 2;
        s.disk_free_bytes = 5 * GIB;
        let a = check_alerts(&mut st, &s);
        assert_eq!(a.iter().map(|(k, l, _)| (*k, *l)).collect::<Vec<_>>(), vec![("low_disk", "warn"), ("memory_pressure", "warn")]);
        assert!(check_alerts(&mut st, &s).is_empty());
        s.disk_free_bytes = 11 * GIB; // between the thresholds: still low
        s.pressure = 4;
        s.thermal = Thermal::Serious;
        let a = check_alerts(&mut st, &s);
        assert_eq!(a.iter().map(|(k, l, _)| (*k, *l)).collect::<Vec<_>>(), vec![("memory_pressure", "critical"), ("thermal", "serious")]);
        s.disk_free_bytes = 13 * GIB;
        s.pressure = 1;
        s.thermal = Thermal::Fair;
        let a = check_alerts(&mut st, &s);
        assert_eq!(a.iter().map(|(k, l, _)| (*k, *l)).collect::<Vec<_>>(), vec![("low_disk", "ok"), ("memory_pressure", "ok"), ("thermal", "ok")]);
    }
}
