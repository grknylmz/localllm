//! Arena: one prompt fanned out to 2–4 harness × model lanes, each in its own git worktree off
//! the same commit. Keeping a lane squash-merges its work into the user's repository (staged,
//! uncommitted); the other lanes are deleted.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use super::harness::Detected;
use super::pty::Session;
use super::{find_harness, folder, git, start_agent, AgentStart};
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::models::get_model;
use crate::state::{new_id, now, Shared};

#[derive(Deserialize)]
pub struct LaneSpec {
    harness: String,
    model_id: String,
}

#[derive(Deserialize)]
pub struct CreateArena {
    cwd: String,
    prompt: String,
    lanes: Vec<LaneSpec>,
    cols: Option<u16>,
    rows: Option<u16>,
}

#[derive(sqlx::FromRow)]
struct ArenaRow {
    id: String,
    repo: String,
    subdir: String,
    base_sha: String,
    prompt: String,
    created_at: String,
}

#[derive(sqlx::FromRow)]
struct LaneRow {
    lane: i64,
    harness: String,
    model_id: Option<String>,
    worktree: String,
    branch: String,
}

#[derive(Serialize)]
pub struct ArenaView {
    id: String,
    repo: String,
    subdir: String,
    base_sha: String,
    prompt: String,
    created_at: String,
    lanes: Vec<LaneView>,
}

#[derive(Serialize)]
struct LaneView {
    lane: u32,
    harness: String,
    model_id: Option<String>,
    model_name: Option<String>,
    worktree: String,
    branch: String,
    /// Newest session that ran this lane, running or exited; `None` once it was closed.
    session_id: Option<String>,
    stats: Option<LaneStats>,
}

#[derive(Serialize)]
struct LaneStats {
    files: usize,
    added: u64,
    removed: u64,
}

const ARENA_COLUMNS: &str = "SELECT id, repo, subdir, base_sha, prompt, created_at FROM agent_arenas";

