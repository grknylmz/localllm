//! MLX engines (Apple Silicon only): `mlx_lm.server` for language models and `mlx_vlm.server`
//! for vision-language models. Discovery, install, MLX repo file selection, model config parsing
//! and server readiness.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::Json;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::catalog::quant::FileEntry;
use crate::catalog::{Fit, RemoteFile, Variant};
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::settings::{delete_setting, get_setting, set_setting};
use crate::state::{AppState, Shared};

/// Variant key (and model subdirectory) of an MLX repo's single variant.
pub const VARIANT_KEY: &str = "mlx";
/// Loading big MLX models reads every weight into unified memory before the first token.
pub const LOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const INSTALL_LOG_LINES: usize = 300;
const PROBE_TIMEOUT: Duration = Duration::from_secs(90);

/// Prints the installed package's version and the model types it can load (`mlx_lm` is replaced
/// by the engine's module name).
const INTROSPECT: &str = r#"
import json, pkgutil
import mlx_lm, mlx_lm.models
out = {"version": getattr(mlx_lm, "__version__", None), "models": [m.name for m in pkgutil.iter_modules(mlx_lm.models.__path__)]}
try:
    from mlx_lm import utils
    out["remap"] = dict(getattr(utils, "MODEL_REMAPPING", {}))
    out["arch_remap"] = [[k[0], k[1], v] for k, v in getattr(utils, "MODEL_ARCHITECTURE_REMAPPING", {}).items()]
except Exception:
    pass
print(json.dumps(out))
"#;

/// Which MLX server runs a model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// `mlx_lm.server`: text models (and the text part of some vision models).
    Lm,
    /// `mlx_vlm.server`: vision-language models, with image input.
    Vlm,
}

impl Kind {
    pub fn server_bin(self) -> &'static str {
        match self {
            Kind::Lm => "mlx_lm.server",
            Kind::Vlm => "mlx_vlm.server",
        }
    }
    /// PyPI package and uv tool name.
    fn package(self) -> &'static str {
        match self {
            Kind::Lm => "mlx-lm",
            Kind::Vlm => "mlx-vlm",
        }
    }
    fn module(self) -> &'static str {
        match self {
            Kind::Lm => "mlx_lm",
            Kind::Vlm => "mlx_vlm",
        }
    }
    /// Setting holding a user-chosen server path.
    fn path_key(self) -> &'static str {
        match self {
            Kind::Lm => "mlx_server_path",
            Kind::Vlm => "mlx_vlm_server_path",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Kind::Lm => "MLX engine",
            Kind::Vlm => "MLX vision engine (mlx-vlm)",
        }
    }
    /// `CatalogDetail::engine` value.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Lm => "mlx_lm",
            Kind::Vlm => "mlx_vlm",
        }
    }
    fn parse(s: Option<&str>) -> Kind {
        if matches!(s, Some("vision" | "mlx_vlm" | "vlm")) {
            Kind::Vlm
        } else {
            Kind::Lm
        }
    }
}

#[derive(Default)]
pub struct MlxState {
    /// Probe caches indexed by `Kind as usize`.
    engines: [Mutex<Option<Cached>>; 2],
    install: std::sync::Mutex<InstallState>,
}

/// Probe result for one executable, valid while its mtime is unchanged.
struct Cached {
    path: PathBuf,
    mtime: Option<SystemTime>,
    result: Result<Arc<Engine>, String>,
}

#[derive(Default)]
struct InstallState {
    running: bool,
    /// Engine of the current or last install.
    kind: Option<Kind>,
    log: VecDeque<String>,
}

/// A working MLX server executable and what it supports.
#[derive(Debug)]
pub struct Engine {
    pub kind: Kind,
    pub path: PathBuf,
    pub version: Option<String>,
    flags: HashSet<String>,
    models: HashSet<String>,
    remap: HashMap<String, String>,
    arch_remap: Vec<(String, String, String)>,
}

impl Default for Engine {
    fn default() -> Self {
        Engine {
            kind: Kind::Lm,
            path: PathBuf::new(),
            version: None,
            flags: HashSet::new(),
            models: HashSet::new(),
            remap: HashMap::new(),
            arch_remap: Vec::new(),
        }
    }
}

#[derive(Deserialize, Default)]
struct Introspection {
    version: Option<String>,
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    remap: HashMap<String, String>,
    #[serde(default)]
    arch_remap: Vec<(String, String, String)>,
}

impl Engine {
    pub fn command(&self, model_dir: &str, port: u16, max_tokens: i64) -> Command {
        let mut cmd = Command::new(&self.path);
        cmd.arg("--model").arg(model_dir).args(["--host", "127.0.0.1", "--port", &port.to_string()]);
        // The server's default reply cap is 512 tokens; requests without max_tokens may use the context.
        if self.flags.contains("--max-tokens") {
            cmd.args(["--max-tokens", &max_tokens.to_string()]);
        }
        cmd.env("PYTHONUNBUFFERED", "1").env("HF_HUB_OFFLINE", "1");
        cmd
    }

