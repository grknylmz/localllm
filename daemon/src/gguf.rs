//! Minimal GGUF v2/v3 header reader: reads the KV section and returns a few metadata fields.

use std::io::{self, BufReader, Read};
use std::path::Path;

#[derive(Debug, Default, Clone, PartialEq)]
pub struct GgufInfo {
    pub architecture: Option<String>,
    pub name: Option<String>,
    pub context_length: Option<u64>,
    pub has_chat_template: bool,
    /// f16 KV-cache bytes per context token, from the attention shape; `None` without attention metadata.
    pub kv_bytes_per_token: Option<u64>,
    /// `<arch>.pooling_type` (1 mean, 2 cls, 3 last, 4 rank); set by converters for embedding models.
    pub pooling_type: Option<i64>,
    /// `general.type = "adapter"` (e.g. a LoRA): weights applied on top of a base model with
    /// `--lora`, not a model llama-server can load with `-m`.
    pub is_adapter: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum GgufError {
    #[error("not_gguf")]
    NotGguf,
    #[error("unsupported GGUF version {0}")]
    Version(u32),
    #[error("malformed GGUF header: {0}")]
    Malformed(&'static str),
    #[error(transparent)]
    Io(#[from] io::Error),
}

// Value types.
const T_U8: u32 = 0;
const T_I8: u32 = 1;
const T_U16: u32 = 2;
const T_I16: u32 = 3;
const T_U32: u32 = 4;
const T_I32: u32 = 5;
const T_F32: u32 = 6;
const T_BOOL: u32 = 7;
const T_STRING: u32 = 8;
const T_ARRAY: u32 = 9;
const T_U64: u32 = 10;
const T_I64: u32 = 11;
const T_F64: u32 = 12;

const MAX_STRING: u64 = 64 * 1024 * 1024;

enum Value {
    Int(i128),
    Str(String),
    Other,
}

struct Reader<R: Read> {
    r: R,
}

impl<R: Read> Reader<R> {
    fn bytes<const N: usize>(&mut self) -> io::Result<[u8; N]> {
        let mut b = [0u8; N];
        self.r.read_exact(&mut b)?;
        Ok(b)
    }
    fn u32(&mut self) -> io::Result<u32> {
        Ok(u32::from_le_bytes(self.bytes()?))
    }
    fn u64(&mut self) -> io::Result<u64> {
        Ok(u64::from_le_bytes(self.bytes()?))
    }
    fn skip(&mut self, n: u64) -> io::Result<()> {
        let copied = io::copy(&mut (&mut self.r).take(n), &mut io::sink())?;
        if copied != n {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(())
    }
    fn string(&mut self) -> Result<String, GgufError> {
        let len = self.u64()?;
        if len > MAX_STRING {
            return Err(GgufError::Malformed("string too long"));
        }
        let mut buf = vec![0u8; len as usize];
        self.r.read_exact(&mut buf)?;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    }
    fn skip_string(&mut self) -> Result<(), GgufError> {
        let len = self.u64()?;
        Ok(self.skip(len)?)
    }

    fn value(&mut self, ty: u32) -> Result<Value, GgufError> {
        Ok(match ty {
            T_U8 => Value::Int(self.bytes::<1>()?[0] as i128),
            T_I8 => Value::Int(self.bytes::<1>()?[0] as i8 as i128),
            T_U16 => Value::Int(u16::from_le_bytes(self.bytes()?) as i128),
            T_I16 => Value::Int(i16::from_le_bytes(self.bytes()?) as i128),
            T_U32 => Value::Int(self.u32()? as i128),
            T_I32 => Value::Int(i32::from_le_bytes(self.bytes()?) as i128),
            T_U64 => Value::Int(self.u64()? as i128),
            T_I64 => Value::Int(i64::from_le_bytes(self.bytes()?) as i128),
            T_F32 | T_BOOL | T_F64 => {
                self.skip(scalar_size(ty).unwrap())?;
                Value::Other
            }
            T_STRING => Value::Str(self.string()?),
            T_ARRAY => {
                self.skip_array()?;
                Value::Other
            }
            _ => return Err(GgufError::Malformed("unknown value type")),
        })
    }

    fn skip_array(&mut self) -> Result<(), GgufError> {
        let elem_ty = self.u32()?;
        let count = self.u64()?;
        if let Some(size) = scalar_size(elem_ty) {
            let total = count.checked_mul(size).ok_or(GgufError::Malformed("array too large"))?;
            return Ok(self.skip(total)?);
        }
        for _ in 0..count {
            match elem_ty {
                T_STRING => self.skip_string()?,
                T_ARRAY => self.skip_array()?,
                _ => return Err(GgufError::Malformed("unknown array element type")),
            }
        }
        Ok(())
    }

    /// Reads an integer array; non-integer arrays are skipped and yield `None`.
    fn int_array(&mut self) -> Result<Option<Vec<i128>>, GgufError> {
        let elem_ty = self.u32()?;
        let count = self.u64()?;
        if !matches!(elem_ty, T_U8 | T_I8 | T_U16 | T_I16 | T_U32 | T_I32 | T_U64 | T_I64) {
            if let Some(size) = scalar_size(elem_ty) {
                let total = count.checked_mul(size).ok_or(GgufError::Malformed("array too large"))?;
                self.skip(total)?;
            } else {
                for _ in 0..count {
                    match elem_ty {
                        T_STRING => self.skip_string()?,
                        T_ARRAY => self.skip_array()?,
                        _ => return Err(GgufError::Malformed("unknown array element type")),
                    }
                }
            }
            return Ok(None);
        }
        if count > 1 << 16 {
            return Err(GgufError::Malformed("array too large"));
        }
        let mut out = Vec::with_capacity(count as usize);
        for _ in 0..count {
            match self.value(elem_ty)? {
                Value::Int(n) => out.push(n),
                _ => return Ok(None),
            }
        }
        Ok(Some(out))
    }
}

fn scalar_size(ty: u32) -> Option<u64> {
    match ty {
        T_U8 | T_I8 | T_BOOL => Some(1),
        T_U16 | T_I16 => Some(2),
        T_U32 | T_I32 | T_F32 => Some(4),
        T_U64 | T_I64 | T_F64 => Some(8),
        _ => None,
    }
}

pub fn read_info<R: Read>(r: R) -> Result<GgufInfo, GgufError> {
    read_kvs(r, false)
}

/// Reads what a header prefix holds (e.g. the first megabytes of a remote file): KVs cut off by
/// the end of `buf` are skipped. Converters write `general.*` and architecture fields (context
/// length, attention shape) before the large tokenizer arrays.
pub fn read_info_prefix(buf: &[u8]) -> Result<GgufInfo, GgufError> {
    read_kvs(buf, true)
}

fn read_kvs<R: Read>(r: R, partial: bool) -> Result<GgufInfo, GgufError> {
    let mut r = Reader { r };
    let magic = r.bytes::<4>().map_err(|_| GgufError::NotGguf)?;
    if &magic != b"GGUF" {
        return Err(GgufError::NotGguf);
    }
    let version = r.u32()?;
    if !(2..=3).contains(&version) {
        return Err(GgufError::Version(version));
    }
    let _tensor_count = r.u64()?;
    let kv_count = r.u64()?;

    let mut info = GgufInfo::default();
    let mut ctx_by_key: Vec<(String, u64)> = Vec::new();
    // `<arch>.<field>` integers needed for the KV-cache shape.
    let mut ints: Vec<(String, i128)> = Vec::new();
    let mut kv_heads_by_layer: Vec<(String, Vec<i128>)> = Vec::new();
    for _ in 0..kv_count {
        match read_kv(&mut r, &mut info, &mut ctx_by_key, &mut ints, &mut kv_heads_by_layer) {
            Ok(()) => {}
            Err(GgufError::Io(e)) if partial && e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e),
        }
    }
    info.context_length = match &info.architecture {
        Some(arch) => ctx_by_key.iter().find(|(a, _)| a == arch).map(|(_, n)| *n),
        None => None,
    }
    .or_else(|| ctx_by_key.first().map(|(_, n)| *n));
    if let Some(arch) = &info.architecture {
        let get = |field: &str| {
            let key = format!("{arch}.{field}");
            ints.iter().find(|(k, _)| *k == key).map(|(_, n)| *n).filter(|n| *n > 0)
        };
        let layers = get("block_count");
        let heads = get("attention.head_count");
        let key_len = get("attention.key_length").or_else(|| Some(get("embedding_length")? / heads?));
        let value_len = get("attention.value_length").or(key_len);
        let kv_head_sum = match kv_heads_by_layer.iter().find(|(k, _)| *k == format!("{arch}.attention.head_count_kv")) {
            Some((_, per_layer)) => Some(per_layer.iter().filter(|n| **n > 0).sum::<i128>()),
            None => get("attention.head_count_kv").or(heads).zip(layers).map(|(h, l)| h * l),
        };
        info.kv_bytes_per_token = kv_head_sum
            .zip(key_len.zip(value_len))
            .map(|(h, (k, v))| (h * (k + v) * 2) as u64)
            .filter(|b| *b > 0);
    }
    Ok(info)
}

fn read_kv<R: Read>(
    r: &mut Reader<R>,
    info: &mut GgufInfo,
    ctx_by_key: &mut Vec<(String, u64)>,
    ints: &mut Vec<(String, i128)>,
    kv_heads_by_layer: &mut Vec<(String, Vec<i128>)>,
) -> Result<(), GgufError> {
    let key = r.string()?;
    let ty = r.u32()?;
    if ty == T_ARRAY && key.ends_with(".attention.head_count_kv") {
        if let Some(a) = r.int_array()? {
            kv_heads_by_layer.push((key, a));
        }
        return Ok(());
    }
    let value = r.value(ty)?;
    match (key.as_str(), value) {
        ("general.architecture", Value::Str(s)) => info.architecture = Some(s),
        ("general.name", Value::Str(s)) => info.name = Some(s),
        ("general.type", Value::Str(s)) => info.is_adapter |= s == "adapter",
        ("adapter.type", _) => info.is_adapter = true,
        ("tokenizer.chat_template", _) => info.has_chat_template = true,
        (k, Value::Int(n)) if k.ends_with(".pooling_type") => info.pooling_type = Some(n as i64),
        (k, Value::Int(n)) if k.ends_with(".context_length") && n >= 0 => {
            ctx_by_key.push((k.trim_end_matches(".context_length").to_string(), n as u64));
        }
        (k, Value::Int(n)) if KV_FIELDS.iter().any(|f| k.ends_with(f)) => ints.push((key, n)),
        _ => {}
    }
    Ok(())
}

const KV_FIELDS: [&str; 6] = [
    ".block_count",
    ".embedding_length",
    ".attention.head_count",
    ".attention.head_count_kv",
    ".attention.key_length",
    ".attention.value_length",
];

pub fn read_file(path: &Path) -> Result<GgufInfo, GgufError> {
    let f = std::fs::File::open(path)?;
    read_info(BufReader::with_capacity(1 << 20, f))
}

/// User-facing reason an adapter GGUF cannot be used as a model.
pub const ADAPTER_MESSAGE: &str = "This file is a LoRA adapter, not a model. Adapters only modify a base model \
     and cannot be loaded on their own; download the base model (or a merged GGUF) instead.";

/// Whether the GGUF at `path` is an adapter, from the first KVs of its header (`general.*` keys
/// come first, so a short prefix suffices). Unreadable files are not adapters.
pub fn is_adapter_file(path: &Path) -> bool {
    let Ok(f) = std::fs::File::open(path) else { return false };
    let mut buf = Vec::with_capacity(64 * 1024);
    if f.take(64 * 1024).read_to_end(&mut buf).is_err() {
        return false;
    }
    read_info_prefix(&buf).is_ok_and(|i| i.is_adapter)
}

/// Encoder-only architectures llama.cpp runs as embedding models.
const EMBEDDING_ARCHS: [&str; 8] =
    ["bert", "nomic-bert", "nomic-bert-moe", "jina-bert-v2", "jina-bert-v3", "xlm-roberta", "modern-bert", "gemma-embedding"];

/// Whether a GGUF is an embedding model: pooled output declared, an encoder architecture, or "embed"
/// in the model name / repo (`hints`).
pub fn is_embedding_model(info: &GgufInfo, hints: &[&str]) -> bool {
    if info.pooling_type.is_some_and(|p| (1..=3).contains(&p)) {
        return true;
    }
    if info.architecture.as_deref().is_some_and(|a| EMBEDDING_ARCHS.contains(&a)) {
        return true;
    }
    info.name.iter().map(String::as_str).chain(hints.iter().copied()).any(|h| h.to_lowercase().contains("embed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_str(buf: &mut Vec<u8>, s: &str) {
        buf.extend((s.len() as u64).to_le_bytes());
        buf.extend(s.as_bytes());
    }

    #[test]
    fn reads_header_kvs() {
        let mut b = Vec::new();
        b.extend(b"GGUF");
        b.extend(3u32.to_le_bytes());
        b.extend(0u64.to_le_bytes()); // tensors
        b.extend(3u64.to_le_bytes()); // kvs
        push_str(&mut b, "general.architecture");
        b.extend(T_STRING.to_le_bytes());
        push_str(&mut b, "qwen3");
        // nested array of string arrays, skipped
        push_str(&mut b, "tokenizer.ggml.merges");
        b.extend(T_ARRAY.to_le_bytes());
        b.extend(T_ARRAY.to_le_bytes());
        b.extend(1u64.to_le_bytes());
        b.extend(T_STRING.to_le_bytes());
        b.extend(2u64.to_le_bytes());
        push_str(&mut b, "a b");
        push_str(&mut b, "c d");
        push_str(&mut b, "qwen3.context_length");
        b.extend(T_U32.to_le_bytes());
        b.extend(40960u32.to_le_bytes());

        let info = read_info(&b[..]).unwrap();
        assert_eq!(info.architecture.as_deref(), Some("qwen3"));
        assert_eq!(info.context_length, Some(40960));
        assert!(!info.has_chat_template);
    }

    fn header(kvs: u64) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend(b"GGUF");
        b.extend(3u32.to_le_bytes());
        b.extend(0u64.to_le_bytes());
        b.extend(kvs.to_le_bytes());
        push_str(&mut b, "general.architecture");
        b.extend(T_STRING.to_le_bytes());
        push_str(&mut b, "qwen3");
        b
    }

    fn push_u32(b: &mut Vec<u8>, key: &str, v: u32) {
        push_str(b, key);
        b.extend(T_U32.to_le_bytes());
        b.extend(v.to_le_bytes());
    }

    #[test]
    fn kv_bytes_per_token_from_attention_shape() {
        // Qwen3-0.6B: 28 layers × 8 KV heads × (128 + 128) × 2 bytes = 114,688 B/token
        // (448 MiB at 4096 ctx, matching llama.cpp's KV buffer).
        let mut b = header(6);
        push_u32(&mut b, "qwen3.block_count", 28);
        push_u32(&mut b, "qwen3.attention.head_count", 16);
        push_u32(&mut b, "qwen3.attention.head_count_kv", 8);
        push_u32(&mut b, "qwen3.attention.key_length", 128);
        push_u32(&mut b, "qwen3.attention.value_length", 128);
        let info = read_info(&b[..]).unwrap();
        assert_eq!(info.kv_bytes_per_token, Some(114_688));
        assert_eq!(info.kv_bytes_per_token.unwrap() * 4096, 448 * 1024 * 1024);
    }

    #[test]
    fn kv_per_layer_heads_and_derived_head_dim() {
        // Per-layer KV heads [4, 0, 4] (one attention-free layer), head dim = 512 / 8 = 64.
        let mut b = header(5);
        push_u32(&mut b, "qwen3.block_count", 3);
        push_u32(&mut b, "qwen3.embedding_length", 512);
        push_u32(&mut b, "qwen3.attention.head_count", 8);
        push_str(&mut b, "qwen3.attention.head_count_kv");
        b.extend(T_ARRAY.to_le_bytes());
        b.extend(T_U32.to_le_bytes());
        b.extend(3u64.to_le_bytes());
        for n in [4u32, 0, 4] {
            b.extend(n.to_le_bytes());
        }
        let info = read_info(&b[..]).unwrap();
        assert_eq!(info.kv_bytes_per_token, Some(8 * (64 + 64) * 2));
    }

    #[test]
    fn detects_embedding_models() {
        let mut b = header(2);
        push_str(&mut b, "qwen3.pooling_type");
        b.extend(T_U32.to_le_bytes());
        b.extend(3u32.to_le_bytes());
        let info = read_info(&b[..]).unwrap();
        assert_eq!(info.pooling_type, Some(3));
        assert!(is_embedding_model(&info, &[]));

        let chat = read_info(&header(1)[..]).unwrap();
        assert!(!is_embedding_model(&chat, &["Qwen/Qwen3-8B-GGUF"]));
        assert!(is_embedding_model(&chat, &["Qwen/Qwen3-Embedding-0.6B-GGUF"]));
        let bert = GgufInfo { architecture: Some("nomic-bert".into()), ..Default::default() };
        assert!(is_embedding_model(&bert, &[]));
    }

    #[test]
    fn prefix_reads_fields_before_the_cut() {
        // Context length first, then a tokenizer array the prefix cuts off mid-way.
        let mut b = header(3);
        push_u32(&mut b, "qwen3.context_length", 262_144);
        push_str(&mut b, "tokenizer.ggml.tokens");
        b.extend(T_ARRAY.to_le_bytes());
        b.extend(T_STRING.to_le_bytes());
        b.extend(1000u64.to_le_bytes());
        push_str(&mut b, "token");
        let info = read_info_prefix(&b).unwrap();
        assert_eq!((info.architecture.as_deref(), info.context_length), (Some("qwen3"), Some(262_144)));
        assert!(matches!(read_info(&b[..]), Err(GgufError::Io(_))), "a full read still requires the whole header");
    }

    #[test]
    fn detects_lora_adapters() {
        // An adapter carries `general.type`/`adapter.*` and no hyperparameters such as context length.
        let mut b = header(3);
        push_str(&mut b, "general.type");
        b.extend(T_STRING.to_le_bytes());
        push_str(&mut b, "adapter");
        push_str(&mut b, "adapter.type");
        b.extend(T_STRING.to_le_bytes());
        push_str(&mut b, "lora");
        let info = read_info(&b[..]).unwrap();
        assert!(info.is_adapter);
        assert_eq!(info.context_length, None);

        let mut m = header(2);
        push_str(&mut m, "general.type");
        m.extend(T_STRING.to_le_bytes());
        push_str(&mut m, "model");
        assert!(!read_info(&m[..]).unwrap().is_adapter);
    }

    #[test]
    fn rejects_bad_magic() {
        let err = read_info(&b"GGML\x03\0\0\0"[..]).unwrap_err();
        assert!(matches!(err, GgufError::NotGguf));
        assert_eq!(err.to_string(), "not_gguf");
    }
}
