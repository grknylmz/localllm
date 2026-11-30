//! "Optimize system": a local model picked by the user reviews a snapshot of the Mac (memory,
//! swap, CPU, disk, loaded models, heavy apps, busy processes, reclaimable files) and plans
//! actions from a fixed catalog. The model never runs commands itself: each action is one the
//! daemon implements and re-checks (unload a model, quit an app, stop a process, delete a scanned
//! cleanup item). Safe actions can run at once; quitting apps, stopping processes and deleting
//! model weights or the Trash wait for the user. The model is loaded for the analysis and
//! unloaded right after, unless it was already loaded.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::LazyLock;
use std::time::Duration;

use axum::extract::State;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::Json;
use futures::{Stream, StreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cleanup::ItemKind;
use crate::error::{ApiError, ApiResult};
use crate::models::{get_model, ModelRow};
use crate::state::Shared;

const ANALYZE_TIMEOUT: Duration = Duration::from_secs(180);
const QUIT_TIMEOUT: Duration = Duration::from_secs(15);
/// Lets the process sampler measure CPU over a short window before the snapshot.
const CPU_WINDOW: Duration = Duration::from_millis(1500);
/// Wait for a fresh memory sample after acting.
const SETTLE: Duration = Duration::from_millis(2500);
/// Processes below this share of one core are not worth stopping.
const BUSY_CPU_PCT: f32 = 50.0;
const BUSY_MAX: usize = 6;
/// Reclaimable items shown to the model, largest first.
const FILES_MAX: usize = 25;
const ACTIONS_MAX: usize = 12;
const GB: f64 = 1024.0 * 1024.0 * 1024.0;

/// Cleanup kinds the optimizer may delete without asking: regenerable caches and LocalLLM leftovers.
const SAFE_KINDS: [ItemKind; 9] = [
    ItemKind::PartFile,
    ItemKind::OrphanAttachments,
    ItemKind::OrphanKnowledge,
    ItemKind::OldLogs,
    ItemKind::DaemonLog,
    ItemKind::HfOrphanBlobs,
    ItemKind::HfXetCache,
    ItemKind::UserCache,
    ItemKind::XcodeDerivedData,
];
/// Kinds it may only propose: other apps' model weights, orphaned model folders and the Trash.
const CONFIRM_KINDS: [ItemKind; 5] =
    [ItemKind::OrphanModelDir, ItemKind::HfRepo, ItemKind::OllamaModel, ItemKind::LmstudioModel, ItemKind::Trash];

const SYSTEM_PROMPT: &str = r#"You tune a Mac that runs local LLMs. You get a JSON snapshot of the machine and choose cleanup actions from a fixed catalog. You cannot run anything else.

Catalog (use ids and names exactly as they appear in the snapshot):
- {"type": "unload_model", "target": "<models[].id>"}: free the memory of a loaded LocalLLM model. Only for models with in_use false.
- {"type": "quit_app", "target": "<apps[].name>"}: ask an app to quit (it may prompt to save).
- {"type": "stop_process", "target": "<busy_processes[].pid>"}: terminate a process that is burning CPU.
- {"type": "clean", "target": "<files[].id>"}: permanently delete a reclaimable item.

Guidelines:
- Memory is tight when pressure is "warn" or "critical", swap_used_gb > 1, or available_gb < 15% of total_gb.
- Unload models idle for 10+ minutes, or any idle model when memory is tight.
- Suggest quit_app only when memory is tight, for the biggest apps. Never suggest quitting system apps (Finder, Dock, WindowServer, loginwindow).
- Suggest stop_process only for runaway processes (high CPU for no visible reason); not for apps the user is clearly working in.
- Always clean every file with needs_confirm false and size_gb of at least 0.05: they are caches and leftovers that are safe to delete, even when the Mac is healthy. Suggest needs_confirm true items only when disk_free_gb is under 15% of disk_total_gb or they are clearly abandoned.
- Prefer high-impact actions. Return no actions only when nothing is worth doing, and say so.

Reply with only this JSON object, no prose and no code fences:
{"summary": "<one or two sentences on the machine's state and what the actions free>", "actions": [{"type": "...", "target": "...", "reason": "<short reason>"}]}"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    UnloadModel,
    QuitApp,
    StopProcess,
    Clean,
}