    /// Whether this engine can load `model_type`; `None` when its model list is unknown.
    pub fn supports(&self, model_type: &str, architectures: &[String]) -> Option<bool> {
        if self.models.is_empty() {
            return None;
        }
        for a in architectures {
            if let Some((_, _, target)) = self.arch_remap.iter().find(|(m, ar, _)| m == model_type && ar == a) {
                return Some(self.models.contains(target));
            }
        }
        let target = self.remap.get(model_type).map(String::as_str).unwrap_or(model_type);
        Some(self.models.contains(target))
    }
}

pub fn platform_supported() -> bool {
    cfg!(all(target_os = "macos", target_arch = "aarch64"))
}

/// Why no engine is usable.
#[derive(Debug, Clone)]
pub enum Missing {
    Unsupported,
    NotInstalled,
    Broken(String),
}

impl Missing {
    fn message(&self, kind: Kind) -> String {
        let label = kind.label();
        match self {
            Missing::Unsupported => "MLX needs a Mac with Apple Silicon".into(),
            Missing::NotInstalled => format!("{label} not installed — install it in Settings → MLX"),
            Missing::Broken(e) => format!("{label} is not working ({e}) — reinstall it in Settings → MLX"),
        }
    }

    fn into_api(self, kind: Kind) -> ApiError {
        let code = match self {
            Missing::Unsupported => "mlx_unsupported",
            Missing::NotInstalled => "mlx_not_installed",
            Missing::Broken(_) => "mlx_broken",
        };
        ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, code, self.message(kind))
    }
}

// ---------- discovery ----------

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// PATH plus the usual install locations: apps launched from Finder get a minimal PATH.
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(h) = home() {
        dirs.push(h.join(".local/bin"));
        dirs.push(h.join(".cargo/bin"));
    }
    dirs.push("/opt/homebrew/bin".into());
    dirs.push("/usr/local/bin".into());
    // `pip install --user` scripts, newest Python first.
    if let Some(py) = home().map(|h| h.join("Library/Python")) {
        let mut versions: Vec<PathBuf> =
            std::fs::read_dir(py).into_iter().flatten().flatten().map(|e| e.path().join("bin")).collect();
        versions.sort_by(|a, b| b.cmp(a));
        dirs.extend(versions);
    }
    dirs
}

fn find_in_dirs(name: &str) -> Option<PathBuf> {
    search_dirs().into_iter().map(|d| d.join(name)).find(|p| is_executable(p))
}

pub fn find_uv() -> Option<PathBuf> {
    find_in_dirs("uv")
}

fn find_python() -> Option<PathBuf> {
    find_in_dirs("python3").or_else(|| Some(PathBuf::from("/usr/bin/python3")).filter(|p| is_executable(p)))
}

/// `uv tool dir`, or uv's default when uv cannot be asked.
async fn uv_tool_dir() -> Option<PathBuf> {
    if let Some(uv) = find_uv() {
        let out = tokio::time::timeout(Duration::from_secs(5), Command::new(uv).args(["tool", "dir"]).output()).await;
        if let Ok(Ok(o)) = out {
            let dir = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if o.status.success() && !dir.is_empty() {
                return Some(dir.into());
            }
        }
    }
    let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| home().map(|h| h.join(".local/share")))?;
    Some(data.join("uv/tools"))
}

/// The configured or auto-detected server; `Err` when a configured path is unusable.
async fn discover(s: &AppState, kind: Kind) -> ApiResult<Result<Option<PathBuf>, String>> {
    if let Some(custom) = get_setting(s, kind.path_key()).await? {
        let p = PathBuf::from(&custom);
        return Ok(if is_executable(&p) { Ok(Some(p)) } else { Err(format!("{custom} is not an executable file")) });
    }
    if let Some(p) = find_in_dirs(kind.server_bin()) {
        return Ok(Ok(Some(p)));
    }
    let tool = uv_tool_dir().await.map(|d| d.join(kind.package()).join("bin").join(kind.server_bin()));
    Ok(Ok(tool.filter(|p| is_executable(p))))
}

