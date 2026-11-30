//! Unauthenticated OpenAI-compatible server on 127.0.0.1:<port>, proxying to llama-server instances.

use futures::StreamExt;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::task::JoinHandle;
use tower_http::cors::CorsLayer;

use crate::error::{ApiError, ApiResult};
use crate::models::{all_models, slugs};
use crate::state::Shared;

pub struct OpenAiServer {
    pub port: u16,
    handle: JoinHandle<()>,
}

impl OpenAiServer {
    pub fn stop(self) {
        self.handle.abort();
    }
}

pub async fn start(s: &Shared, port: u16) -> ApiResult<OpenAiServer> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            ApiError::conflict("port_in_use", format!("port {port} is already in use"))
        } else {
            ApiError::internal(format!("could not bind port {port}: {e}"))
        }
    })?;
    let app = Router::new()
        .route("/v1/models", get(list_models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/completions", post(completions))
        .route("/v1/embeddings", post(embeddings))
        .layer(CorsLayer::very_permissive())
        .with_state(s.clone());
    let handle = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("OpenAI server error: {e}");
        }
    });
    tracing::info!(port, "OpenAI-compatible server listening");
    Ok(OpenAiServer { port, handle })
}

fn oai_error(status: StatusCode, message: impl Into<String>, kind: &str) -> Response {
    (status, Json(json!({ "error": { "message": message.into(), "type": kind } }))).into_response()
}

async fn list_models(State(s): State<Shared>) -> Response {
    match all_models(&s).await {
        Ok(models) => {
            let data: Vec<Value> = slugs(&models)
                .into_iter()
                .map(|(slug, m)| {
                    let mut v = json!({ "id": slug, "object": "model", "owned_by": "localllm" });
                    if m.is_embedding {
                        v["type"] = json!("embedding");
                    }
                    v
                })
                .collect();
            Json(json!({ "object": "list", "data": data })).into_response()
        }
        Err(e) => oai_error(StatusCode::INTERNAL_SERVER_ERROR, e.message, "server_error"),
    }
}

/// Which models an endpoint serves.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Chat,
    Embedding,
}

async fn chat_completions(State(s): State<Shared>, body: Bytes) -> Response {
    forward(&s, body, "/v1/chat/completions", Kind::Chat).await
}

async fn completions(State(s): State<Shared>, body: Bytes) -> Response {
    forward(&s, body, "/v1/completions", Kind::Chat).await
}

async fn embeddings(State(s): State<Shared>, body: Bytes) -> Response {
    forward(&s, body, "/v1/embeddings", Kind::Embedding).await
}

/// Resolves the requested model slug, loads it and proxies the request to its server at `path`.
async fn forward(s: &Shared, body: Bytes, path: &'static str, kind: Kind) -> Response {
    let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
        return oai_error(StatusCode::BAD_REQUEST, "request body must be JSON", "invalid_request_error");
    };
    let Some(name) = parsed.get("model").and_then(Value::as_str) else {
        return oai_error(StatusCode::BAD_REQUEST, "'model' is required", "invalid_request_error");
    };
    let models = match all_models(s).await {
        Ok(m) => m,
        Err(e) => return oai_error(StatusCode::INTERNAL_SERVER_ERROR, e.message, "server_error"),
    };
    let Some(model) = slugs(&models).into_iter().find(|(slug, _)| slug == name).map(|(_, m)| m.clone()) else {
        return oai_error(StatusCode::NOT_FOUND, format!("The model '{name}' does not exist"), "invalid_request_error");
    };
    if model.is_embedding != (kind == Kind::Embedding) {
        let message = if model.is_embedding {
            format!("The model '{name}' is an embedding model; use /v1/embeddings")
        } else {
            format!("The model '{name}' is not an embedding model; /v1/embeddings needs one (\"type\": \"embedding\" in /v1/models)")
        };
        return oai_error(StatusCode::BAD_REQUEST, message, "invalid_request_error");
    }
    let (port, lease) = match s.runtime.acquire(s, &model.load_spec()).await {
        Ok(p) => p,
        Err(e) => return oai_error(StatusCode::SERVICE_UNAVAILABLE, e.message, "server_error"),
    };
    let slug = name.to_string();
    // mlx_lm.server treats `model` as a Hugging Face repo to load; without it, it serves its own
    // model. mlx_vlm.server needs `model` to name the directory it serves.
    let body = if model.format == "mlx" {
        let mut parsed = parsed;
        if let Some(obj) = parsed.as_object_mut() {
            obj.remove("model");
        }
        s.runtime.name_model(port, &mut parsed).await;
        Bytes::from(serde_json::to_vec(&parsed).unwrap_or_default())
    } else {
        body
    };
    match proxy(s, port, path, body, slug).await {
        Ok(r) => hold_lease(r, lease),
        Err(e) => oai_error(StatusCode::BAD_GATEWAY, e.message, "server_error"),
    }
}