impl ActionKind {
    fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().replace(['-', ' '], "_").as_str() {
            "unload_model" | "unload" => Some(Self::UnloadModel),
            "quit_app" | "quit" => Some(Self::QuitApp),
            "stop_process" | "kill_process" | "stop" => Some(Self::StopProcess),
            "clean" | "delete" | "clean_file" => Some(Self::Clean),
            _ => None,
        }
    }
}

/// An action of the plan, checked against the snapshot.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PlannedAction {
    id: String,
    kind: ActionKind,
    target: String,
    label: String,
    reason: String,
    /// Disk bytes a clean frees, or memory a model / app / process holds.
    bytes: Option<u64>,
    /// Waits for the user even when safe actions are applied automatically.
    needs_confirm: bool,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum OptimizeEvent {
    /// Progress of one stage (`snapshot`, `model`, `analyze`, `unload`, `apply`): `running`, `done`, `skipped` or `failed`.
    Step { key: &'static str, label: String, state: &'static str },
    Plan { summary: String, actions: Vec<PlannedAction> },
    Applied { id: String, ok: bool, detail: String, freed_bytes: u64 },
    /// Memory in use before and after (bytes), and disk bytes freed by applied cleans.
    Done { memory_before: Option<u64>, memory_after: Option<u64>, freed_bytes: u64 },
    Error { message: String },
}

fn step(key: &'static str, label: impl Into<String>, state: &'static str) -> OptimizeEvent {
    OptimizeEvent::Step { key, label: label.into(), state }
}

fn gb(bytes: u64) -> f64 {
    (bytes as f64 / GB * 100.0).round() / 100.0
}

/// What the plan may target, with the facts its labels need.
#[derive(Default)]
struct Facts {
    /// The JSON snapshot handed to the model.
    snapshot: Value,
    /// Loaded model id → (name, in use, resident bytes).
    models: HashMap<String, (String, bool, u64)>,
    /// Lowercase app name → (name, resident bytes).
    apps: HashMap<String, (String, u64)>,
    /// Pid → (name, resident bytes).
    busy: HashMap<String, (String, u64)>,
    /// Cleanup item id → (kind, label, bytes).
    files: HashMap<String, (ItemKind, String, Option<u64>)>,
}

/// Snapshot of the Mac, leaving out the optimizer's own model (`exclude`).
async fn collect(s: &Shared, before: Option<&crate::metrics::Sample>, exclude: &str) -> Facts {
    s.metrics.want_processes();
    tokio::time::sleep(CPU_WINDOW).await;
    let (models, runtime, apps, busy, scan) = tokio::join!(
        crate::models::all_models(s),
        s.runtime.list(),
        crate::processes::heavy_apps(s),
        crate::processes::busy_processes(s, BUSY_CPU_PCT, BUSY_MAX),
        crate::cleanup::run_scan(s),
    );
    let names: HashMap<String, String> = models.unwrap_or_default().into_iter().map(|m| (m.id, m.display_name)).collect();
    let rss = |id: &str| before.and_then(|b| b.models.iter().find(|m| m.model_id == id)).map_or(0, |m| m.rss_bytes);
    let mut facts = Facts::default();

    let loaded: Vec<Value> = runtime
        .iter()
        .filter(|r| r.model_id != exclude)
        .map(|r| {
            let name = names.get(&r.model_id).cloned().unwrap_or_else(|| r.model_id.clone());
            let in_use = r.leases > 0 || r.state != "ready";
            facts.models.insert(r.model_id.clone(), (name.clone(), in_use, rss(&r.model_id)));
            json!({ "id": r.model_id, "name": name, "state": r.state, "in_use": in_use,
                    "idle_minutes": r.idle_seconds / 60, "memory_gb": gb(rss(&r.model_id)) })
        })
        .collect();
    let apps_json: Vec<Value> = apps
        .iter()
        .map(|a| {
            facts.apps.insert(a.name.to_lowercase(), (a.name.clone(), a.mem_bytes));
            json!({ "name": a.name, "memory_gb": gb(a.mem_bytes), "processes": a.process_count })
        })
        .collect();
    let busy_json: Vec<Value> = busy
        .iter()
        .map(|p| {
            facts.busy.insert(p.pid.to_string(), (p.app.clone().unwrap_or_else(|| p.name.clone()), p.mem_bytes));
            json!({ "pid": p.pid, "name": p.name, "app": p.app, "cpu_pct": p.cpu_pct.round(), "memory_gb": gb(p.mem_bytes) })
        })
        .collect();
    let mut files: Vec<crate::cleanup::CleanupItem> = match scan {
        Ok(scan) => scan.groups.into_iter().flat_map(|g| g.items).filter(|i| SAFE_KINDS.contains(&i.kind) || CONFIRM_KINDS.contains(&i.kind)).collect(),
        Err(e) => {
            tracing::warn!("optimize: cleanup scan failed: {}", e.message);
            Vec::new()
        }
    };
    files.sort_by(|a, b| b.bytes.unwrap_or(0).cmp(&a.bytes.unwrap_or(0)));
    files.truncate(FILES_MAX);
    let files_json: Vec<Value> = files
        .into_iter()
        .map(|i| {
            let json = json!({ "id": i.id, "kind": i.kind.as_str(), "label": i.label, "detail": i.detail,
                               "size_gb": i.bytes.map(gb), "needs_confirm": CONFIRM_KINDS.contains(&i.kind) });
            facts.files.insert(i.id, (i.kind, i.label, i.bytes));
            json
        })
        .collect();

    let memory = before.map(|b| {
        json!({ "total_gb": gb(b.mem_total_bytes), "used_gb": gb(b.mem_used_bytes), "available_gb": gb(b.mem_available_bytes),
                "swap_used_gb": gb(b.swap_used_bytes),
                "pressure": match b.pressure { 2 => "warn", 4 => "critical", 1 => "normal", _ => "unknown" } })
    });
    facts.snapshot = json!({
        "memory": memory,
        "cpu_pct": before.map(|b| b.cpu_pct.round()),
        "disk_free_gb": before.map(|b| gb(b.disk_free_bytes)),
        "disk_total_gb": before.map(|b| gb(b.disk_total_bytes)),
        "thermal": before.map(|b| b.thermal),
        "models": loaded,
        "apps": apps_json,
        "busy_processes": busy_json,
        "files": files_json,
    });
    facts
}

static THINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<think>.*?</think>").unwrap());

/// The model's plan as JSON: one request, plus one retry when the reply is not a JSON object.
async fn ask(s: &Shared, port: u16, model: &ModelRow, snapshot: &Value) -> Result<Value, String> {
    let mut messages = vec![
        json!({ "role": "system", "content": SYSTEM_PROMPT }),
        json!({ "role": "user", "content": format!("Snapshot:\n{snapshot}") }),
    ];
    for _ in 0..2 {
        let mut body = json!({ "messages": messages, "stream": false, "temperature": 0.2, "max_tokens": 1500 });
        if model.format != "mlx" {
            // Qwen3-style templates: answer directly instead of reasoning first.
            body["chat_template_kwargs"] = json!({ "enable_thinking": false });
        }
        s.runtime.name_model(port, &mut body).await;
        let resp = s
            .http
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .timeout(ANALYZE_TIMEOUT)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("request to the model failed: {e}"))?;
        let status = resp.status();
        let v: Value = resp.json().await.map_err(|e| format!("bad reply from the model server: {e}"))?;
        if !status.is_success() {
            let msg = v.pointer("/error/message").and_then(Value::as_str).unwrap_or("unknown error");
            return Err(format!("the model server returned {status}: {msg}"));
        }
        let content = v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or_default();
        let text = THINK.replace_all(content, "");
        if let Ok(plan) = crate::chat::tool_policy::parse_arguments(&text, true) {
            if plan.get("actions").is_some() || plan.get("summary").is_some() {
                return Ok(plan);
            }
        }
        messages.push(json!({ "role": "assistant", "content": content }));
        messages.push(json!({ "role": "user", "content": "Reply with only the JSON object {\"summary\": ..., \"actions\": [...]} and nothing else." }));
    }
    Err("The model did not return a usable plan. Try a larger model.".into())
}