/// Interpreter command from a script's shebang, including pip's `/bin/sh` trampoline for long paths.
fn interpreter(script: &str) -> Option<Vec<String>> {
    let mut lines = script.lines();
    let first = lines.next()?.strip_prefix("#!")?;
    let parts: Vec<String> = first.split_whitespace().map(String::from).collect();
    let prog = parts.first()?;
    if prog.ends_with("/sh") {
        let re = Regex::new(r#"exec'\s+(?:"([^"]+)"|(\S+))"#).unwrap();
        return lines.take(3).find_map(|l| {
            let c = re.captures(l)?;
            c.get(1).or(c.get(2)).map(|m| vec![m.as_str().to_string()])
        });
    }
    if prog.ends_with("/env") {
        let rest: Vec<String> = parts[1..].iter().filter(|p| !p.starts_with('-')).cloned().collect();
        return Some(rest).filter(|r| !r.is_empty());
    }
    Some(parts)
}

async fn run_capture(mut cmd: Command) -> Result<(bool, String, String), String> {
    cmd.stdin(Stdio::null()).kill_on_drop(true);
    match tokio::time::timeout(PROBE_TIMEOUT, cmd.output()).await {
        Ok(Ok(o)) => Ok((
            o.status.success(),
            String::from_utf8_lossy(&o.stdout).into_owned(),
            String::from_utf8_lossy(&o.stderr).into_owned(),
        )),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(format!("timed out after {}s", PROBE_TIMEOUT.as_secs())),
    }
}

fn tail_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

/// Runs `--help` (must succeed and list `--model`) and asks the tool's Python for version and model types.
async fn probe(path: &Path, kind: Kind) -> Result<Engine, String> {
    let mut help = Command::new(path);
    help.arg("--help").env("PYTHONUNBUFFERED", "1");
    let introspect = async {
        let script = tokio::fs::read(path).await.ok()?;
        let head = String::from_utf8_lossy(&script[..script.len().min(4096)]).into_owned();
        let interp = interpreter(&head)?;
        let mut cmd = Command::new(&interp[0]);
        cmd.args(&interp[1..]).args(["-c", &INTROSPECT.replace("mlx_lm", kind.module())]);
        let (ok, out, _) = run_capture(cmd).await.ok()?;
        let line = out.lines().rev().find(|l| l.trim_start().starts_with('{'))?;
        ok.then(|| serde_json::from_str::<Introspection>(line).ok()).flatten()
    };
    let (help, info) = tokio::join!(run_capture(help), introspect);
    let (ok, out, err) = help.map_err(|e| format!("could not run {}: {e}", path.display()))?;
    let text = format!("{out}\n{err}");
    if !ok || !text.contains("--model") {
        return Err(format!("`{} --help` failed: {}", path.display(), tail_lines(&text, 3)));
    }
    let flags = Regex::new(r"--[a-z][a-z0-9-]+").unwrap().find_iter(&text).map(|m| m.as_str().to_string()).collect();
    let info = info.unwrap_or_default();
    Ok(Engine {
        kind,
        path: path.to_path_buf(),
        version: info.version,
        flags,
        models: info.models.into_iter().collect(),
        remap: info.remap,
        arch_remap: info.arch_remap,
    })
}

fn mtime(p: &Path) -> Option<SystemTime> {
    std::fs::metadata(p).and_then(|m| m.modified()).ok()
}

/// The usable engine of `kind`, probed once per executable version.
pub async fn engine(s: &AppState, kind: Kind) -> ApiResult<Result<Arc<Engine>, Missing>> {
    if !platform_supported() {
        return Ok(Err(Missing::Unsupported));
    }
    let path = match discover(s, kind).await? {
        Ok(Some(p)) => p,
        Ok(None) => return Ok(Err(Missing::NotInstalled)),
        Err(e) => return Ok(Err(Missing::Broken(e))),
    };
    let mtime = mtime(&path);
    let mut cache = s.mlx.engines[kind as usize].lock().await;
    if let Some(c) = cache.as_ref().filter(|c| c.path == path && c.mtime == mtime) {
        return Ok(c.result.clone().map_err(Missing::Broken));
    }
    let result = probe(&path, kind).await.map(Arc::new);
    *cache = Some(Cached { path, mtime, result: result.clone() });
    Ok(result.map_err(Missing::Broken))
}

/// The engine, or a 422 explaining how to get one.
pub async fn require_engine(s: &AppState, kind: Kind) -> ApiResult<Arc<Engine>> {
    engine(s, kind).await?.map_err(|m| m.into_api(kind))
}

/// How an MLX model runs with the engines installed now.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub kind: Kind,
    /// Why neither engine can run it.
    pub unsupported: Option<String>,
    /// What the user should know (text-only, needs the vision engine).
    pub note: Option<String>,
}

/// Picks the engine for a model: vision models go to mlx-vlm when it can load them (or is not
/// installed yet and mlx_lm can't run them either); everything else to mlx_lm.
pub async fn plan(s: &AppState, cfg: &ModelConfig) -> ApiResult<Plan> {
    let lm = engine(s, Kind::Lm).await?.ok();
    let vlm = if cfg.vision { engine(s, Kind::Vlm).await?.ok() } else { None };
    Ok(decide(cfg, lm.as_deref(), vlm.as_deref()))
}

fn decide(cfg: &ModelConfig, lm: Option<&Engine>, vlm: Option<&Engine>) -> Plan {
    let plan = |kind, unsupported: Option<String>, note: Option<&str>| Plan { kind, unsupported, note: note.map(String::from) };
    let Some(mt) = cfg.model_type.as_deref() else {
        return plan(Kind::Lm, Some("config.json has no model_type, so MLX can't load this model (it is likely not a language model).".into()), None);
    };
    let version = |e: Option<&Engine>| e.and_then(|e| e.version.as_deref()).map(|v| format!(" {v}")).unwrap_or_default();
    let lm_ok = lm.and_then(|e| e.supports(mt, &cfg.architectures));
    if cfg.vision {
        match vlm.map(|e| e.supports(mt, &cfg.architectures)) {
            Some(Some(true) | None) => return plan(Kind::Vlm, None, Some("Vision-language model: runs with mlx-vlm; image input supported.")),
            None if lm_ok != Some(true) => {
                return plan(Kind::Vlm, None, Some("Vision-language model: needs the MLX vision engine (mlx-vlm), installable in Settings → MLX."))
            }
            None => {
                return plan(
                    Kind::Lm,
                    None,
                    Some("Vision-language model: runs text-only with mlx_lm; install the MLX vision engine (mlx-vlm) in Settings → MLX for image input."),
                )
            }
            Some(Some(false)) if lm_ok == Some(true) => {
                return plan(Kind::Lm, None, Some("Vision-language model: mlx-vlm can't load it, so mlx_lm runs its text part only; image input is not supported."))
            }
            Some(Some(false)) => {
                return plan(
                    Kind::Vlm,
                    Some(format!("Neither mlx-vlm{} nor mlx_lm{} supports the '{mt}' architecture.", version(vlm), version(lm))),
                    None,
                )
            }
        }
    }
    match lm_ok {
        Some(false) => plan(Kind::Lm, Some(format!("mlx_lm{} doesn't support the '{mt}' architecture.", version(lm))), None),
        _ => plan(Kind::Lm, None, None),
    }
}

