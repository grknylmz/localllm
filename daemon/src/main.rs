mod agents;
mod approvals;
mod attachments;
mod catalog;
mod cleanup;
mod chat;
mod context;
mod downloads;
mod error;
mod folders;
mod events;
mod gguf;
mod knowledge;
mod logs;
mod mcp;
mod mcp_servers;
mod metrics;
mod models;
mod mlx;
mod notes;
mod office;
mod processes;
mod openai;
mod optimize;
mod runtime;
mod secrets;
mod settings;
mod state;
mod system;
mod tools;
mod workspace;

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use clap::Parser;
use rand::RngCore;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use tokio::sync::{broadcast, Mutex, RwLock};
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::EnvFilter;

use crate::state::{AppState, Shared};

#[derive(Parser, Debug)]
#[command(name = "localllm-daemon", version)]
struct Cli {
    /// Application data directory (database, models, attachments, logs).
    #[arg(long)]
    data_dir: PathBuf,
    /// Path to the bundled llama-server binary.
    #[arg(long)]
    llama_server: PathBuf,
    /// Port for the authenticated API (0 = random).
    #[arg(long, default_value_t = 0)]
    port: u16,
    /// Shut down when stdin reaches EOF (parent process died).
    #[arg(long)]
    exit_on_stdin_eof: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    std::fs::create_dir_all(cli.data_dir.join("logs"))?;
    std::fs::create_dir_all(cli.data_dir.join("models"))?;
    std::fs::create_dir_all(cli.data_dir.join("attachments"))?;

    let file_appender = tracing_appender::rolling::never(cli.data_dir.join("logs"), "daemon.log");
    let (file_writer, _log_guard) = tracing_appender::non_blocking(file_appender);
    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,sqlx=warn")))
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(file_writer))
        .init();

    let db_opts = SqliteConnectOptions::new()
        .filename(cli.data_dir.join("localllm.db"))
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(10));
    let db = SqlitePoolOptions::new().max_connections(8).connect_with(db_opts).await.context("open database")?;
    sqlx::migrate!("./migrations").run(&db).await.context("run migrations")?;

    let mut token_bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut token_bytes);
    let token = hex::encode(token_bytes);

    let http = reqwest::Client::builder()
        .user_agent("LocalLLM/0.1")
        .connect_timeout(Duration::from_secs(15))
        .build()?;

    // Both the device probe and the runtime start llama-server from its own directory, so a
    // relative path would resolve against the wrong one.
    let llama_server = std::path::absolute(&cli.llama_server).context("resolve llama-server path")?;

    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let total_ram = sys.total_memory();
    let gpu_budget = system::probe_gpu_budget(&llama_server, total_ram).await;
    tracing::info!(bytes = gpu_budget.bytes, source = ?gpu_budget.source, "GPU budget");
    let mem_bandwidth_gbps = system::probe_bandwidth(total_ram).await;

    let (events, _) = broadcast::channel(1024);
    let state: Shared = Arc::new(AppState {
        db,
        data_dir: cli.data_dir.clone(),
        token: token.clone(),
        http,
        events,
        hf_token: RwLock::new(secrets::load_token()),
        total_ram,
        gpu_budget: std::sync::RwLock::new(gpu_budget),
        mem_bandwidth_gbps,
        leaderboards: Default::default(),
        model_shapes: Default::default(),
        runtime: runtime::RuntimeManager::new(llama_server),
        downloads: downloads::DownloadManager::default(),
        openai: Mutex::new(None),
        partial_saves: Default::default(),
        started: std::time::Instant::now(),
        recent_events: Default::default(),
        kv_estimates: Default::default(),
        mcp_clients: Default::default(),
        mlx: Default::default(),
        mcp_servers: Default::default(),
        approvals: Default::default(),
        knowledge: Default::default(),
        cleanup: Default::default(),
        metrics: Default::default(),
        agents: Default::default(),
    });
    events::spawn_recorder(&state);
    runtime::spawn_reaper(&state);
    metrics::spawn_sampler(&state);
    agents::spawn_ticker(&state);

    downloads::recover(&state).await?;
    knowledge::start(&state).await?;
    settings::start_openai_if_enabled(&state).await;

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", cli.port)).await.context("bind api port")?;
    let port = listener.local_addr()?.port();

    let app = router(state.clone());

    {
        let mut out = std::io::stdout().lock();
        writeln!(out, "LOCALLLM_READY port={port} token={token}")?;
        out.flush()?;
    }
    tracing::info!(port, data_dir = %cli.data_dir.display(), "daemon ready");

    let server = axum::serve(listener, app);
    tokio::select! {
        r = server => { if let Err(e) = r { tracing::error!("server error: {e}"); } }
        _ = shutdown_signal(cli.exit_on_stdin_eof) => { tracing::info!("shutdown requested"); }
    }
    state.downloads.shutdown().await;
    state.runtime.shutdown().await;
    state.mcp_servers.shutdown_all().await;
    state.agents.shutdown().await;
    tracing::info!("daemon stopped");
    Ok(())
}