/// Keeps the model's proposals that target something in the snapshot, labelled, deduplicated.
fn validate(plan: &Value, facts: &Facts) -> (String, Vec<PlannedAction>) {
    let summary = plan.get("summary").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("Analysis finished.").to_string();
    let mut out: Vec<PlannedAction> = Vec::new();
    for a in plan.get("actions").and_then(Value::as_array).into_iter().flatten() {
        let Some(kind) = a.get("type").or_else(|| a.get("kind")).and_then(Value::as_str).and_then(ActionKind::parse) else { continue };
        let target = match a.get("target") {
            Some(Value::String(t)) => t.trim().to_string(),
            Some(Value::Number(n)) => n.to_string(),
            _ => continue,
        };
        let reason: String = a.get("reason").and_then(Value::as_str).unwrap_or_default().trim().chars().take(240).collect();
        let resolved = match kind {
            ActionKind::UnloadModel => facts
                .models
                .get(&target)
                .filter(|(_, in_use, _)| !in_use)
                .map(|(name, _, bytes)| (target.clone(), format!("Unload {name}"), Some(*bytes).filter(|b| *b > 0), false)),
            ActionKind::QuitApp => facts.apps.get(&target.to_lowercase()).map(|(name, bytes)| (name.clone(), format!("Quit {name}"), Some(*bytes), true)),
            ActionKind::StopProcess => facts
                .busy
                .get(&target)
                .map(|(name, bytes)| (target.clone(), format!("Stop {name} (pid {target})"), Some(*bytes), true)),
            ActionKind::Clean => facts.files.get(&target).map(|(kind, label, bytes)| {
                let label = match kind {
                    ItemKind::Trash => "Empty the Trash".to_string(),
                    // Cache items are named after their folder ("Google"): say what goes.
                    ItemKind::UserCache if !label.to_lowercase().contains("cache") => format!("Delete {label} cache"),
                    _ => format!("Delete {label}"),
                };
                (target.clone(), label, *bytes, CONFIRM_KINDS.contains(kind))
            }),
        };
        let Some((target, label, bytes, needs_confirm)) = resolved else { continue };
        if out.iter().any(|p| p.kind == kind && p.target == target) || out.len() >= ACTIONS_MAX {
            continue;
        }
        out.push(PlannedAction { id: format!("a{}", out.len() + 1), kind, target, label, reason, bytes, needs_confirm });
    }
    (summary, out)
}

