//! Process table for the System page and stopping processes owned by the current user.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::Json;
use serde::{Deserialize, Serialize};
use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::error::{ApiError, ApiResult};
use crate::metrics::{full_process_kind, SAMPLE_TICK};
use crate::state::Shared;

/// A full process refresh older than this is redone before answering.
const STALE_AFTER: Duration = Duration::from_secs(3);
const KILL_WAIT: Duration = Duration::from_secs(3);
const KILL_POLL: Duration = Duration::from_millis(100);
/// Apps below this resident memory are not worth suggesting to quit.
const HEAVY_APP_BYTES: u64 = 512 * 1024 * 1024;
const HEAVY_APPS_MAX: usize = 5;
const MAX_HOPS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tag {
    /// This daemon.
    Daemon,
    /// The Electron main process and its helpers.
    App,
    /// A loaded model's server.
    Model,
    /// Anything else the daemon started (MCP servers, shell commands).
    LocalLlm,
}

impl Tag {
    fn as_str(self) -> &'static str {
        match self {
            Tag::Daemon => "daemon",
            Tag::App => "app",
            Tag::Model => "model",
            Tag::LocalLlm => "localllm",
        }
    }

    /// Stopping these would take LocalLLM down; the user quits the app instead.
    fn protected(self) -> bool {
        matches!(self, Tag::Daemon | Tag::App)
    }
}

#[derive(Serialize)]
pub struct ProcessInfo {
    pid: u32,
    ppid: Option<u32>,
    name: String,
    exe: Option<String>,
    /// Outermost `.app` bundle the executable lives in.
    app: Option<String>,
    user_owned: bool,
    /// Percent of one core (can exceed 100).
    cpu_pct: f32,
    mem_bytes: u64,
    disk_read_bps: u64,
    disk_write_bps: u64,
    /// Unix seconds.
    started_at: u64,
    tag: Option<&'static str>,
    model_id: Option<String>,
    protected: bool,
}

/// Name of the outermost `.app` bundle in `exe` (`Google Chrome` for its nested helper apps).
fn app_name(exe: &Path) -> Option<String> {
    exe.components().find_map(|c| c.as_os_str().to_str()?.strip_suffix(".app").map(String::from))
}

/// LocalLLM tags by pid: model servers, the daemon, the app (`app` pid and its descendants not
/// started through the daemon) and everything else descending from the daemon.
fn classify(
    parents: &HashMap<u32, Option<u32>>,
    daemon: u32,
    app: Option<u32>,
    models: &HashMap<u32, String>,
) -> HashMap<u32, Tag> {
    let mut out = HashMap::new();
    for &pid in parents.keys() {
        let tag = if models.contains_key(&pid) {
            Some(Tag::Model)
        } else if pid == daemon {
            Some(Tag::Daemon)
        } else if Some(pid) == app {
            Some(Tag::App)
        } else {
            let mut cur = parents.get(&pid).copied().flatten();
            let mut found = None;
            for _ in 0..MAX_HOPS {
                let Some(p) = cur else { break };
                if p == daemon {
                    found = Some(Tag::LocalLlm);
                    break;
                }
                if Some(p) == app {
                    found = Some(Tag::App);
                    break;
                }
                cur = parents.get(&p).copied().flatten();
            }
            found
        };
        if let Some(t) = tag {
            out.insert(pid, t);
        }
    }
    out
}

/// The Electron main process: the daemon's parent when it runs from an app bundle (not when the
/// daemon was started from a shell, whose other children must stay stoppable).
fn app_pid(sys: &System) -> Option<u32> {
    // SAFETY: getppid has no preconditions.
    let ppid = unsafe { libc::getppid() } as u32;
    sys.process(Pid::from_u32(ppid)).and_then(Process::exe).and_then(app_name).map(|_| ppid)
}

fn current_uid() -> u32 {
    // SAFETY: getuid has no preconditions.
    unsafe { libc::getuid() }
}

fn is_user_owned(p: &Process) -> bool {
    p.user_id().is_some_and(|u| **u == current_uid())
}

fn tags_of(sys: &System, models: &HashMap<u32, String>) -> HashMap<u32, Tag> {
    let parents: HashMap<u32, Option<u32>> =
        sys.processes().iter().map(|(pid, p)| (pid.as_u32(), p.parent().map(|q| q.as_u32()))).collect();
    classify(&parents, std::process::id(), app_pid(sys), models)
}