async fn shutdown_signal(watch_stdin: bool) {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("sigterm handler");
    let stdin_eof = async {
        if !watch_stdin {
            return std::future::pending::<()>().await;
        }
        use tokio::io::AsyncReadExt;
        let mut stdin = tokio::io::stdin();
        let mut buf = [0u8; 256];
        loop {
            match stdin.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(_) => continue,
            }
        }
    };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
        _ = stdin_eof => {}
    }
}

fn router(state: Shared) -> Router {
    let api = Router::new()
        .route("/health", get(|| async { Json(serde_json::json!({ "ok": true })) }))
        .route("/system", get(system::system))
        .route("/system/gpu-limit", axum::routing::put(system::put_gpu_limit))
        .route("/system/live", get(metrics::live))
        .route("/system/history", get(metrics::history))
        .route("/system/thermal", axum::routing::put(metrics::put_thermal))
        .route("/system/processes", get(processes::list))
        .route("/system/processes/{pid}/kill", post(processes::kill))
        .route("/system/storage", get(cleanup::storage))
        .route("/system/cleanup", get(cleanup::scan))
        .route("/system/cleanup/delete", post(cleanup::delete))
        .route("/system/largest", get(cleanup::largest))
        .route("/system/optimize", post(optimize::optimize))
        .route("/system/optimize/apply", post(optimize::apply_actions))
        .route("/models/{id}/preflight", get(models::preflight))
        .route("/events", get(events::events))
        .route("/events/recent", get(events::recent))
        .route("/stats/recent", get(chat::recent_stats))
        .route("/catalog/search", get(catalog::search))
        .route("/catalog/sorts", get(catalog::sorts))
        .route("/catalog/detail", get(catalog::detail))
        .route("/catalog/filters", get(catalog::filters))
        .route("/catalog/leaderboard", get(catalog::bench::leaderboard))
        .route("/downloads", get(downloads::list).post(downloads::create))
        .route("/downloads/{id}", axum::routing::delete(downloads::remove))
        .route("/downloads/{id}/pause", post(downloads::pause))
        .route("/downloads/{id}/resume", post(downloads::resume))
        .route("/downloads/{id}/cancel", post(downloads::cancel))
        .route("/models", get(models::list))
        .route("/models/insights", get(models::insights))
        .route("/models/{id}", patch(models::update).delete(models::remove))
        .route("/models/{id}/load", post(models::load))
        .route("/models/{id}/unload", post(models::unload))
        .route("/runtime", get(models::runtime_list))
        .route("/chats", get(chat::list_chats).post(chat::create_chat))
        .route("/chats/search", get(chat::search_chats))
        .route("/chats/{id}", patch(chat::update_chat).delete(chat::delete_chat))
        .route("/chats/{id}/messages", get(chat::list_messages).post(chat::send_message))
        .route("/chats/{id}/regenerate", post(chat::regenerate))
        .route("/chats/{id}/branch", post(chat::branch_chat))
        .route("/chats/{id}/continue", post(chat::actions::continue_reply))
        .route("/chats/{id}/messages/{mid}", axum::routing::delete(chat::actions::delete_message))
        .route("/chats/{id}/messages/{mid}/edit", post(chat::actions::edit_message))
        .route("/chats/{id}/notes", get(notes::list_notes).post(notes::create_note))
        .route("/chats/{id}/notes/{n}", patch(notes::update_note).delete(notes::delete_note))
        .route("/collections", get(knowledge::list_collections).post(knowledge::create_collection))
        .route("/collections/search", get(knowledge::search_collections))
        .route("/collections/{id}", patch(knowledge::update_collection).delete(knowledge::delete_collection))
        .route(
            "/collections/{id}/documents",
            get(knowledge::list_documents)
                .post(knowledge::upload_documents)
                .layer(DefaultBodyLimit::max(attachments::MAX_BYTES + 1024 * 1024)),
        )
        .route("/collections/{id}/documents/from-path", post(knowledge::add_from_paths))
        .route("/collections/{id}/sync", post(knowledge::sync_collection))
        .route("/documents/{id}", get(knowledge::document_detail).delete(knowledge::delete_document))
        .route("/documents/{id}/reindex", post(knowledge::reindex_document))
        .route("/folders", get(folders::list).post(folders::create))
        .route("/folders/{id}", patch(folders::update).delete(folders::remove))
        .route("/complete", post(chat::complete))
        .route(
            "/attachments",
            post(attachments::upload).layer(DefaultBodyLimit::max(attachments::MAX_BYTES + 1024 * 1024)),
        )
        .route("/attachments/from-path", post(attachments::from_path))
        .route("/attachments/{id}/content", get(attachments::content))
        .route("/settings", get(settings::get_settings).put(settings::put_settings))
        .route("/mlx", get(mlx::get_status).put(mlx::put_path))
        .route("/mlx/install", post(mlx::install))
        .route("/logs", get(logs::list))
        .route("/logs/{source}", get(logs::tail))
        .route("/logs/{source}/path", get(logs::path))
        .route("/integrations/rly", get(tools::get_rly).put(tools::put_rly).delete(tools::delete_rly))
        .route("/mcp/servers", get(mcp_servers::list).post(mcp_servers::create))
        .route("/mcp/servers/{id}", patch(mcp_servers::update).delete(mcp_servers::remove))
        .route("/mcp/servers/{id}/test", post(mcp_servers::test))
        .route("/mcp/import", post(mcp_servers::import))
        .route("/tool-approvals/{id}", post(approvals::decide))
        .route("/agents/harnesses", get(agents::list_harnesses))
        .route("/agents/harnesses/rescan", post(agents::rescan))
        .route("/agents/harnesses/{id}/connect", post(agents::connect))
        .route("/agents/harnesses/{id}/disconnect", post(agents::disconnect))
        .route("/agents/harnesses/{id}/install", post(agents::install))
        .route("/agents/sessions", get(agents::list_sessions).post(agents::create_session))
        .route("/agents/sessions/{id}", axum::routing::delete(agents::delete_session))
        .route("/agents/sessions/{id}/attach", get(agents::attach))
        .route("/agents/sessions/{id}/input", post(agents::send_input))
        .route("/agents/sessions/{id}/seen", post(agents::mark_seen))
        .route("/agents/sessions/{id}/changes", get(agents::session_changes))
        .route("/agents/sessions/{id}/diff", get(agents::session_diff))
        .route("/agents/arenas", get(agents::arena::list).post(agents::arena::create))
        .route("/agents/arenas/{id}", axum::routing::delete(agents::arena::discard))
        .route("/agents/arenas/{id}/keep", post(agents::arena::keep))
        .route("/agents/fit", post(agents::fit))
        .route("/agents/folders", get(agents::list_folders).delete(agents::delete_folder))
        .route(
            "/secrets/hf-token",
            get(secrets::get_token).put(secrets::put_token).delete(secrets::delete_token),
        )
        .layer(middleware::from_fn_with_state(state.clone(), auth));

    Router::new()
        .nest("/api", api)
        .layer(TraceLayer::new_for_http())
        .layer(CorsLayer::very_permissive())
        .with_state(state)
}

async fn auth(State(s): State<Shared>, req: Request, next: Next) -> Response {
    let header_token =
        req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    // Browser WebSockets cannot set headers; terminal attaches pass the token in the query.
    let query_token = || {
        req.uri()
            .path()
            .ends_with("/attach")
            .then(|| req.uri().query())
            .flatten()
            .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("token=")))
    };
    let ok = header_token.or_else(query_token).is_some_and(|t| constant_time_eq(t.as_bytes(), s.token.as_bytes()));
    if !ok {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "unauthorized" }))).into_response();
    }
    next.run(req).await
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