/// Runs one action after re-checking it against the current state: `(detail, disk bytes freed)`.
async fn apply(s: &Shared, kind: ActionKind, target: &str) -> Result<(String, u64), String> {
    match kind {
        ActionKind::UnloadModel => {
            let inst = s.runtime.list().await.into_iter().find(|r| r.model_id == target).ok_or("The model is no longer loaded.")?;
            if inst.leases > 0 {
                return Err("The model is answering a request right now.".into());
            }
            s.runtime.unload(s, target).await;
            Ok(("Unloaded".into(), 0))
        }
        ActionKind::QuitApp => {
            // Only apps of the user's that LocalLLM found, never a name taken from the model as is.
            let app = crate::processes::heavy_apps(s)
                .await
                .into_iter()
                .map(|a| a.name)
                .chain(crate::processes::busy_processes(s, 0.0, usize::MAX).await.into_iter().filter_map(|p| p.app))
                .find(|n| n.eq_ignore_ascii_case(target))
                .ok_or("The app is not running anymore.")?;
            let script = format!("quit app \"{}\"", app.replace('\\', "\\\\").replace('"', "\\\""));
            let out = tokio::time::timeout(QUIT_TIMEOUT, tokio::process::Command::new("/usr/bin/osascript").args(["-e", &script]).output())
                .await
                .map_err(|_| format!("{app} did not quit within {}s (it may be asking to save)", QUIT_TIMEOUT.as_secs()))?
                .map_err(|e| format!("could not run osascript: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok((format!("Asked {app} to quit"), 0))
        }
        ActionKind::StopProcess => {
            let pid: u32 = target.parse().map_err(|_| "invalid pid".to_string())?;
            let r = crate::processes::stop_process(s, pid, false).await.map_err(|e| e.message)?;
            Ok((
                match r.result {
                    "exited" => "Stopped".into(),
                    "unloaded" => "Unloaded".into(),
                    _ => "Asked to stop; still running".into(),
                },
                0,
            ))
        }
        ActionKind::Clean => {
            let kind = s.cleanup.kind_of(target).ok_or("The item changed since the scan; run the optimizer again.")?;
            if !SAFE_KINDS.contains(&kind) && !CONFIRM_KINDS.contains(&kind) {
                return Err("The optimizer does not delete this kind of item.".into());
            }
            let res = crate::cleanup::delete_ids(s, vec![target.to_string()]).await;
            match res.results.into_iter().next() {
                Some(r) if r.ok => Ok(("Deleted".into(), r.freed_bytes)),
                Some(r) => Err(r.error.unwrap_or_else(|| "delete failed".into())),
                None => Err("delete failed".into()),
            }
        }
    }
}

/// Unloads the optimizer's model when the run ends early (client gone) after loading it.
struct UnloadGuard {
    s: Shared,
    model_id: String,
    armed: bool,
}

impl Drop for UnloadGuard {
    fn drop(&mut self) {
        if self.armed {
            let (s, id) = (self.s.clone(), self.model_id.clone());
            tokio::spawn(async move { s.runtime.unload(&s, &id).await });
        }
    }
}

fn run(s: Shared, model: ModelRow, auto_apply: bool) -> impl Stream<Item = OptimizeEvent> + Send {
    async_stream::stream! {
        let before = s.metrics.latest();
        let was_loaded = s.runtime.is_loaded(&model.id).await;
        let mut guard = UnloadGuard { s: s.clone(), model_id: model.id.clone(), armed: !was_loaded };
        yield step("snapshot", "Reading memory, apps, processes and disk", "running");
        yield step("model", if was_loaded { format!("Using {} (already loaded)", model.display_name) } else { format!("Loading {}", model.display_name) }, "running");
        let spec = model.load_spec();
        let (facts, acquired) = tokio::join!(collect(&s, before.as_ref(), &model.id), s.runtime.acquire(&s, &spec));
        yield step("snapshot", format!(
            "Snapshot: {} loaded models, {} heavy apps, {} busy processes, {} reclaimable items",
            facts.models.len(), facts.apps.len(), facts.busy.len(), facts.files.len()
        ), "done");
        let (port, lease) = match acquired {
            Ok(v) => v,
            Err(e) => {
                yield step("model", format!("Could not load {}", model.display_name), "failed");
                yield OptimizeEvent::Error { message: e.message };
                return;
            }
        };
        yield step("model", format!("{} ready", model.display_name), "done");

        yield step("analyze", "Analyzing", "running");
        let answer = ask(&s, port, &model, &facts.snapshot).await;
        drop(lease);
        if guard.armed {
            yield step("unload", format!("Unloading {}", model.display_name), "running");
            s.runtime.unload(&s, &model.id).await;
            guard.armed = false;
            yield step("unload", format!("Unloaded {}", model.display_name), "done");
        }
        let plan = match answer {
            Ok(plan) => plan,
            Err(message) => {
                yield step("analyze", "Analysis failed", "failed");
                yield OptimizeEvent::Error { message };
                return;
            }
        };
        let (summary, actions) = validate(&plan, &facts);
        yield step("analyze", format!("{} suggested action{}", actions.len(), if actions.len() == 1 { "" } else { "s" }), "done");
        yield OptimizeEvent::Plan { summary, actions: actions.clone() };

        let mut freed = 0u64;
        let safe: Vec<&PlannedAction> = actions.iter().filter(|a| !a.needs_confirm).collect();
        if auto_apply && !safe.is_empty() {
            yield step("apply", "Applying safe actions", "running");
            for a in safe {
                match apply(&s, a.kind, &a.target).await {
                    Ok((detail, bytes)) => {
                        freed += bytes;
                        yield OptimizeEvent::Applied { id: a.id.clone(), ok: true, detail, freed_bytes: bytes };
                    }
                    Err(detail) => yield OptimizeEvent::Applied { id: a.id.clone(), ok: false, detail, freed_bytes: 0 },
                }
            }
            yield step("apply", "Applied safe actions", "done");
        }
        tokio::time::sleep(SETTLE).await;
        yield OptimizeEvent::Done {
            memory_before: before.map(|b| b.mem_used_bytes),
            memory_after: s.metrics.latest().map(|b| b.mem_used_bytes),
            freed_bytes: freed,
        };
    }
}

#[derive(Deserialize)]
pub struct OptimizeReq {
    model_id: String,
    /// Run the plan's safe actions straight away.
    #[serde(default)]
    auto_apply: bool,
}

/// `POST /api/system/optimize`: SSE stream of steps, the plan, applied actions and a summary.
pub async fn optimize(State(s): State<Shared>, Json(req): Json<OptimizeReq>) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    let model = get_model(&s, &req.model_id).await?;
    if model.is_embedding {
        return Err(ApiError::bad_request("embedding_model", "Embedding models cannot plan; pick a chat model."));
    }
    let events = run(s, model, req.auto_apply).map(|ev| Ok(SseEvent::default().data(serde_json::to_string(&ev).unwrap_or_default())));
    Ok(Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(10))))
}