fn snapshot(sys: &System, models: &HashMap<u32, String>) -> Vec<ProcessInfo> {
    let tags = tags_of(sys, models);
    let tick = SAMPLE_TICK.as_secs_f64();
    sys.processes()
        .iter()
        .map(|(pid, p)| {
            let pid = pid.as_u32();
            let tag = tags.get(&pid).copied();
            let disk = p.disk_usage();
            ProcessInfo {
                pid,
                ppid: p.parent().map(|q| q.as_u32()),
                name: p.name().to_string_lossy().into_owned(),
                exe: p.exe().map(|e| e.display().to_string()),
                app: p.exe().and_then(app_name),
                user_owned: is_user_owned(p),
                cpu_pct: p.cpu_usage(),
                mem_bytes: p.memory(),
                disk_read_bps: (disk.read_bytes as f64 / tick) as u64,
                disk_write_bps: (disk.written_bytes as f64 / tick) as u64,
                started_at: p.start_time(),
                tag: tag.map(Tag::as_str),
                model_id: models.get(&pid).cloned(),
                protected: tag.is_some_and(Tag::protected),
            }
        })
        .collect()
}

async fn model_pids(s: &Shared) -> HashMap<u32, String> {
    s.runtime.pids().await.into_iter().map(|(id, pid)| (pid, id)).collect()
}

fn refresh_if_stale(sm: &mut crate::metrics::Sampler) {
    if sm.procs_refreshed_at.is_none_or(|t| t.elapsed() > STALE_AFTER) {
        sm.refresh_all_processes();
    }
}

#[derive(Serialize)]
pub struct ProcessList {
    processes: Vec<ProcessInfo>,
}

pub async fn list(State(s): State<Shared>) -> ApiResult<Json<ProcessList>> {
    s.metrics.want_processes();
    let models = model_pids(&s).await;
    let shared = s.clone();
    let processes = tokio::task::spawn_blocking(move || {
        shared.metrics.with_system(|sm| {
            refresh_if_stale(sm);
            snapshot(&sm.sys, &models)
        })
    })
    .await
    .map_err(|e| ApiError::internal(format!("process scan failed: {e}")))?;
    Ok(Json(ProcessList { processes }))
}

/// A user process outside LocalLLM that keeps the CPU busy.
#[derive(Debug, Clone, Serialize)]
pub struct BusyProcess {
    pub pid: u32,
    pub name: String,
    /// Outermost `.app` bundle, when the process belongs to one.
    pub app: Option<String>,
    /// Percent of one core (can exceed 100).
    pub cpu_pct: f32,
    pub mem_bytes: u64,
}

/// The user's processes outside LocalLLM using at least `min_cpu`% of a core, busiest first.
pub async fn busy_processes(s: &Shared, min_cpu: f32, max: usize) -> Vec<BusyProcess> {
    let models = model_pids(s).await;
    let shared = s.clone();
    tokio::task::spawn_blocking(move || {
        shared.metrics.with_system(|sm| {
            refresh_if_stale(sm);
            let tags = tags_of(&sm.sys, &models);
            let mut out: Vec<BusyProcess> = sm
                .sys
                .processes()
                .iter()
                .filter(|(pid, p)| is_user_owned(p) && !tags.contains_key(&pid.as_u32()) && p.cpu_usage() >= min_cpu)
                .map(|(pid, p)| BusyProcess {
                    pid: pid.as_u32(),
                    name: p.name().to_string_lossy().into_owned(),
                    app: p.exe().and_then(app_name),
                    cpu_pct: p.cpu_usage(),
                    mem_bytes: p.memory(),
                })
                .collect();
            out.sort_by(|a, b| b.cpu_pct.total_cmp(&a.cpu_pct));
            out.truncate(max);
            out
        })
    })
    .await
    .unwrap_or_default()
}

#[derive(Deserialize)]
pub struct KillReq {
    #[serde(default)]
    force: bool,
}

#[derive(Serialize)]
pub struct KillResult {
    /// `unloaded` (model server), `exited`, or `running` (still alive after 3 s).
    pub result: &'static str,
    pub model_id: Option<String>,
}

fn not_owned() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "not_owned", "Only your own processes can be stopped.")
}

