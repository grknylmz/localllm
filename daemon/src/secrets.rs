//! Hugging Face token stored in the macOS Keychain.

use axum::extract::State;
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::settings::{delete_setting, get_setting, set_setting};
use crate::state::Shared;

const SERVICE: &str = "LocalLLM";
const ACCOUNT: &str = "huggingface";
const USER_KEY: &str = "hf_user";

fn entry() -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, ACCOUNT)
}

/// Reads the stored token (startup); missing or inaccessible → None.
pub fn load_token() -> Option<String> {
    match entry().and_then(|e| e.get_password()) {
        Ok(t) if !t.is_empty() => Some(t),
        Ok(_) | Err(keyring::Error::NoEntry) => None,
        Err(e) => {
            tracing::warn!("could not read Hugging Face token from Keychain: {e}");
            None
        }
    }
}

#[derive(Serialize)]
pub struct TokenStatus {
    set: bool,
    user: Option<String>,
}

pub async fn get_token(State(s): State<Shared>) -> ApiResult<Json<TokenStatus>> {
    let set = s.hf_token.read().await.is_some();
    let user = if set { get_setting(&s, USER_KEY).await? } else { None };
    Ok(Json(TokenStatus { set, user }))
}

#[derive(Deserialize)]
pub struct PutTokenReq {
    token: String,
}

#[derive(Deserialize)]
struct WhoAmI {
    name: Option<String>,
}

pub async fn put_token(State(s): State<Shared>, Json(req): Json<PutTokenReq>) -> ApiResult<Json<TokenStatus>> {
    let token = req.token.trim().to_string();
    if token.is_empty() {
        return Err(ApiError::bad_request("invalid_token", "token is empty"));
    }
    let resp = s.http.get("https://huggingface.co/api/whoami-v2").bearer_auth(&token).send().await?;
    if resp.status() != reqwest::StatusCode::OK {
        return Err(ApiError::bad_request("invalid_token", "Hugging Face rejected this token"));
    }
    let who: WhoAmI = resp.json().await.unwrap_or(WhoAmI { name: None });

    let t = token.clone();
    tokio::task::spawn_blocking(move || entry().and_then(|e| e.set_password(&t)))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
        .map_err(|e| ApiError::internal(format!("could not save token to Keychain: {e}")))?;
    *s.hf_token.write().await = Some(token);
    match &who.name {
        Some(name) => set_setting(&s, USER_KEY, name).await?,
        None => delete_setting(&s, USER_KEY).await?,
    }
    Ok(Json(TokenStatus { set: true, user: who.name }))
}

pub async fn delete_token(State(s): State<Shared>) -> ApiResult<Json<TokenStatus>> {
    let r = tokio::task::spawn_blocking(|| entry().and_then(|e| e.delete_credential()))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    match r {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(ApiError::internal(format!("could not delete token from Keychain: {e}"))),
    }
    *s.hf_token.write().await = None;
    delete_setting(&s, USER_KEY).await?;
    Ok(Json(TokenStatus { set: false, user: None }))
}
