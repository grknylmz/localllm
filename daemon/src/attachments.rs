//! File attachments: upload, text extraction, and message content assembly.

use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};

use axum::extract::{Multipart, Path as UrlPath, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};
use crate::state::{new_id, AppState, Shared};

pub const MAX_BYTES: usize = 50 * 1024 * 1024;
const MAX_CHARS: usize = 100_000;

const IMAGE_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "webp", "gif"];
/// Files whose text is extracted (not read as UTF-8): PDFs and Office Open XML documents.
pub const DOC_EXTS: [&str; 4] = ["pdf", "docx", "pptx", "xlsx"];
pub const TEXT_EXTS: [&str; 40] = [
    "md", "markdown", "txt", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "html", "htm", "css", "scss",
    "js", "jsx", "ts", "tsx", "mjs", "py", "rs", "go", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cc", "cs", "rb",
    "php", "sh", "zsh", "sql", "log", "ini", "lua",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachmentRef {
    pub id: String,
    pub kind: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Meta {
    id: String,
    kind: String,
    name: String,
    mime: String,
    chars: usize,
    truncated: bool,
}

pub struct Attachment {
    pub id: String,
    pub kind: String,
    pub name: String,
    mime: String,
    dir: PathBuf,
}

impl Attachment {
    pub fn as_ref(&self) -> AttachmentRef {
        AttachmentRef { id: self.id.clone(), kind: self.kind.clone(), name: self.name.clone() }
    }
    async fn text(&self) -> ApiResult<String> {
        Ok(tokio::fs::read_to_string(self.dir.join("extracted.txt")).await.unwrap_or_default())
    }
    async fn data_url(&self) -> ApiResult<String> {
        let bytes = tokio::fs::read(self.dir.join(&self.name)).await?;
        Ok(format!("data:{};base64,{}", self.mime, base64::engine::general_purpose::STANDARD.encode(bytes)))
    }
}

#[derive(Serialize)]
pub struct UploadResp {
    id: String,
    kind: String,
    name: String,
    chars: usize,
    truncated: bool,
}

pub fn ext_of(name: &str) -> String {
    Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase()
}

fn image_mime(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    }
}

pub fn sanitize_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    let cleaned: String = base.chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim_start_matches('.');
    if cleaned.is_empty() || cleaned == "extracted.txt" || cleaned == "meta.json" {
        format!("file_{cleaned}")
    } else {
        cleaned.to_string()
    }
}

fn truncate_chars(text: String) -> (String, usize, bool) {
    match text.char_indices().nth(MAX_CHARS) {
        Some((idx, _)) => (text[..idx].to_string(), MAX_CHARS, true),
        None => {
            let n = text.chars().count();
            (text, n, false)
        }
    }
}

/// A file classified like an attachment, with its text (`None` for images).
pub struct Extracted {
    pub kind: &'static str,
    pub mime: String,
    pub text: Option<String>,
}

fn document_mime(ext: &str) -> &'static str {
    match ext {
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
}

/// Text of a PDF or Office document (`ext` from [`DOC_EXTS`]); the error is a user-facing message.
/// Blocking: run it off the async runtime.
pub fn document_text(ext: &str, bytes: &[u8]) -> Result<String, String> {
    if ext == "pdf" {
        return match std::panic::catch_unwind(AssertUnwindSafe(|| pdf_extract::extract_text_from_mem(bytes))) {
            Ok(Ok(t)) if !t.trim().is_empty() => Ok(t),
            Ok(Ok(_)) => Err("could not read PDF: the PDF contains no extractable text".into()),
            Ok(Err(e)) => Err(format!("could not read PDF: {e}")),
            Err(_) => Err("could not read PDF: the PDF parser crashed on this file".into()),
        };
    }
    let label = ext.to_uppercase();
    match crate::office::extract(ext, bytes) {
        Ok(t) if !t.trim().is_empty() => Ok(t),
        Ok(_) => Err(format!("could not read {label}: no text found")),
        Err(e) => Err(format!("could not read {label}: {e}")),
    }
}

/// Classifies a file by name and content: images (no text), PDFs and Office documents (extracted
/// text), UTF-8 or known text/code files. Other binary files are rejected.
pub async fn extract(name: &str, bytes: &[u8]) -> ApiResult<Extracted> {
    let ext = ext_of(name);
    if IMAGE_EXTS.contains(&ext.as_str()) {
        return Ok(Extracted { kind: "image", mime: image_mime(&ext).into(), text: None });
    }
    if DOC_EXTS.contains(&ext.as_str()) {
        let (data, e) = (bytes.to_vec(), ext.clone());
        let text = tokio::task::spawn_blocking(move || document_text(&e, &data))
            .await
            .unwrap_or_else(|_| Err(format!("could not read {}: the parser crashed on this file", ext.to_uppercase())));
        let code = if ext == "pdf" { "pdf_unreadable" } else { "document_unreadable" };
        let text = text.map_err(|m| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, code, m))?;
        let kind = if ext == "pdf" { "pdf" } else { "document" };
        return Ok(Extracted { kind, mime: document_mime(&ext).into(), text: Some(text) });
    }
    let text = match String::from_utf8(bytes.to_vec()) {
        Ok(t) => t,
        Err(_) if TEXT_EXTS.contains(&ext.as_str()) => String::from_utf8_lossy(bytes).into_owned(),
        Err(_) => {
            return Err(ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "unsupported_file",
                format!("{name}: only images, PDFs, Office documents (docx, pptx, xlsx) and text files can be attached"),
            ))
        }
    };
    Ok(Extracted { kind: "text", mime: "text/plain; charset=utf-8".into(), text: Some(text) })
}