pub async fn kill(
    State(s): State<Shared>,
    UrlPath(pid): UrlPath<u32>,
    Json(req): Json<KillReq>,
) -> ApiResult<Json<KillResult>> {
    stop_process(&s, pid, req.force).await.map(Json)
}

/// Stops a process owned by the user: model servers are unloaded, LocalLLM itself is refused,
/// anything else gets SIGTERM (or SIGKILL with `force`).
pub async fn stop_process(s: &Shared, pid: u32, force: bool) -> ApiResult<KillResult> {
    let models = model_pids(s).await;
    let shared = s.clone();
    let found = tokio::task::spawn_blocking(move || {
        shared.metrics.with_system(|sm| {
            refresh_if_stale(sm);
            let target = Pid::from_u32(pid);
            sm.sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[target]), true, full_process_kind());
            let p = sm.sys.process(target)?;
            let owned = is_user_owned(p);
            Some((owned, tags_of(&sm.sys, &models).get(&pid).copied()))
        })
    })
    .await
    .map_err(|e| ApiError::internal(format!("process lookup failed: {e}")))?;
    let Some((owned, tag)) = found else { return Err(ApiError::not_found("process")) };
    if !owned {
        return Err(not_owned());
    }
    if let Some(model_id) = model_pids(s).await.remove(&pid) {
        // A raw signal would look like a crash to the runtime monitor.
        s.runtime.unload(s, &model_id).await;
        return Ok(KillResult { result: "unloaded", model_id: Some(model_id) });
    }
    if tag.is_some_and(Tag::protected) {
        return Err(ApiError::conflict("protected", "This process is part of LocalLLM; quit the app instead."));
    }
    let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: kill has no memory preconditions; the pid was checked to be the user's.
    if unsafe { libc::kill(pid as libc::pid_t, sig) } != 0 {
        return Err(match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::EPERM) => not_owned(),
            Some(libc::ESRCH) => ApiError::not_found("process"),
            _ => ApiError::internal(format!("kill failed: {}", std::io::Error::last_os_error())),
        });
    }
    let deadline = tokio::time::Instant::now() + KILL_WAIT;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(KILL_POLL).await;
        // SAFETY: signal 0 only checks that the process exists.
        if unsafe { libc::kill(pid as libc::pid_t, 0) } != 0 {
            return Ok(KillResult { result: "exited", model_id: None });
        }
    }
    Ok(KillResult { result: "running", model_id: None })
}

/// A user app worth quitting to free memory.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AppUsage {
    pub name: String,
    /// The app's main process (the one to quit).
    pub pid: u32,
    pub mem_bytes: u64,
    pub process_count: u32,
}

/// One process for [`group_apps`]: `(pid, name, exe, resident bytes)`.
type ProcEntry<'a> = (u32, String, Option<&'a Path>, u64);

/// Whether `exe` is a bundle's main executable (`<X>.app/Contents/MacOS/<exe>`, not a nested app).
fn is_main_executable(exe: &Path) -> bool {
    let nested = exe.components().filter(|c| c.as_os_str().to_str().is_some_and(|s| s.ends_with(".app"))).count();
    nested == 1
        && exe.parent().is_some_and(|d| {
            d.ends_with("Contents/MacOS")
                && d.parent().and_then(Path::parent).is_some_and(|b| b.extension().is_some_and(|e| e == "app"))
        })
}

/// Groups processes by app bundle (or process name), largest first: groups of at least 512 MiB,
/// at most five.
fn group_apps(procs: Vec<ProcEntry<'_>>) -> Vec<AppUsage> {
    struct Group {
        mem: u64,
        count: u32,
        main: Option<u32>,
        lowest: u32,
    }
    let mut groups: HashMap<String, Group> = HashMap::new();
    for (pid, name, exe, mem) in procs {
        let key = exe.and_then(app_name).unwrap_or(name);
        let g = groups.entry(key).or_insert(Group { mem: 0, count: 0, main: None, lowest: pid });
        g.mem += mem;
        g.count += 1;
        g.lowest = g.lowest.min(pid);
        if exe.is_some_and(is_main_executable) {
            g.main = Some(g.main.map_or(pid, |m| m.min(pid)));
        }
    }
    let mut out: Vec<AppUsage> = groups
        .into_iter()
        .filter(|(_, g)| g.mem >= HEAVY_APP_BYTES)
        .map(|(name, g)| AppUsage { name, pid: g.main.unwrap_or(g.lowest), mem_bytes: g.mem, process_count: g.count })
        .collect();
    out.sort_by(|a, b| b.mem_bytes.cmp(&a.mem_bytes).then_with(|| a.name.cmp(&b.name)));
    out.truncate(HEAVY_APPS_MAX);
    out
}

