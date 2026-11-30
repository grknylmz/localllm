//! Coding-agent launcher: runs pi, omp and opencode in daemon-owned terminals, wired to the
//! local OpenAI-compatible server through a `localllm` provider in each harness's config.

pub mod arena;
pub mod config;
pub mod git;
pub mod harness;
pub mod pty;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Path as UrlPath, Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use self::harness::{agent_home, sh_quote, Detected, Harness};
use self::pty::{Session, Spec};
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::models::{self, all_models, get_model, slugs};
use crate::settings;
use crate::state::{new_id, now, Shared};

pub use self::pty::attach;

#[derive(Default)]
pub struct AgentManager {
    sessions: std::sync::Mutex<HashMap<String, Arc<Session>>>,
    detected: tokio::sync::Mutex<Option<Detected>>,
    /// Serializes every harness config write.
    config_lock: tokio::sync::Mutex<()>,
    /// Last config write failure per harness: (message, snippet to paste by hand).
    config_errors: std::sync::Mutex<HashMap<&'static str, (String, String)>>,
}

impl AgentManager {
    pub fn session(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    /// Cached harness detection; `force` re-runs it.
    async fn detected(&self, force: bool) -> Detected {
        let mut guard = self.detected.lock().await;
        if force || guard.is_none() {
            *guard = Some(harness::detect().await);
        }
        guard.clone().unwrap_or_default()
    }

    /// Stops every running session: SIGHUP, then SIGKILL for those still running after 2 s.
    pub async fn shutdown(&self) {
        let running: Vec<Arc<Session>> = self.sessions.lock().unwrap().values().filter(|s| s.running()).cloned().collect();
        if running.is_empty() {
            return;
        }
        for s in &running {
            s.signal(libc::SIGHUP);
        }
        for _ in 0..20 {
            if running.iter().all(|s| !s.running()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        for s in &running {
            s.signal(libc::SIGKILL);
        }
    }
}

/// Rewrites connected harness configs in the background (models or port changed).
pub fn spawn_sync(s: &Shared) {
    tokio::spawn(config::sync_connected(s.clone()));
}

/// Advances every session's activity twice a second: emits changes and types in starting prompts.
pub fn spawn_ticker(s: &Shared) {
    let s = s.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_millis(500));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            every.tick().await;
            let running: Vec<Arc<Session>> =
                s.agents.sessions.lock().unwrap().values().filter(|x| x.running()).cloned().collect();
            let now = Instant::now();
            for x in running {
                let (changed, inject) = x.tick(now);
                if let Some(activity) = changed {
                    s.emit(Event::AgentActivity { id: x.id.clone(), activity: activity.into() });
                }
                if let Some(prompt) = inject {
                    x.send_text(&prompt);
                }
            }
        }
    });
}

#[derive(Serialize)]
pub struct HarnessView {
    id: &'static str,
    name: &'static str,
    installed: bool,
    path: Option<String>,
    connected: bool,
    config_path: String,
    config_error: Option<String>,
    snippet: Option<String>,
    install_command: &'static str,
    pins_model: bool,
}

async fn harness_view(s: &Shared, h: &'static Harness, det: &Detected) -> ApiResult<HarnessView> {
    let bin = det.bins.get(h.id);
    let err = s.agents.config_errors.lock().unwrap().get(h.id).cloned();
    Ok(HarnessView {
        id: h.id,
        name: h.name,
        installed: bin.is_some(),
        path: bin.map(|p| p.to_string_lossy().into_owned()),
        connected: config::is_connected(s, h.id).await?,
        config_path: h.config_path().to_string_lossy().into_owned(),
        config_error: err.as_ref().map(|e| e.0.clone()),
        snippet: err.map(|e| e.1),
        install_command: h.install_command,
        pins_model: h.pins_model,
    })
}