async fn find_arena(s: &Shared, id: &str) -> ApiResult<ArenaRow> {
    sqlx::query_as::<_, ArenaRow>(&format!("{ARENA_COLUMNS} WHERE id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("arena"))
}

async fn lanes(s: &Shared, id: &str) -> ApiResult<Vec<LaneRow>> {
    Ok(sqlx::query_as(
        "SELECT lane, harness, model_id, worktree, branch FROM agent_arena_lanes WHERE arena_id = ? ORDER BY lane",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?)
}

async fn model_name(s: &Shared, id: Option<&str>) -> Option<String> {
    get_model(s, id?).await.ok().map(|m| m.display_name)
}

async fn arena_view(s: &Shared, det: &Detected, a: ArenaRow) -> ApiResult<ArenaView> {
    let sessions: Vec<Arc<Session>> = s
        .agents
        .sessions
        .lock()
        .unwrap()
        .values()
        .filter(|x| x.arena.as_ref().is_some_and(|(aid, _)| *aid == a.id))
        .cloned()
        .collect();
    let mut out = Vec::new();
    for l in lanes(s, &a.id).await? {
        let lane = l.lane as u32;
        let session_id = sessions
            .iter()
            .filter(|x| x.arena.as_ref().is_some_and(|(_, n)| *n == lane))
            .max_by(|x, y| x.started_at.cmp(&y.started_at))
            .map(|x| x.id.clone());
        let stats = git::changes(det, Path::new(&l.worktree), Some(&a.base_sha))
            .await
            .ok()
            .filter(|c| c.git)
            .map(|c| LaneStats { files: c.files.len(), added: c.added, removed: c.removed });
        out.push(LaneView {
            lane,
            model_name: model_name(s, l.model_id.as_deref()).await,
            harness: l.harness,
            model_id: l.model_id,
            worktree: l.worktree,
            branch: l.branch,
            session_id,
            stats,
        });
    }
    Ok(ArenaView {
        base_sha: a.base_sha.chars().take(7).collect(),
        id: a.id,
        repo: a.repo,
        subdir: a.subdir,
        prompt: a.prompt,
        created_at: a.created_at,
        lanes: out,
    })
}

/// `GET /api/agents/arenas`, newest first.
pub async fn list(State(s): State<Shared>) -> ApiResult<Json<Vec<ArenaView>>> {
    let det = s.agents.detected(false).await;
    let rows: Vec<ArenaRow> =
        sqlx::query_as(&format!("{ARENA_COLUMNS} ORDER BY created_at DESC")).fetch_all(&s.db).await?;
    let mut out = Vec::new();
    for a in rows {
        out.push(arena_view(&s, &det, a).await?);
    }
    Ok(Json(out))
}

/// `POST /api/agents/arenas`: creates a worktree and starts an agent with the prompt per lane.
pub async fn create(State(s): State<Shared>, Json(req): Json<CreateArena>) -> ApiResult<Json<ArenaView>> {
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        return Err(ApiError::bad_request("empty_prompt", "Type the prompt every lane starts with"));
    }
    if !(2..=4).contains(&req.lanes.len()) {
        return Err(ApiError::bad_request("lane_count", "An arena needs 2 to 4 lanes"));
    }
    let det = s.agents.detected(false).await;
    let mut harnesses = Vec::new();
    for l in &req.lanes {
        let h = find_harness(&l.harness)?;
        // Installing wouldn't help a harness that can't pin a model; say that first.
        if !h.pins_model {
            return Err(ApiError::bad_request(
                "harness_not_pinnable",
                format!("{} can't be started on a specific model, so it can't run an Arena lane", h.name),
            ));
        }
        if !det.bins.contains_key(h.id) {
            return Err(ApiError::bad_request("harness_not_installed", format!("{} is not installed", h.name)));
        }
        harnesses.push(h);
    }
    let cwd = folder(&req.cwd)?;
    let root = git::toplevel(&det, &cwd).await.ok_or_else(|| {
        ApiError::bad_request("not_git_repo", format!("{} is not inside a git repository", cwd.display()))
    })?;
    let base = git::head(&det, &root)
        .await
        .ok_or_else(|| ApiError::bad_request("no_commits", format!("{} has no commits yet", root.display())))?;
    let subdir = cwd.strip_prefix(&root).map(Path::to_path_buf).unwrap_or_default();
    let id = new_id();
    let repo = root.to_string_lossy().into_owned();
    sqlx::query(
        "INSERT INTO agent_arenas (id, repo, subdir, base_sha, prompt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&repo)
    .bind(subdir.to_string_lossy())
    .bind(&base)
    .bind(prompt)
    .bind(now())
    .execute(&s.db)
    .await?;

    let started = async {
        let dir = s.data_dir.join("arenas").join(&id);
        tokio::fs::create_dir_all(&dir).await?;
        // Canonical, so a relaunch's canonicalized folder matches it (see `lane_for_path`).
        let dir = tokio::fs::canonicalize(&dir).await?;
        for (i, (l, h)) in req.lanes.iter().zip(&harnesses).enumerate() {
            let n = i as u32 + 1;
            let wt = dir.join(format!("{n}-{}", h.id));
            let branch = format!("localllm/arena-{}-{n}-{}", &id[..8], h.id);
            let wt_str = wt.to_string_lossy().into_owned();
            // Recorded first so a failed `worktree add` still has its branch cleaned up.
            sqlx::query(
                "INSERT INTO agent_arena_lanes (arena_id, lane, harness, model_id, worktree, branch) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(n)
            .bind(h.id)
            .bind(&l.model_id)
            .bind(&wt_str)
            .bind(&branch)
            .execute(&s.db)
            .await?;
            git::run(&det, &root, &["worktree", "add", "-b", &branch, &wt_str, &base], &[0]).await?;
            let lane_cwd = wt.join(&subdir);
            tokio::fs::create_dir_all(&lane_cwd).await?;
            start_agent(
                &s,
                &det,
                AgentStart {
                    harness: h,
                    model_id: l.model_id.clone(),
                    cwd: lane_cwd,
                    prompt: Some(prompt.to_string()),
                    arena: Some((id.clone(), n)),
                    base_sha: Some(base.clone()),
                    remember: false,
                    cols: req.cols.unwrap_or(120),
                    rows: req.rows.unwrap_or(32),
                },
            )
            .await?;
        }
        ApiResult::Ok(())
    }
    .await;
    if let Err(e) = started {
        let _ = discard_inner(&s, &det, &id).await;
        return Err(e);
    }
    let a = find_arena(&s, &id).await?;
    Ok(Json(arena_view(&s, &det, a).await?))
}

/// The Arena lane whose worktree contains `cwd`: (arena id, lane, base commit).
pub async fn lane_for_path(s: &Shared, cwd: &Path) -> ApiResult<Option<(String, u32, String)>> {
    let rows: Vec<(String, i64, String, String)> = sqlx::query_as(
        "SELECT l.arena_id, l.lane, l.worktree, a.base_sha
         FROM agent_arena_lanes l JOIN agent_arenas a ON a.id = l.arena_id",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(rows.into_iter().find(|r| cwd.starts_with(&r.2)).map(|r| (r.0, r.1 as u32, r.3)))
}

/// Stops and unregisters every session of the arena, waiting up to 3 s for them to exit.
async fn stop_arena_sessions(s: &Shared, id: &str) {
    let stopped: Vec<Arc<Session>> = {
        let mut map = s.agents.sessions.lock().unwrap();
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, x)| x.arena.as_ref().is_some_and(|(aid, _)| aid == id))
            .map(|(k, _)| k.clone())
            .collect();
        ids.iter().filter_map(|k| map.remove(k)).collect()
    };
    for x in &stopped {
        x.kill();
    }
    for _ in 0..30 {
        if stopped.iter().all(|x| !x.running()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for x in stopped {
        s.emit(Event::AgentSession { id: x.id.clone(), status: "exited".into(), exit_code: x.exit_code() });
    }
}

/// Stops the arena's sessions and deletes its worktrees, branches and rows (best effort on git).
async fn discard_inner(s: &Shared, det: &Detected, id: &str) -> ApiResult<()> {
    stop_arena_sessions(s, id).await;
    let lanes = lanes(s, id).await?;
    if let Ok(a) = find_arena(s, id).await {
        let repo = Path::new(&a.repo);
        for l in &lanes {
            let _ = git::run(det, repo, &["worktree", "remove", "--force", &l.worktree], &[0]).await;
            let _ = git::run(det, repo, &["branch", "-D", &l.branch], &[0]).await;
        }
        let _ = git::run(det, repo, &["worktree", "prune"], &[0]).await;
    }
    let _ = tokio::fs::remove_dir_all(s.data_dir.join("arenas").join(id)).await;
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM agent_arena_lanes WHERE arena_id = ?").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM agent_arenas WHERE id = ?").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// `DELETE /api/agents/arenas/{id}`.
pub async fn discard(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<serde_json::Value>> {
    find_arena(&s, &id).await?;
    let det = s.agents.detected(false).await;
    discard_inner(&s, &det, &id).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct KeepBody {
    lane: u32,
}

/// `POST /api/agents/arenas/{id}/keep`: commits the lane's work on its branch, squash-merges it
/// into the repository (left staged for review) and discards the arena.
pub async fn keep(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(body): Json<KeepBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let a = find_arena(&s, &id).await?;
    let l = lanes(&s, &id)
        .await?
        .into_iter()
        .find(|l| l.lane == i64::from(body.lane))
        .ok_or_else(|| ApiError::not_found("lane"))?;
    let det = s.agents.detected(false).await;
    let repo = Path::new(&a.repo);
    let wt = Path::new(&l.worktree);
    if !git::run(&det, repo, &["status", "--porcelain"], &[0]).await?.trim().is_empty() {
        return Err(ApiError::conflict(
            "repo_dirty",
            format!("Commit or stash the changes in {} before keeping a lane", a.repo),
        ));
    }
    let changed = git::changes(&det, wt, Some(&a.base_sha)).await?;
    let range = format!("{}..{}", a.base_sha, l.branch);
    let ahead: u64 = git::run(&det, repo, &["rev-list", "--count", &range], &[0]).await?.trim().parse().unwrap_or(0);
    if changed.files.is_empty() && ahead == 0 {
        return Err(ApiError::conflict("lane_empty", format!("Lane {} made no changes", l.lane)));
    }
    stop_arena_sessions(&s, &id).await;
    git::run(&det, wt, &["add", "-A"], &[0]).await?;
    if !git::run(&det, wt, &["status", "--porcelain"], &[0]).await?.trim().is_empty() {
        let model = model_name(&s, l.model_id.as_deref()).await.or(l.model_id.clone()).unwrap_or_default();
        let message = format!("Arena {} lane {}: {} · {model}", &id[..8.min(id.len())], l.lane, l.harness);
        git::run(
            &det,
            wt,
            &[
                "-c",
                "user.name=LocalLLM",
                "-c",
                "user.email=localllm@localhost",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--no-verify",
                "-q",
                "-m",
                &message,
            ],
            &[0],
        )
        .await?;
    }
    match git::run(&det, repo, &["merge", "--squash", &l.branch], &[0]).await {
        Err(e) if e.code == "git_failed" => {
            return Err(ApiError::conflict(
                "merge_failed",
                format!("Merge failed: {}. Resolve it in {} (git status), then discard the arena.", e.message, a.repo),
            ));
        }
        r => {
            r?;
        }
    }
    discard_inner(&s, &det, &id).await?;
    Ok(Json(serde_json::json!({ "ok": true, "repo": a.repo })))
}