// ---------- endpoints ----------

/// One engine's state.
#[derive(Serialize)]
pub struct EngineStatus {
    available: bool,
    path: Option<String>,
    /// `path` comes from the user's setting rather than auto-detection.
    custom_path: bool,
    version: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct Status {
    /// macOS on Apple Silicon.
    supported: bool,
    /// The text engine (`mlx_lm.server`).
    #[serde(flatten)]
    text: EngineStatus,
    /// The vision engine (`mlx_vlm.server`).
    vision: EngineStatus,
    uv_available: bool,
    installing: bool,
    /// `mlx_lm` or `mlx_vlm` while installing (or last installed, with `install_log`).
    install_engine: Option<&'static str>,
    install_log: Vec<String>,
}

async fn engine_status(s: &AppState, kind: Kind) -> ApiResult<EngineStatus> {
    let custom = get_setting(s, kind.path_key()).await?;
    let found = engine(s, kind).await?;
    let cached_path = s.mlx.engines[kind as usize].lock().await.as_ref().map(|c| c.path.to_string_lossy().into_owned());
    let (available, path, version, error) = match found {
        Ok(e) => (true, Some(e.path.to_string_lossy().into_owned()), e.version.clone(), None),
        Err(Missing::NotInstalled) => (false, None, None, None),
        Err(m @ Missing::Unsupported) => (false, None, None, Some(m.message(kind))),
        Err(Missing::Broken(e)) => (false, custom.clone().or(cached_path), None, Some(e)),
    };
    Ok(EngineStatus { available, path, custom_path: custom.is_some(), version, error })
}

async fn status(s: &AppState) -> ApiResult<Status> {
    let (installing, install_engine, install_log) = {
        let st = s.mlx.install.lock().unwrap();
        (st.running, st.kind.map(Kind::name), st.log.iter().cloned().collect())
    };
    let (text, vision) = tokio::join!(engine_status(s, Kind::Lm), engine_status(s, Kind::Vlm));
    Ok(Status {
        supported: platform_supported(),
        text: text?,
        vision: vision?,
        uv_available: find_uv().is_some(),
        installing,
        install_engine,
        install_log,
    })
}

pub async fn get_status(State(s): State<Shared>) -> ApiResult<Json<Status>> {
    Ok(Json(status(&s).await?))
}

#[derive(Deserialize)]
pub struct PutReq {
    /// Empty or null returns to auto-detection.
    path: Option<String>,
    /// `vision` sets the mlx-vlm server; default the mlx_lm one.
    engine: Option<String>,
}

fn expand_home(p: &str) -> PathBuf {
    match (p.strip_prefix("~/"), home()) {
        (Some(rest), Some(h)) => h.join(rest),
        _ => PathBuf::from(p),
    }
}

pub async fn put_path(State(s): State<Shared>, Json(req): Json<PutReq>) -> ApiResult<Json<Status>> {
    let kind = Kind::parse(req.engine.as_deref());
    let bin = kind.server_bin();
    match req.path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        None => delete_setting(&s, kind.path_key()).await?,
        Some(raw) => {
            let p = expand_home(raw);
            // A directory may be the tool's folder or its bin/.
            let exe = if p.is_dir() {
                [p.join(bin), p.join("bin").join(bin)].into_iter().find(|c| is_executable(c))
            } else {
                Some(p.clone()).filter(|c| is_executable(c))
            }
            .ok_or_else(|| ApiError::bad_request("invalid_path", format!("{raw} is not an executable {bin}")))?;
            let engine = probe(&exe, kind).await.map_err(|e| ApiError::bad_request("invalid_path", e))?;
            set_setting(&s, kind.path_key(), &exe.to_string_lossy()).await?;
            let mtime = mtime(&exe);
            *s.mlx.engines[kind as usize].lock().await = Some(Cached { path: exe, mtime, result: Ok(Arc::new(engine)) });
        }
    }
    Ok(Json(status(&s).await?))
}

fn push_line(s: &AppState, line: String) {
    {
        let mut st = s.mlx.install.lock().unwrap();
        if st.log.len() >= INSTALL_LOG_LINES {
            st.log.pop_front();
        }
        st.log.push_back(line.clone());
    }
    s.emit(Event::MlxInstall { line: Some(line), done: None, ok: None, error: None });
}

#[derive(Deserialize)]
pub struct InstallQuery {
    /// `vision` installs mlx-vlm; default mlx-lm.
    engine: Option<String>,
}