/// The user's heaviest apps outside LocalLLM, for "quit these to free memory" suggestions.
pub async fn heavy_apps(s: &Shared) -> Vec<AppUsage> {
    let models = model_pids(s).await;
    let shared = s.clone();
    tokio::task::spawn_blocking(move || {
        shared.metrics.with_system(|sm| {
            sm.sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing()
                    .with_memory()
                    .with_exe(UpdateKind::OnlyIfNotSet)
                    .with_user(UpdateKind::OnlyIfNotSet),
            );
            let tags = tags_of(&sm.sys, &models);
            let procs = sm
                .sys
                .processes()
                .iter()
                .filter(|(pid, p)| is_user_owned(p) && !tags.contains_key(&pid.as_u32()))
                .map(|(pid, p)| (pid.as_u32(), p.name().to_string_lossy().into_owned(), p.exe(), p.memory()))
                .collect();
            group_apps(procs)
        })
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_name_uses_outermost_bundle() {
        let helper = Path::new("/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper");
        assert_eq!(app_name(helper).as_deref(), Some("Google Chrome"));
        assert_eq!(app_name(Path::new("/bin/zsh")), None);
    }

    #[test]
    fn classifies_localllm_processes() {
        // 1 launchd → 100 Electron → {101 helper, 200 daemon → {300 model, 400 sh → 401 mcp}}; 500 shell
        let parents: HashMap<u32, Option<u32>> = [
            (1, None),
            (100, Some(1)),
            (101, Some(100)),
            (200, Some(100)),
            (300, Some(200)),
            (400, Some(200)),
            (401, Some(400)),
            (500, Some(1)),
            // a parent cycle must not hang
            (600, Some(601)),
            (601, Some(600)),
        ]
        .into_iter()
        .collect();
        let models: HashMap<u32, String> = [(300, "m1".to_string())].into_iter().collect();
        let tags = classify(&parents, 200, Some(100), &models);
        assert_eq!(tags.get(&300), Some(&Tag::Model));
        assert_eq!(tags.get(&200), Some(&Tag::Daemon));
        assert_eq!(tags.get(&100), Some(&Tag::App));
        assert_eq!(tags.get(&101), Some(&Tag::App));
        assert_eq!(tags.get(&400), Some(&Tag::LocalLlm));
        assert_eq!(tags.get(&401), Some(&Tag::LocalLlm));
        assert_eq!(tags.get(&500), None);
        assert_eq!(tags.get(&600), None);
        assert!(Tag::App.protected() && Tag::Daemon.protected() && !Tag::LocalLlm.protected() && !Tag::Model.protected());
        // Started from a shell: no app pid, the shell's children stay untagged.
        let tags = classify(&parents, 200, None, &models);
        assert_eq!(tags.get(&101), None);
        assert_eq!(tags.get(&401), Some(&Tag::LocalLlm));
    }

    #[test]
    fn groups_heavy_apps_by_bundle() {
        const MIB: u64 = 1024 * 1024;
        let main = Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        let helper = Path::new("/Applications/Google Chrome.app/Contents/Frameworks/X.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper");
        let procs = vec![
            (50, "Google Chrome Helper".into(), Some(helper), 400 * MIB),
            (70, "Google Chrome".into(), Some(main), 300 * MIB),
            (60, "Google Chrome Helper".into(), Some(helper), 400 * MIB),
            (10, "node".into(), Some(Path::new("/opt/homebrew/bin/node")), 600 * MIB),
            (11, "small".into(), None, 100 * MIB),
        ];
        let got = group_apps(procs);
        assert_eq!(
            got,
            vec![
                AppUsage { name: "Google Chrome".into(), pid: 70, mem_bytes: 1100 * MIB, process_count: 3 },
                AppUsage { name: "node".into(), pid: 10, mem_bytes: 600 * MIB, process_count: 1 },
            ]
        );
    }
}
