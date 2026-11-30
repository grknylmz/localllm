//! Key/value settings and the OpenAI-compatible server toggle.

use axum::extract::State;
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::openai;
use crate::state::{AppState, Shared};

const ENABLED_KEY: &str = "openai_server_enabled";
const PORT_KEY: &str = "openai_server_port";
const DEFAULT_PORT: u16 = 11435;
const IDLE_UNLOAD_KEY: &str = "idle_unload_minutes";
const DEFAULT_IDLE_UNLOAD_MINUTES: u64 = 30;

/// Minutes a loaded model may sit idle before it is unloaded; 0 = never.
pub async fn idle_unload_minutes(s: &AppState) -> u64 {
    match get_setting(s, IDLE_UNLOAD_KEY).await {
        Ok(v) => v.and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_IDLE_UNLOAD_MINUTES),
        Err(_) => DEFAULT_IDLE_UNLOAD_MINUTES,
    }
}

pub async fn get_setting(s: &AppState, key: &str) -> ApiResult<Option<String>> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT value FROM settings WHERE key = ?").bind(key).fetch_optional(&s.db).await?;
    Ok(row.map(|r| r.0))
}

pub async fn set_setting(s: &AppState, key: &str, value: &str) -> ApiResult<()> {
    sqlx::query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key)
        .bind(value)
        .execute(&s.db)
        .await?;
    Ok(())
}

pub async fn delete_setting(s: &AppState, key: &str) -> ApiResult<()> {
    sqlx::query("DELETE FROM settings WHERE key = ?").bind(key).execute(&s.db).await?;
    Ok(())
}

#[derive(Serialize)]
pub struct Settings {
    openai_server_enabled: bool,
    openai_server_port: u16,
    openai_server_running: bool,
    idle_unload_minutes: u64,
    /// `ask` | `always` | `never` (approval prompts before tool calls).
    tool_approval: &'static str,
}

async fn read(s: &AppState) -> ApiResult<(bool, u16)> {
    let enabled = get_setting(s, ENABLED_KEY).await?.as_deref() == Some("true");
    let port = get_setting(s, PORT_KEY).await?.and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT);
    Ok((enabled, port))
}

async fn current(s: &AppState) -> ApiResult<Settings> {
    let (enabled, port) = read(s).await?;
    let running = s.openai.lock().await.as_ref().is_some_and(|srv| srv.port == port);
    Ok(Settings {
        openai_server_enabled: enabled,
        openai_server_port: port,
        openai_server_running: running,
        idle_unload_minutes: idle_unload_minutes(s).await,
        tool_approval: crate::approvals::mode(s).await.as_str(),
    })
}

pub async fn get_settings(State(s): State<Shared>) -> ApiResult<Json<Settings>> {
    Ok(Json(current(&s).await?))
}

#[derive(Deserialize)]
pub struct PutSettings {
    openai_server_enabled: Option<bool>,
    openai_server_port: Option<u16>,
    idle_unload_minutes: Option<u64>,
    tool_approval: Option<String>,
}

pub async fn put_settings(State(s): State<Shared>, Json(req): Json<PutSettings>) -> ApiResult<Json<Settings>> {
    if let Some(e) = req.openai_server_enabled {
        set_setting(&s, ENABLED_KEY, if e { "true" } else { "false" }).await?;
    }
    if let Some(p) = req.openai_server_port {
        if p < 1024 {
            return Err(ApiError::bad_request("invalid_port", "port must be between 1024 and 65535"));
        }
        set_setting(&s, PORT_KEY, &p.to_string()).await?;
    }
    if let Some(m) = req.idle_unload_minutes {
        if m > 24 * 60 {
            return Err(ApiError::bad_request("invalid_idle_unload", "idle unload must be at most 1440 minutes"));
        }
        set_setting(&s, IDLE_UNLOAD_KEY, &m.to_string()).await?;
    }
    if let Some(m) = req.tool_approval {
        let mode = crate::approvals::Mode::parse(&m)
            .ok_or_else(|| ApiError::bad_request("invalid_tool_approval", "tool_approval must be \"ask\", \"always\" or \"never\""))?;
        set_setting(&s, crate::approvals::SETTING_KEY, mode.as_str()).await?;
    }
    reconcile(&s).await?;
    if req.openai_server_port.is_some() {
        crate::agents::spawn_sync(&s);
    }
    Ok(Json(current(&s).await?))
}

/// Starts, stops, or restarts the OpenAI server to match the saved settings.
async fn reconcile(s: &Shared) -> ApiResult<()> {
    let (enabled, port) = read(s).await?;
    let mut guard = s.openai.lock().await;
    if guard.as_ref().is_some_and(|srv| enabled && srv.port == port) {
        return Ok(());
    }
    if let Some(srv) = guard.take() {
        srv.stop();
    }
    if enabled {
        *guard = Some(openai::start(s, port).await?);
    }
    Ok(())
}

/// Enables and starts the OpenAI server (agent harnesses talk to it); returns its port.
pub async fn ensure_openai_server(s: &Shared) -> ApiResult<u16> {
    set_setting(s, ENABLED_KEY, "true").await?;
    reconcile(s).await?;
    Ok(read(s).await?.1)
}

/// The configured OpenAI server port (whether or not it is running).
pub async fn openai_port(s: &AppState) -> ApiResult<u16> {
    Ok(read(s).await?.1)
}

pub async fn start_openai_if_enabled(s: &Shared) {
    if let Err(e) = reconcile(s).await {
        tracing::warn!("OpenAI-compatible server not started: {e}");
    }
}