pub async fn install(State(s): State<Shared>, Query(q): Query<InstallQuery>) -> ApiResult<Json<Value>> {
    let kind = Kind::parse(q.engine.as_deref());
    if !platform_supported() {
        return Err(ApiError::bad_request("mlx_unsupported", Missing::Unsupported.message(kind)));
    }
    let package = kind.package();
    let (program, args): (PathBuf, Vec<&str>) = if let Some(uv) = find_uv() {
        (uv, vec!["tool", "install", "--upgrade", package])
    } else if let Some(py) = find_python() {
        (py, vec!["-m", "pip", "install", "--user", "--upgrade", package])
    } else {
        return Err(ApiError::conflict(
            "no_installer",
            "neither uv nor python3 was found; install uv (https://docs.astral.sh/uv/) and try again",
        ));
    };
    {
        let mut st = s.mlx.install.lock().unwrap();
        if st.running {
            return Err(ApiError::conflict("already_installing", "an MLX engine is already being installed"));
        }
        st.running = true;
        st.kind = Some(kind);
        st.log.clear();
    }
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    tokio::spawn(run_install(s.clone(), kind, program, args));
    Ok(Json(json!({ "ok": true })))
}

fn spawn_install_reader(s: Shared, r: impl AsyncRead + Unpin + Send + 'static) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(r).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() {
                push_line(&s, line);
            }
        }
    })
}

async fn run_install(s: Shared, kind: Kind, program: PathBuf, args: Vec<String>) {
    push_line(&s, format!("$ {} {}", program.display(), args.join(" ")));
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .env("NO_COLOR", "1")
        .env("PIP_DISABLE_PIP_VERSION_CHECK", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let result = match cmd.spawn() {
        Err(e) => Err(format!("could not start {}: {e}", program.display())),
        Ok(mut child) => {
            let readers = [
                child.stdout.take().map(|o| spawn_install_reader(s.clone(), o)),
                child.stderr.take().map(|e| spawn_install_reader(s.clone(), e)),
            ];
            let status = child.wait().await;
            for r in readers.into_iter().flatten() {
                let _ = r.await;
            }
            match status {
                Ok(st) if st.success() => Ok(()),
                Ok(st) => Err(format!("installer exited with {st}")),
                Err(e) => Err(e.to_string()),
            }
        }
    };
    *s.mlx.engines[kind as usize].lock().await = None;
    let result = match result {
        Ok(()) => match engine(&s, kind).await {
            Ok(Ok(e)) => {
                push_line(&s, format!("{} {} ready at {}", kind.module(), e.version.as_deref().unwrap_or("?"), e.path.display()));
                Ok(())
            }
            Ok(Err(m)) => Err(format!("installed, but the engine is unusable: {}", m.message(kind))),
            Err(e) => Err(e.message),
        },
        Err(e) => Err(e),
    };
    if let Err(e) = &result {
        tracing::warn!("{} install failed: {e}", kind.package());
    }
    s.mlx.install.lock().unwrap().running = false;
    s.emit(Event::MlxInstall { line: None, done: Some(true), ok: Some(result.is_ok()), error: result.err() });
}

// ---------- MLX repos and models ----------

/// What the daemon needs from an MLX model's `config.json`.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct ModelConfig {
    pub model_type: Option<String>,
    pub architectures: Vec<String>,
    pub ctx_max: Option<u64>,
    pub bits: Option<u64>,
    /// Has a vision tower (`vision_config`): mlx_lm runs at most its text part.
    pub vision: bool,
    /// f16 KV-cache bytes per context token.
    pub kv_bytes_per_token: Option<u64>,
}

/// Parses `config.json`; multimodal configs keep the language model under `text_config`.
pub fn parse_config(v: &Value) -> ModelConfig {
    let text = v.get("text_config").filter(|t| t.is_object());
    let num = |key: &str| v.get(key).and_then(Value::as_u64).or_else(|| text.and_then(|t| t.get(key)).and_then(Value::as_u64));
    let bits = ["quantization", "quantization_config"]
        .iter()
        .find_map(|k| v.get(*k).and_then(|q| q.get("bits")).and_then(Value::as_u64));
    let kv = (|| {
        let layers = num("num_hidden_layers")?;
        let heads = num("num_attention_heads")?;
        let kv_heads = num("num_key_value_heads").unwrap_or(heads);
        let head_dim = num("head_dim").or_else(|| Some(num("hidden_size")? / heads.max(1)))?;
        Some(2 * layers * kv_heads * head_dim * 2)
    })();
    let architectures = match v.get("architectures") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(String::from).collect(),
        Some(Value::String(a)) => vec![a.clone()],
        _ => vec![],
    };
    ModelConfig {
        model_type: v.get("model_type").and_then(Value::as_str).map(String::from),
        architectures,
        ctx_max: num("max_position_embeddings"),
        bits,
        vision: v.get("vision_config").is_some_and(|c| c.is_object()),
        kv_bytes_per_token: kv.filter(|k| *k > 0),
    }
}

/// Reads and parses `<dir>/config.json`.
pub fn read_config(dir: &Path) -> Option<ModelConfig> {
    let bytes = std::fs::read(dir.join("config.json")).ok()?;
    serde_json::from_slice::<Value>(&bytes).ok().map(|v| parse_config(&v))
}

/// Quant tag stored on the model, e.g. `4bit`.
pub fn quant_tag(bits: Option<u64>) -> Option<String> {
    bits.map(|b| format!("{b}bit"))
}