/// Text of a PDF, Office document or text/code file (images and binaries are rejected).
pub async fn extract_text(name: &str, bytes: &[u8]) -> ApiResult<String> {
    match extract(name, bytes).await?.text {
        Some(t) => Ok(t),
        None => Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_file",
            format!("{name}: only PDFs, Office documents (docx, pptx, xlsx) and text files are supported"),
        )),
    }
}

async fn store(s: &AppState, name: &str, bytes: Vec<u8>) -> ApiResult<UploadResp> {
    if bytes.len() > MAX_BYTES {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "attachments are limited to 50 MB"));
    }
    let name = sanitize_name(name);
    let Extracted { kind, mime, text } = extract(&name, &bytes).await?;

    let id = new_id();
    let dir = s.attachments_dir().join(&id);
    tokio::fs::create_dir_all(&dir).await?;
    tokio::fs::write(dir.join(&name), &bytes).await?;
    let (chars, truncated) = match text {
        Some(t) => {
            let (t, chars, truncated) = truncate_chars(t);
            tokio::fs::write(dir.join("extracted.txt"), t).await?;
            (chars, truncated)
        }
        None => (0, false),
    };
    let meta = Meta { id: id.clone(), kind: kind.into(), name: name.clone(), mime, chars, truncated };
    tokio::fs::write(dir.join("meta.json"), serde_json::to_vec(&meta)?).await?;
    Ok(UploadResp { id, kind: kind.into(), name, chars, truncated })
}

pub async fn upload(State(s): State<Shared>, mut mp: Multipart) -> ApiResult<Json<UploadResp>> {
    while let Some(field) = mp.next_field().await.map_err(|e| ApiError::bad_request("bad_multipart", e.to_string()))? {
        if field.name() != Some("file") {
            continue;
        }
        let name = field.file_name().unwrap_or("file").to_string();
        let bytes = field.bytes().await.map_err(|e| ApiError::bad_request("bad_multipart", e.to_string()))?;
        return Ok(Json(store(&s, &name, bytes.to_vec()).await?));
    }
    Err(ApiError::bad_request("missing_file", "multipart field 'file' is required"))
}

#[derive(Deserialize)]
pub struct FromPathReq {
    path: String,
}

pub async fn from_path(State(s): State<Shared>, Json(req): Json<FromPathReq>) -> ApiResult<Json<UploadResp>> {
    let path = PathBuf::from(&req.path);
    let meta = tokio::fs::metadata(&path).await.map_err(|_| ApiError::not_found("file"))?;
    if !meta.is_file() {
        return Err(ApiError::bad_request("not_a_file", "path is not a file"));
    }
    if meta.len() as usize > MAX_BYTES {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "attachments are limited to 50 MB"));
    }
    let bytes = tokio::fs::read(&path).await?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
    Ok(Json(store(&s, &name, bytes).await?))
}

pub async fn load(s: &AppState, id: &str) -> ApiResult<Attachment> {
    if uuid::Uuid::parse_str(id).is_err() {
        return Err(ApiError::not_found("attachment"));
    }
    let dir = s.attachments_dir().join(id);
    let bytes = tokio::fs::read(dir.join("meta.json")).await.map_err(|_| ApiError::not_found("attachment"))?;
    let meta: Meta = serde_json::from_slice(&bytes)?;
    Ok(Attachment { id: meta.id, kind: meta.kind, name: meta.name, mime: meta.mime, dir })
}

pub async fn content(State(s): State<Shared>, UrlPath(id): UrlPath<String>) -> ApiResult<Response> {
    let a = load(&s, &id).await?;
    let bytes = tokio::fs::read(a.dir.join(&a.name)).await?;
    Ok(([(header::CONTENT_TYPE, a.mime)], bytes).into_response())
}

/// Builds OpenAI user content: text/PDF attachments are prepended as `<file>` blocks; images become
/// `image_url` parts when the model supports vision (otherwise a placeholder note).
pub async fn build_user_content(s: &AppState, text: &str, refs: &[AttachmentRef], vision: bool) -> ApiResult<Value> {
    let mut prefix = String::new();
    let mut images = Vec::new();
    for r in refs {
        let a = match load(s, &r.id).await {
            Ok(a) => a,
            Err(_) => {
                prefix.push_str(&format!("[attachment {} is no longer available]\n\n", r.name));
                continue;
            }
        };
        match a.kind.as_str() {
            "image" if vision => images.push(json!({ "type": "image_url", "image_url": { "url": a.data_url().await? } })),
            "image" => prefix.push_str(&format!("[image {} omitted: model does not support images]\n\n", a.name)),
            _ => prefix.push_str(&format!("<file name=\"{}\">\n{}\n</file>\n\n", a.name, a.text().await?)),
        }
    }
    let full = format!("{prefix}{text}");
    if images.is_empty() {
        return Ok(Value::String(full));
    }
    let mut parts = vec![json!({ "type": "text", "text": full })];
    parts.extend(images);
    Ok(Value::Array(parts))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncates_at_char_limit() {
        let (t, n, tr) = truncate_chars("é".repeat(MAX_CHARS + 5));
        assert_eq!((t.chars().count(), n, tr), (MAX_CHARS, MAX_CHARS, true));
        let (_, n, tr) = truncate_chars("abc".into());
        assert_eq!((n, tr), (3, false));
    }

    #[test]
    fn sanitizes_names() {
        assert_eq!(sanitize_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_name("meta.json"), "file_meta.json");
    }
}