/// Keeps the model leased until the response body has been fully sent (or the client hangs up).
fn hold_lease(r: Response, lease: crate::runtime::Lease) -> Response {
    r.map(|body| {
        let mut data = body.into_data_stream();
        Body::from_stream(async_stream::stream! {
            let _lease = lease;
            while let Some(chunk) = data.next().await {
                yield chunk;
            }
        })
    })
}

/// llama-server reports its model file path in `model`; clients expect the name they requested.
fn with_model_name(json: &[u8], slug: &str) -> Option<Vec<u8>> {
    let mut v: Value = serde_json::from_slice(json).ok()?;
    let obj = v.as_object_mut()?;
    if obj.contains_key("model") {
        obj.insert("model".into(), Value::String(slug.to_string()));
    }
    serde_json::to_vec(&v).ok()
}

/// Rewrites one SSE line; non-JSON lines (`[DONE]`, comments, blanks) pass through unchanged.
fn rewrite_sse_line(line: &[u8], slug: &str) -> Vec<u8> {
    if let Some(payload) = line.strip_prefix(b"data: ").or_else(|| line.strip_prefix(b"data:")) {
        if let Some(json) = with_model_name(payload.trim_ascii_end(), slug) {
            let mut out = b"data: ".to_vec();
            out.extend(json);
            out.push(b'\n');
            return out;
        }
    }
    line.to_vec()
}

async fn proxy(s: &Shared, port: u16, path: &str, body: Bytes, slug: String) -> ApiResult<Response> {
    let upstream = s
        .http
        .post(format!("http://127.0.0.1:{port}{path}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await?;
    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = upstream.headers().get(header::CONTENT_TYPE).cloned();
    let is_sse = content_type.as_ref().and_then(|c| c.to_str().ok()).is_some_and(|c| c.starts_with("text/event-stream"));
    let mut resp = Response::builder().status(status);
    if let Some(ct) = content_type {
        resp = resp.header(header::CONTENT_TYPE, ct);
    }
    let resp = resp.header(header::CACHE_CONTROL, "no-cache");
    let body = if is_sse {
        let mut upstream = upstream.bytes_stream();
        Body::from_stream(async_stream::stream! {
            let mut buf: Vec<u8> = Vec::new();
            while let Some(chunk) = upstream.next().await {
                let chunk = match chunk {
                    Ok(c) => c,
                    Err(e) => { yield Err(std::io::Error::other(e)); return; }
                };
                buf.extend_from_slice(&chunk);
                let mut out = Vec::new();
                while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = buf.drain(..=pos).collect();
                    out.extend(rewrite_sse_line(&line, &slug));
                }
                if !out.is_empty() {
                    yield Ok::<_, std::io::Error>(Bytes::from(out));
                }
            }
            if !buf.is_empty() {
                yield Ok(Bytes::from(rewrite_sse_line(&buf, &slug)));
            }
        })
    } else {
        let bytes = upstream.bytes().await?;
        Body::from(with_model_name(&bytes, &slug).unwrap_or_else(|| bytes.to_vec()))
    };
    resp.body(body).map_err(|e| ApiError::internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_model_in_sse_and_json() {
        let line = br#"data: {"model":"/x/model.gguf","choices":[]}"#.to_vec();
        let out = rewrite_sse_line(&[line, b"\n".to_vec()].concat(), "qwen3");
        assert_eq!(String::from_utf8(out).unwrap(), "data: {\"choices\":[],\"model\":\"qwen3\"}\n");
        assert_eq!(rewrite_sse_line(b"data: [DONE]\n", "q"), b"data: [DONE]\n");
        assert_eq!(rewrite_sse_line(b"\n", "q"), b"\n");
        let json = with_model_name(br#"{"model":"/p","id":"1"}"#, "slug").unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&json).unwrap()["model"], "slug");
    }
}
