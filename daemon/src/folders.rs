//! Chat folders: named groups for the chat sidebar.

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};
use crate::state::{new_id, now, AppState, Shared};

#[derive(Serialize, sqlx::FromRow)]
pub struct Folder {
    id: String,
    name: String,
    sort: i64,
    created_at: String,
    chat_count: i64,
}

const FOLDER_SELECT: &str = "SELECT f.id, f.name, f.sort, f.created_at,
    (SELECT COUNT(*) FROM chats c WHERE c.folder_id = f.id) AS chat_count FROM folders f";

async fn get_folder(s: &AppState, id: &str) -> ApiResult<Folder> {
    sqlx::query_as::<_, Folder>(&format!("{FOLDER_SELECT} WHERE f.id = ?"))
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::not_found("folder"))
}

/// Fails with 404 unless the folder exists.
pub async fn ensure_folder(s: &AppState, id: &str) -> ApiResult<()> {
    let found: Option<(String,)> =
        sqlx::query_as("SELECT id FROM folders WHERE id = ?").bind(id).fetch_optional(&s.db).await?;
    found.map(|_| ()).ok_or_else(|| ApiError::not_found("folder"))
}

fn clean_name(name: &str) -> ApiResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("invalid_name", "folder name must not be empty"));
    }
    Ok(name.to_string())
}

async fn ensure_unique(s: &AppState, name: &str, except: Option<&str>) -> ApiResult<()> {
    let clash: Option<(String,)> =
        sqlx::query_as("SELECT id FROM folders WHERE lower(name) = lower(?) AND id != ?")
            .bind(name)
            .bind(except.unwrap_or(""))
            .fetch_optional(&s.db)
            .await?;
    match clash {
        Some(_) => Err(ApiError::conflict("folder_exists", format!("a folder named \"{name}\" already exists"))),
        None => Ok(()),
    }
}

pub async fn list(State(s): State<Shared>) -> ApiResult<Json<Vec<Folder>>> {
    let rows = sqlx::query_as::<_, Folder>(&format!("{FOLDER_SELECT} ORDER BY f.sort ASC, f.created_at ASC"))
        .fetch_all(&s.db)
        .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
pub struct CreateReq {
    name: String,
}

pub async fn create(State(s): State<Shared>, Json(req): Json<CreateReq>) -> ApiResult<Json<Folder>> {
    let name = clean_name(&req.name)?;
    ensure_unique(&s, &name, None).await?;
    let id = new_id();
    sqlx::query("INSERT INTO folders (id, name, sort, created_at) VALUES (?, ?, (SELECT COALESCE(MAX(sort), -1) + 1 FROM folders), ?)")
        .bind(&id)
        .bind(&name)
        .bind(now())
        .execute(&s.db)
        .await?;
    Ok(Json(get_folder(&s, &id).await?))
}

#[derive(Deserialize)]
pub struct UpdateReq {
    name: Option<String>,
    sort: Option<i64>,
}

pub async fn update(
    State(s): State<Shared>,
    UrlPath(id): UrlPath<String>,
    Json(req): Json<UpdateReq>,
) -> ApiResult<Json<Folder>> {
    let folder = get_folder(&s, &id).await?;
    let name = match req.name {
        Some(n) => {
            let n = clean_name(&n)?;
            ensure_unique(&s, &n, Some(&id)).await?;
            n
        }
        None => folder.name,
    };
    sqlx::query("UPDATE folders SET name = ?, sort = ? WHERE id = ?")
        .bind(name)
        .bind(req.sort.unwrap_or(folder.sort))
        .bind(&id)
        .execute(&s.db)
        .await?;
    Ok(Json(get_folder(&s, &id).await?))
}

/// Deletes the folder; its chats move to no folder.
pub async fn remove(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Json<Value>> {
    let mut tx = s.db.begin().await?;
    sqlx::query("UPDATE chats SET folder_id = NULL WHERE folder_id = ?").bind(&id).execute(&mut *tx).await?;
    let r = sqlx::query("DELETE FROM folders WHERE id = ?").bind(&id).execute(&mut *tx).await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("folder"));
    }
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}