#[derive(Deserialize)]
pub struct ApplyItem {
    kind: ActionKind,
    target: String,
}

#[derive(Deserialize)]
pub struct ApplyReq {
    actions: Vec<ApplyItem>,
}

#[derive(Serialize)]
pub struct ApplyResult {
    kind: ActionKind,
    target: String,
    ok: bool,
    detail: String,
    freed_bytes: u64,
}

/// `POST /api/system/optimize/apply`: runs actions the user confirmed, in order.
pub async fn apply_actions(State(s): State<Shared>, Json(req): Json<ApplyReq>) -> Json<Vec<ApplyResult>> {
    let mut out = Vec::with_capacity(req.actions.len());
    for a in req.actions {
        let (ok, detail, freed_bytes) = match apply(&s, a.kind, &a.target).await {
            Ok((detail, bytes)) => (true, detail, bytes),
            Err(detail) => (false, detail, 0),
        };
        out.push(ApplyResult { kind: a.kind, target: a.target, ok, detail, freed_bytes });
    }
    Json(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> Facts {
        let mut f = Facts::default();
        f.models.insert("m1".into(), ("Qwen3-4B".into(), false, 5 << 30));
        f.models.insert("m2".into(), ("Busy".into(), true, 1 << 30));
        f.apps.insert("google chrome".into(), ("Google Chrome".into(), 3 << 30));
        f.busy.insert("4242".into(), ("node".into(), 1 << 20));
        f.files.insert("c1".into(), (ItemKind::UserCache, "Chrome cache".into(), Some(900 << 20)));
        f.files.insert("t1".into(), (ItemKind::Trash, "Trash".into(), Some(2 << 30)));
        f
    }

    #[test]
    fn keeps_only_known_targets_and_marks_risky_ones() {
        let plan = json!({ "summary": "Tight memory.", "actions": [
            { "type": "unload_model", "target": "m1", "reason": "idle" },
            { "type": "unload_model", "target": "m2" },
            { "type": "unload_model", "target": "ghost" },
            { "type": "quit_app", "target": "google chrome" },
            { "type": "stop_process", "target": 4242 },
            { "type": "clean", "target": "c1" },
            { "type": "clean", "target": "c1" },
            { "type": "clean", "target": "t1" },
            { "type": "rm_rf", "target": "/" },
            { "type": "clean", "target": "/Users/me" }
        ]});
        let (summary, actions) = validate(&plan, &facts());
        assert_eq!(summary, "Tight memory.");
        let got: Vec<(ActionKind, &str, &str, bool)> =
            actions.iter().map(|a| (a.kind, a.target.as_str(), a.label.as_str(), a.needs_confirm)).collect();
        assert_eq!(
            got,
            vec![
                (ActionKind::UnloadModel, "m1", "Unload Qwen3-4B", false),
                (ActionKind::QuitApp, "Google Chrome", "Quit Google Chrome", true),
                (ActionKind::StopProcess, "4242", "Stop node (pid 4242)", true),
                (ActionKind::Clean, "c1", "Delete Chrome cache", false),
                (ActionKind::Clean, "t1", "Empty the Trash", true),
            ]
        );
        assert_eq!(actions[0].reason, "idle");
        assert_eq!(actions.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), ["a1", "a2", "a3", "a4", "a5"]);
    }

    #[test]
    fn empty_or_odd_plans_are_harmless() {
        let (summary, actions) = validate(&json!({}), &facts());
        assert_eq!(summary, "Analysis finished.");
        assert!(actions.is_empty());
        let (_, actions) = validate(&json!({ "actions": "none" }), &facts());
        assert!(actions.is_empty());
        assert_eq!(ActionKind::parse("Unload-Model"), Some(ActionKind::UnloadModel));
        assert_eq!(ActionKind::parse("format_disk"), None);
    }
}