async fn harness_views(s: &Shared, det: &Detected) -> ApiResult<Vec<HarnessView>> {
    let mut out = Vec::new();
    for h in &harness::HARNESSES {
        out.push(harness_view(s, h, det).await?);
    }
    Ok(out)
}

fn find_harness(id: &str) -> ApiResult<&'static Harness> {
    harness::get(id).ok_or_else(|| ApiError::not_found("harness"))
}

pub async fn list_harnesses(State(s): State<Shared>) -> ApiResult<Json<Vec<HarnessView>>> {
    let det = s.agents.detected(false).await;
    Ok(Json(harness_views(&s, &det).await?))
}

pub async fn rescan(State(s): State<Shared>) -> ApiResult<Json<Vec<HarnessView>>> {
    let det = s.agents.detected(true).await;
    s.emit(Event::AgentHarnesses {});
    Ok(Json(harness_views(&s, &det).await?))
}

pub async fn connect(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<HarnessView>> {
    let h = find_harness(&id)?;
    config::connect(&s, h.id).await?;
    let det = s.agents.detected(false).await;
    Ok(Json(harness_view(&s, h, &det).await?))
}

pub async fn disconnect(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<HarnessView>> {
    let h = find_harness(&id)?;
    config::disconnect(&s, h.id).await?;
    let det = s.agents.detected(false).await;
    Ok(Json(harness_view(&s, h, &det).await?))
}

#[derive(Serialize)]
pub struct SessionView {
    id: String,
    kind: &'static str,
    harness: String,
    model_id: Option<String>,
    model_name: Option<String>,
    cwd: String,
    title: String,
    status: &'static str,
    exit_code: Option<i32>,
    started_at: String,
    ended_at: Option<String>,
    /// `starting` | `working` | `idle` | `attention` | `exited`.
    activity: &'static str,
    arena_id: Option<String>,
    lane: Option<u32>,
    base_sha: Option<String>,
}

fn session_view(x: &Session) -> SessionView {
    SessionView {
        id: x.id.clone(),
        kind: x.kind,
        harness: x.harness.clone(),
        model_id: x.model_id.clone(),
        model_name: x.model_name.clone(),
        cwd: x.cwd.clone(),
        title: x.title.clone(),
        status: if x.running() { "running" } else { "exited" },
        exit_code: x.exit_code(),
        started_at: x.started_at.clone(),
        ended_at: x.ended_at(),
        activity: x.activity(),
        arena_id: x.arena.as_ref().map(|a| a.0.clone()),
        lane: x.arena.as_ref().map(|a| a.1),
        base_sha: x.base_sha.clone(),
    }
}

pub async fn list_sessions(State(s): State<Shared>) -> Json<Vec<SessionView>> {
    let mut out: Vec<SessionView> = s.agents.sessions.lock().unwrap().values().map(|x| session_view(x)).collect();
    out.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    Json(out)
}

#[derive(Deserialize)]
pub struct TermSize {
    cols: Option<u16>,
    rows: Option<u16>,
}

/// What a new terminal session runs.
struct Launch {
    kind: &'static str,
    harness: &'static Harness,
    model_id: Option<String>,
    model_name: Option<String>,
    cwd: std::path::PathBuf,
    title: String,
    /// Script for `<shell> -l -i -c`.
    script: String,
    /// Extra environment for the session.
    env: Vec<(String, String)>,
    cols: u16,
    rows: u16,
    prompt: Option<String>,
    arena: Option<(String, u32)>,
    base_sha: Option<String>,
}

/// Runs `l.script` in the user's login shell on a new PTY and registers the session.
fn spawn_session(s: &Shared, det: &Detected, l: Launch) -> ApiResult<Arc<Session>> {
    let id = new_id();
    let mut env = vec![
        ("TERM".to_string(), "xterm-256color".to_string()),
        ("COLORTERM".into(), "truecolor".into()),
        ("TERM_PROGRAM".into(), "LocalLLM".into()),
        ("LOCALLLM_SESSION_ID".into(), id.clone()),
        ("PATH".into(), det.path_env.clone()),
    ];
    if std::env::var_os("LOCALLLM_AGENT_HOME").is_some_and(|v| !v.is_empty()) {
        env.push(("HOME".into(), agent_home().to_string_lossy().into_owned()));
    }
    env.extend(l.env);
    let spec = Spec {
        id: id.clone(),
        kind: l.kind,
        harness: l.harness.id.to_string(),
        model_id: l.model_id,
        model_name: l.model_name,
        cwd: l.cwd,
        title: l.title,
        program: harness::shell(),
        args: vec!["-l".into(), "-i".into(), "-c".into(), l.script],
        env,
        cols: l.cols,
        rows: l.rows,
        prompt: l.prompt,
        arena: l.arena,
        base_sha: l.base_sha,
    };
    let install = l.kind == "install";
    let s2 = s.clone();
    let rt = tokio::runtime::Handle::current();
    let exit_id = id.clone();
    let on_exit = move |code: Option<i32>| {
        s2.emit(Event::AgentSession { id: exit_id, status: "exited".into(), exit_code: code });
        if install {
            rt.spawn(async move {
                s2.agents.detected(true).await;
                s2.emit(Event::AgentHarnesses {});
            });
        }
    };
    let session = Session::spawn(spec, on_exit).map_err(|e| ApiError::internal(format!("could not start terminal: {e}")))?;
    s.agents.sessions.lock().unwrap().insert(id.clone(), session.clone());
    s.emit(Event::AgentSession { id, status: "running".into(), exit_code: None });
    Ok(session)
}

pub async fn install(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(size): Json<TermSize>,
) -> ApiResult<Json<SessionView>> {
    let h = find_harness(&id)?;
    let det = s.agents.detected(false).await;
    let session = spawn_session(
        &s,
        &det,
        Launch {
            kind: "install",
            harness: h,
            model_id: None,
            model_name: None,
            cwd: agent_home(),
            title: format!("Install {}", h.name),
            script: h.install_command.to_string(),
            env: Vec::new(),
            cols: size.cols.unwrap_or(120),
            rows: size.rows.unwrap_or(32),
            prompt: None,
            arena: None,
            base_sha: None,
        },
    )?;
    Ok(Json(session_view(&session)))
}

#[derive(Deserialize)]
pub struct CreateSession {
    harness: String,
    model_id: String,
    cwd: String,
    cols: Option<u16>,
    rows: Option<u16>,
    /// Typed into the harness once it has started.
    prompt: Option<String>,
    /// Session this launch replaces ("Relaunch with…"), stopped once the new one runs.
    replace: Option<String>,
}

/// `path` as an absolute, canonical directory (relative paths would resolve against the
/// daemon's own working directory).
fn folder(path: &str) -> ApiResult<PathBuf> {
    Some(Path::new(path))
        .filter(|p| p.is_absolute())
        .and_then(|p| std::fs::canonicalize(p).ok())
        .filter(|p| p.is_dir())
        .ok_or_else(|| ApiError::bad_request("invalid_folder", format!("{path} is not a folder")))
}

pub async fn create_session(State(s): State<Shared>, Json(req): Json<CreateSession>) -> ApiResult<Json<SessionView>> {
    let h = find_harness(&req.harness)?;
    let det = s.agents.detected(false).await;
    let cwd = folder(&req.cwd)?;
    // A launch inside an Arena worktree (a lane relaunch) rejoins its lane.
    let (arena, base_sha, remember) = if let Some((id, lane, base)) = arena::lane_for_path(&s, &cwd).await? {
        (Some((id, lane)), Some(base), false)
    } else if let Some(old) = req.replace.as_deref().and_then(|id| s.agents.session(id)) {
        (None, old.base_sha.clone(), true)
    } else {
        (None, git::head(&det, &cwd).await, true)
    };
    let session = start_agent(
        &s,
        &det,
        AgentStart {
            harness: h,
            model_id: req.model_id,
            cwd,
            prompt: req.prompt.filter(|p| !p.trim().is_empty()),
            arena,
            base_sha,
            remember,
            cols: req.cols.unwrap_or(120),
            rows: req.rows.unwrap_or(32),
        },
    )
    .await?;
    if let Some(old) = req.replace.as_deref() {
        remove_session(&s, old);
    }
    Ok(Json(session_view(&session)))
}

/// An agent session to start.
struct AgentStart {
    harness: &'static Harness,
    model_id: String,
    cwd: PathBuf,
    prompt: Option<String>,
    arena: Option<(String, u32)>,
    base_sha: Option<String>,
    /// Record `cwd` in the recent folders.
    remember: bool,
    cols: u16,
    rows: u16,
}

/// Connects the harness to the local server and starts it on `a.model_id` in `a.cwd`.
async fn start_agent(s: &Shared, det: &Detected, a: AgentStart) -> ApiResult<Arc<Session>> {
    let h = a.harness;
    let Some(bin) = det.bins.get(h.id).cloned() else {
        return Err(ApiError::bad_request("harness_not_installed", format!("{} is not installed", h.name)));
    };
    if a.prompt.is_some() && !h.pins_model {
        return Err(ApiError::bad_request(
            "prompt_unsupported",
            format!("{} can't be started on a specific model, so it can't take a starting prompt", h.name),
        ));
    }
    let model = get_model(s, &a.model_id).await?;
    if model.is_embedding {
        return Err(ApiError::bad_request("not_chat_model", format!("{} is an embedding model", model.display_name)));
    }
    let model = models::raise_ctx_to_fit(s, &model.id).await?;
    settings::ensure_openai_server(s).await?;
    // Writes the block even when already connected, so the port and models are fresh. A failed
    // edit is shown on the harness row; the session starts anyway.
    if let Err(e) = config::connect(s, h.id).await {
        if e.code != "config_edit_failed" {
            return Err(e);
        }
    }
    let all = all_models(s).await?;
    let slug = slugs(&all)
        .into_iter()
        .find(|(_, m)| m.id == model.id)
        .map(|(slug, _)| slug)
        .ok_or_else(|| ApiError::not_found("model"))?;
    let (argv, env) = h.launch(&bin, &slug);
    let mut script = String::from("exec");
    for arg in &argv {
        script.push(' ');
        script += &sh_quote(arg);
    }
    let folder = a.cwd.to_string_lossy().into_owned();
    let title = match &a.arena {
        Some((_, lane)) => format!("{} · lane {lane}", h.name),
        None => {
            let base = a.cwd.file_name().map_or_else(|| folder.clone(), |n| n.to_string_lossy().into_owned());
            format!("{} · {base}", h.name)
        }
    };
    let session = spawn_session(
        s,
        det,
        Launch {
            kind: "agent",
            harness: h,
            model_id: Some(model.id.clone()),
            model_name: Some(model.display_name.clone()),
            cwd: a.cwd,
            title,
            script,
            env,
            cols: a.cols,
            rows: a.rows,
            prompt: a.prompt,
            arena: a.arena,
            base_sha: a.base_sha,
        },
    )?;
    if a.remember {
        sqlx::query(
            "INSERT INTO agent_folders (path, harness, model_id, last_used_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(path) DO UPDATE SET harness = excluded.harness, model_id = excluded.model_id,
             last_used_at = excluded.last_used_at",
        )
        .bind(&folder)
        .bind(h.id)
        .bind(&model.id)
        .bind(now())
        .execute(&s.db)
        .await?;
    }
    Ok(session)
}

/// Unregisters and stops a session; `None` if there is no such session.
fn remove_session(s: &Shared, id: &str) -> Option<Arc<Session>> {
    let session = s.agents.sessions.lock().unwrap().remove(id)?;
    session.kill();
    s.emit(Event::AgentSession { id: id.to_string(), status: "exited".into(), exit_code: session.exit_code() });
    Some(session)
}

pub async fn delete_session(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    remove_session(&s, &id).ok_or_else(|| ApiError::not_found("session"))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

fn find_session(s: &Shared, id: &str) -> ApiResult<Arc<Session>> {
    s.agents.session(id).ok_or_else(|| ApiError::not_found("session"))
}

#[derive(Deserialize)]
pub struct InputBody {
    text: String,
}

/// `POST /api/agents/sessions/{id}/input`: types `text` into the session and presses Enter.
pub async fn send_input(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(body): Json<InputBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let session = find_session(&s, &id)?;
    if !session.running() {
        return Err(ApiError::conflict("session_exited", format!("{} has exited", session.title)));
    }
    if body.text.trim().is_empty() {
        return Err(ApiError::bad_request("empty_input", "Nothing to send"));
    }
    session.send_text(&body.text);
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// `POST /api/agents/sessions/{id}/seen`: the user looked at the session.
pub async fn mark_seen(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    find_session(&s, &id)?.seen();
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn session_changes(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<git::Changes>> {
    let session = find_session(&s, &id)?;
    let det = s.agents.detected(false).await;
    Ok(Json(git::changes(&det, Path::new(&session.cwd), session.base_sha.as_deref()).await?))
}

#[derive(Deserialize)]
pub struct DiffQuery {
    path: String,
}

pub async fn session_diff(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Query(q): Query<DiffQuery>,
) -> ApiResult<Json<git::FileDiff>> {
    let session = find_session(&s, &id)?;
    let det = s.agents.detected(false).await;
    Ok(Json(git::diff(&det, Path::new(&session.cwd), session.base_sha.as_deref(), &q.path).await?))
}

#[derive(Deserialize)]
pub struct FitRequest {
    model_ids: Vec<String>,
}

#[derive(Serialize)]
pub struct FitView {
    /// `ok` | `evicts` (running agents' models get unloaded) | `thrash` (the chosen models can't
    /// stay loaded together).
    verdict: &'static str,
    message: String,
    need_bytes: u64,
    usable_bytes: u64,
    /// Titles of running sessions whose model would be pushed out.
    affected: Vec<String>,
}

/// GPU memory a model takes in an agent session: GGUF chat models are raised to the largest
/// context that fits (see `models::raise_ctx_to_fit`).
async fn agent_need(s: &Shared, row: &models::ModelRow) -> u64 {
    match row.memory_model(s).await {
        Some(m) if row.format == "gguf" && !row.is_embedding => {
            m.required(row.load_ctx.max(m.max_ctx(s.gpu_budget(), row.ctx_max)))
        }
        Some(m) => m.required(row.load_ctx),
        None => row.size_bytes.max(0) as u64,
    }
}

/// `POST /api/agents/fit`: whether agents on `model_ids` can stay loaded next to the running ones.
pub async fn fit(State(s): State<Shared>, Json(req): Json<FitRequest>) -> ApiResult<Json<FitView>> {
    let mut ids = req.model_ids;
    ids.sort();
    ids.dedup();
    let mut chosen = Vec::new();
    for id in &ids {
        let row = get_model(&s, id).await?;
        chosen.push((row.display_name.clone(), agent_need(&s, &row).await));
    }
    let mut by_model: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for x in s.agents.sessions.lock().unwrap().values() {
        if let Some(m) = x.model_id.as_ref().filter(|m| x.kind == "agent" && x.running() && !ids.contains(m)) {
            by_model.entry(m.clone()).or_default().push(x.title.clone());
        }
    }
    let mut others = Vec::new();
    for (id, titles) in by_model {
        if let Ok(row) = get_model(&s, &id).await {
            others.push((row.display_name.clone(), agent_need(&s, &row).await, titles));
        }
    }
    let usable = crate::context::usable_budget(s.gpu_budget()).max(0.0) as u64;
    let (verdict, message, affected) = fit_verdict(&chosen, &others, usable, crate::runtime::MAX_INSTANCES);
    Ok(Json(FitView { verdict, message, need_bytes: chosen.iter().map(|c| c.1).sum(), usable_bytes: usable, affected }))
}

/// `chosen`: (name, bytes) of the requested models; `others`: (name, bytes, session titles) of
/// the other models running agents use.
fn fit_verdict(
    chosen: &[(String, u64)],
    others: &[(String, u64, Vec<String>)],
    usable: u64,
    max_instances: usize,
) -> (&'static str, String, Vec<String>) {
    let gb = |b: u64| format!("{:.1}", b as f64 / 1e9);
    let need: u64 = chosen.iter().map(|c| c.1).sum();
    if chosen.len() > max_instances || need > usable {
        let message = match chosen {
            [(name, _)] => format!(
                "{name} needs {} GB but only {} GB is usable; it can run out of GPU memory.",
                gb(need),
                gb(usable)
            ),
            _ => format!(
                "These {} models can't stay loaded together ({} GB needed, {} GB usable). Lanes will take turns reloading and can run out of GPU memory.",
                chosen.len(),
                gb(need),
                gb(usable)
            ),
        };
        return ("thrash", message, Vec::new());
    }
    let more: u64 = others.iter().map(|o| o.1).sum();
    if !others.is_empty() && (chosen.len() + others.len() > max_instances || need + more > usable) {
        let names: Vec<&str> = others.iter().map(|o| o.0.as_str()).collect();
        let titles: Vec<String> = others.iter().flat_map(|o| o.2.iter().cloned()).collect();
        let message = format!(
            "Won't fit next to {} (used by {}): one will be unloaded or run out of GPU memory.",
            names.join(", "),
            titles.join(", ")
        );
        return ("evicts", message, titles);
    }
    ("ok", "Fits alongside running agents.".into(), Vec::new())
}

#[derive(Serialize, sqlx::FromRow)]
pub struct FolderView {
    path: String,
    harness: String,
    model_id: Option<String>,
    last_used_at: String,
    #[sqlx(skip)]
    exists: bool,
}

pub async fn list_folders(State(s): State<Shared>) -> ApiResult<Json<Vec<FolderView>>> {
    let mut rows: Vec<FolderView> = sqlx::query_as(
        "SELECT path, harness, model_id, last_used_at FROM agent_folders ORDER BY last_used_at DESC LIMIT 12",
    )
    .fetch_all(&s.db)
    .await?;
    for r in &mut rows {
        r.exists = Path::new(&r.path).is_dir();
    }
    Ok(Json(rows))
}

#[derive(Deserialize)]
pub struct FolderQuery {
    path: String,
}

pub async fn delete_folder(State(s): State<Shared>, Query(q): Query<FolderQuery>) -> ApiResult<Json<serde_json::Value>> {
    sqlx::query("DELETE FROM agent_folders WHERE path = ?").bind(&q.path).execute(&s.db).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1_000_000_000;

    #[test]
    fn fit_verdicts() {
        let two = [("A".to_string(), 60 * GB), ("B".to_string(), 60 * GB)];
        assert_eq!(fit_verdict(&two, &[], 100 * GB, 2).0, "thrash");

        let one = [("A".to_string(), 60 * GB)];
        let others = [("B".to_string(), 60 * GB, vec!["omp · demo".to_string()])];
        let (verdict, _, affected) = fit_verdict(&one, &others, 100 * GB, 2);
        assert_eq!(verdict, "evicts");
        assert_eq!(affected, ["omp · demo"]);

        assert_eq!(fit_verdict(&[("A".to_string(), 30 * GB)], &[], 100 * GB, 2).0, "ok");
    }
}