/// Variant label shown in the catalog, e.g. `MLX 4-bit`.
pub fn variant_label(bits: Option<u64>) -> String {
    match bits {
        Some(b) => format!("MLX {b}-bit"),
        None => "MLX".into(),
    }
}

fn is_weights(name: &str) -> bool {
    name.ends_with(".safetensors")
}

/// Files mlx_lm needs: top-level weights plus configs, tokenizer and chat templates at any depth.
fn wanted(path: &str) -> bool {
    if path.split('/').any(|c| c.is_empty() || c.starts_with('.')) {
        return false;
    }
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    if is_weights(&name) {
        return !path.contains('/');
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    matches!(ext, "json" | "model" | "tiktoken" | "jinja")
        || name.starts_with("tokenizer")
        || (ext == "txt" && (name.contains("merges") || name.contains("vocab")))
}

/// The files to download, sorted by path.
pub fn select_files(files: &[FileEntry]) -> Vec<FileEntry> {
    let mut out: Vec<FileEntry> = files.iter().filter(|f| wanted(&f.path)).cloned().collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// The single variant of an MLX repo, or `None` without `config.json` and top-level safetensors.
pub fn variant(files: &[FileEntry], cfg: &ModelConfig, url: impl Fn(&str) -> String) -> Option<Variant> {
    let selected = select_files(files);
    let has_weights = selected.iter().any(|f| !f.path.contains('/') && is_weights(&f.path));
    let has_config = selected.iter().any(|f| f.path == "config.json");
    if !has_weights || !has_config {
        return None;
    }
    let size_bytes = selected.iter().map(|f| f.size).sum();
    Some(Variant {
        key: VARIANT_KEY.into(),
        quant: Some(variant_label(cfg.bits)),
        files: selected
            .into_iter()
            .map(|f| RemoteFile { url: url(&f.path), path: f.path, size: f.size, sha256: f.sha256 })
            .collect(),
        size_bytes,
        required_bytes: 0,
        mmproj: None,
        fit: Fit::Fits,
        params: None,
        est_tps: None,
    })
}

/// Whether the model's chat template renders tool definitions (mlx_lm has no `/props`).
pub fn template_supports_tools(dir: &Path) -> bool {
    let mut templates: Vec<String> = Vec::new();
    for name in ["chat_template.jinja", "chat_template.json"] {
        if let Ok(t) = std::fs::read_to_string(dir.join(name)) {
            templates.push(t);
        }
    }
    if let Ok(bytes) = std::fs::read(dir.join("tokenizer_config.json")) {
        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
            match v.get("chat_template") {
                Some(Value::String(t)) => templates.push(t.clone()),
                Some(Value::Array(named)) => templates
                    .extend(named.iter().filter_map(|t| t.get("template").and_then(Value::as_str)).map(String::from)),
                _ => {}
            }
        }
    }
    templates.iter().any(|t| t.contains("tools"))
}

// ---------- readiness ----------

/// Health of a spawned mlx_vlm.server: `Some(Ok(()))` once the model is loaded, `Some(Err)` when
/// the preload failed, `None` while loading.
fn vlm_health(v: &Value) -> Option<Result<(), String>> {
    if let Some(failures) = v.get("preload_failures").and_then(Value::as_object).filter(|f| !f.is_empty()) {
        let detail: Vec<String> = failures.values().map(|f| f.as_str().map(String::from).unwrap_or_else(|| f.to_string())).collect();
        return Some(Err(format!("mlx_vlm.server could not load the model: {}", detail.join("; "))));
    }
    v.get("model_ready").and_then(Value::as_bool).filter(|r| *r).map(|_| Ok(()))
}

/// Waits until a spawned MLX server has the model in memory. Both servers answer `/health` while
/// the model still loads on a background thread: mlx_vlm reports `model_ready` there, mlx_lm is
/// ready after a 1-token completion. `Ok(false)` means the instance was unloaded meanwhile.
pub async fn wait_ready(
    http: &reqwest::Client,
    kind: Kind,
    port: u16,
    child: &Arc<Mutex<Child>>,
    closed: impl Fn() -> bool,
) -> Result<bool, String> {
    let started = Instant::now();
    let bin = kind.server_bin();
    let base = format!("http://127.0.0.1:{port}");
    let health_url = format!("{base}/health");
    let load_failed = || format!("{bin} could not load the model");
    let timed_out = || format!("{bin} did not become ready within {}s", LOAD_TIMEOUT.as_secs());

    loop {
        if closed() {
            return Ok(false);
        }
        if let Ok(Some(status)) = child.lock().await.try_wait() {
            return Err(format!("{bin} exited during load ({status})"));
        }
        if started.elapsed() > LOAD_TIMEOUT {
            return Err(timed_out());
        }
        // Older servers have no /health: any answer means it is listening.
        if let Ok(r) = http.get(&health_url).timeout(Duration::from_secs(2)).send().await {
            if r.status() == StatusCode::SERVICE_UNAVAILABLE && kind == Kind::Lm {
                return Err(load_failed());
            }
            if kind == Kind::Lm {
                break;
            }
            if let Ok(v) = r.json::<Value>().await {
                match vlm_health(&v) {
                    Some(Ok(())) => return Ok(true),
                    Some(Err(e)) => return Err(e),
                    None => {}
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    let warmup = http
        .post(format!("{base}/v1/completions"))
        .json(&json!({ "prompt": "Hi", "max_tokens": 1, "stream": false }))
        .send();
    tokio::pin!(warmup);
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    loop {
        tokio::select! {
            r = &mut warmup => {
                return match r {
                    Ok(r) if r.status().is_success() => Ok(true),
                    Ok(r) => {
                        let status = r.status();
                        let body: String = r.text().await.unwrap_or_default().chars().take(300).collect();
                        Err(format!("{bin} returned {status} while loading: {body}"))
                    }
                    Err(e) => Err(format!("{bin} failed while loading: {e}")),
                };
            }
            _ = tick.tick() => {
                if closed() {
                    return Ok(false);
                }
                if let Ok(Some(status)) = child.lock().await.try_wait() {
                    return Err(format!("{bin} exited during load ({status})"));
                }
                if started.elapsed() > LOAD_TIMEOUT {
                    return Err(timed_out());
                }
                if let Ok(r) = http.get(&health_url).timeout(Duration::from_secs(2)).send().await {
                    if r.status() == StatusCode::SERVICE_UNAVAILABLE {
                        return Err(load_failed());
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(path: &str, size: u64) -> FileEntry {
        FileEntry { path: path.into(), size, sha256: is_weights(path).then(|| format!("sha-{path}")) }
    }

    /// Tree listing of mlx-community/Qwen3-0.6B-4bit plus a few distractors.
    fn tree() -> Vec<FileEntry> {
        vec![
            f(".gitattributes", 1570),
            f("README.md", 873),
            f("added_tokens.json", 707),
            f("config.json", 937),
            f("merges.txt", 1_671_853),
            f("model.safetensors", 335_450_584),
            f("model.safetensors.index.json", 49_000),
            f("special_tokens_map.json", 613),
            f("tokenizer.json", 11_422_654),
            f("tokenizer_config.json", 9_732),
            f("vocab.json", 2_776_833),
            f("chat_template.jinja", 4_000),
            f("additional_chat_templates/tool_use.jinja", 2_000),
            f("original/model.safetensors", 1_200_000_000),
            f("figures/benchmark.png", 50_000),
            f("convert.py", 3_000),
        ]
    }

    #[test]
    fn selects_runtime_files_only() {
        let paths: Vec<String> = select_files(&tree()).into_iter().map(|f| f.path).collect();
        assert_eq!(
            paths,
            [
                "added_tokens.json",
                "additional_chat_templates/tool_use.jinja",
                "chat_template.jinja",
                "config.json",
                "merges.txt",
                "model.safetensors",
                "model.safetensors.index.json",
                "special_tokens_map.json",
                "tokenizer.json",
                "tokenizer_config.json",
                "vocab.json",
            ]
        );
    }

    #[test]
    fn builds_one_named_variant() {
        let cfg = parse_config(&json!({ "model_type": "qwen3", "quantization": { "group_size": 64, "bits": 4 } }));
        let v = variant(&tree(), &cfg, |p| format!("https://hf.co/r/resolve/main/{p}")).unwrap();
        assert_eq!(v.key, "mlx");
        assert_eq!(v.quant.as_deref(), Some("MLX 4-bit"));
        assert_eq!(v.files.len(), 11);
        assert_eq!(v.size_bytes, v.files.iter().map(|f| f.size).sum::<u64>());
        let weights = v.files.iter().find(|f| f.path == "model.safetensors").unwrap();
        assert_eq!(weights.sha256.as_deref(), Some("sha-model.safetensors"));
        assert_eq!(weights.url, "https://hf.co/r/resolve/main/model.safetensors");

        let unquantized = variant(&tree(), &parse_config(&json!({ "model_type": "qwen3" })), |p| p.to_string()).unwrap();
        assert_eq!(unquantized.quant.as_deref(), Some("MLX"));
    }

    #[test]
    fn no_variant_without_weights_or_config() {
        let cfg = ModelConfig::default();
        let no_weights: Vec<FileEntry> = tree().into_iter().filter(|f| f.path != "model.safetensors").collect();
        assert!(variant(&no_weights, &cfg, |p| p.to_string()).is_none());
        let no_config: Vec<FileEntry> = tree().into_iter().filter(|f| f.path != "config.json").collect();
        assert!(variant(&no_config, &cfg, |p| p.to_string()).is_none());
    }

    #[test]
    fn parses_config_and_text_config() {
        let qwen = parse_config(&json!({
            "architectures": ["Qwen3ForCausalLM"], "model_type": "qwen3", "head_dim": 128, "hidden_size": 1024,
            "max_position_embeddings": 40960, "num_attention_heads": 16, "num_hidden_layers": 28,
            "num_key_value_heads": 8, "quantization_config": { "bits": 8 }
        }));
        assert_eq!(qwen.model_type.as_deref(), Some("qwen3"));
        assert_eq!(qwen.architectures, ["Qwen3ForCausalLM"]);
        assert_eq!(qwen.ctx_max, Some(40960));
        assert_eq!(qwen.bits, Some(8));
        assert_eq!(qwen.kv_bytes_per_token, Some(2 * 28 * 8 * 128 * 2));
        assert!(!qwen.vision);
        assert_eq!(quant_tag(qwen.bits).as_deref(), Some("8bit"));

        let vlm = parse_config(&json!({
            "model_type": "gemma3", "vision_config": {}, "text_config": {
                "max_position_embeddings": 131072, "num_attention_heads": 8, "num_hidden_layers": 34, "hidden_size": 2560
            }
        }));
        assert!(vlm.vision);
        assert_eq!(vlm.ctx_max, Some(131072));
        assert_eq!(vlm.kv_bytes_per_token, Some(2 * 34 * 8 * 320 * 2));
    }

    #[test]
    fn reads_interpreter_from_shebang() {
        assert_eq!(interpreter("#!/Users/me/.local/share/uv/tools/mlx-lm/bin/python\nimport sys"), Some(vec![
            "/Users/me/.local/share/uv/tools/mlx-lm/bin/python".to_string()
        ]));
        assert_eq!(interpreter("#!/usr/bin/env -S python3\n"), Some(vec!["python3".to_string()]));
        let trampoline = "#!/bin/sh\n'''exec' \"/Users/me/Library/Application Support/x/python\" \"$0\" \"$@\"\n' '''";
        assert_eq!(interpreter(trampoline), Some(vec!["/Users/me/Library/Application Support/x/python".to_string()]));
        assert_eq!(interpreter("not a script"), None);
    }

    #[test]
    fn model_type_support_uses_remapping() {
        let e = Engine {
            models: ["llama", "qwen3", "mistral3"].into_iter().map(String::from).collect(),
            remap: [("mistral".to_string(), "llama".to_string())].into_iter().collect(),
            arch_remap: vec![("llava".into(), "LlavaForConditionalGeneration".into(), "mistral3".into())],
            ..Default::default()
        };
        assert_eq!(e.supports("qwen3", &[]), Some(true));
        assert_eq!(e.supports("mistral", &[]), Some(true));
        assert_eq!(e.supports("llava", &["LlavaForConditionalGeneration".into()]), Some(true));
        assert_eq!(e.supports("whisper", &[]), Some(false));
        assert_eq!(Engine::default().supports("qwen3", &[]), None);
    }

    fn engine_with(kind: Kind, models: &[&str]) -> Engine {
        Engine { kind, version: Some("1.0".into()), models: models.iter().map(|m| m.to_string()).collect(), ..Default::default() }
    }

    #[test]
    fn vision_models_go_to_mlx_vlm_when_it_can_load_them() {
        let vision = |mt: &str| ModelConfig { model_type: Some(mt.into()), vision: true, ..Default::default() };
        let text = ModelConfig { model_type: Some("qwen3".into()), ..Default::default() };
        let lm = engine_with(Kind::Lm, &["qwen3", "gemma3"]);
        let vlm = engine_with(Kind::Vlm, &["inkling2", "gemma3", "idefics3"]);
        let mut vlm_remap = engine_with(Kind::Vlm, &["inkling2"]);
        vlm_remap.remap.insert("inkling2_loop".into(), "inkling2".into());

        // mlx-vlm installed and supports it (through its remapping): vision engine, no error.
        let p = decide(&vision("inkling2_loop"), Some(&lm), Some(&vlm_remap));
        assert_eq!((p.kind, p.unsupported), (Kind::Vlm, None));
        // mlx-vlm missing and mlx_lm can't run it: still the vision engine (to be installed).
        let p = decide(&vision("inkling2_loop"), Some(&lm), None);
        assert_eq!((p.kind, p.unsupported.is_none()), (Kind::Vlm, true));
        assert!(p.note.unwrap().contains("needs the MLX vision engine"));
        // mlx-vlm missing, mlx_lm runs the text part: text-only with a hint.
        let p = decide(&vision("gemma3"), Some(&lm), None);
        assert_eq!(p.kind, Kind::Lm);
        assert!(p.note.unwrap().contains("text-only"));
        // Both installed and support it: images win.
        assert_eq!(decide(&vision("gemma3"), Some(&lm), Some(&vlm)).kind, Kind::Vlm);
        // Neither can load it.
        let p = decide(&vision("whisper"), Some(&lm), Some(&vlm));
        assert!(p.unsupported.unwrap().contains("Neither mlx-vlm 1.0 nor mlx_lm 1.0"));
        // Text models stay on mlx_lm.
        assert_eq!(decide(&text, Some(&lm), Some(&vlm)), Plan { kind: Kind::Lm, unsupported: None, note: None });
        let p = decide(&ModelConfig { model_type: Some("mamba9".into()), ..Default::default() }, Some(&lm), None);
        assert!(p.unsupported.unwrap().contains("doesn't support the 'mamba9'"));
    }

    #[test]
    fn vision_server_health() {
        assert_eq!(vlm_health(&json!({ "model_ready": false, "preload_in_progress": true, "preload_failures": {} })), None);
        assert_eq!(vlm_health(&json!({ "model_ready": true, "preload_failures": {} })), Some(Ok(())));
        let failed = vlm_health(&json!({ "model_ready": false, "preload_failures": { "text": "unsupported model type" } }));
        assert!(matches!(failed, Some(Err(e)) if e.contains("unsupported model type")));
    }
}
