//! GGUF file grouping: shards, quant detection, mmproj selection.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::Regex;

use super::{Fit, RemoteFile, Variant};

static SHARD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-(\d{5})-of-(\d{5})\.gguf$").unwrap());
static QUANT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(IQ\d_[A-Z0-9_]+|Q\d_K(_[SML]|_XL)?|Q\d_\d|Q\d_K_XL|BF16|F16|F32|MXFP4)").unwrap()
});
/// GGUFs that ship next to a model but are not one: speculative-decoding drafters (MTP heads,
/// EAGLE-3, DSpark/DFlash) by file or folder name, and importance matrices.
static AUXILIARY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|/)(?:mtp|eagle\d*|dspark|dflash|draft(?:er)?)(?:[-_./]|$)|imatrix").unwrap());

/// A file listed by a repository tree API.
#[derive(Debug, Clone)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub sha256: Option<String>,
}

pub fn parse_quant(name: &str) -> Option<String> {
    QUANT_RE.find_iter(name).last().map(|m| m.as_str().to_uppercase())
}

fn is_mmproj(path: &str) -> bool {
    basename(path).to_lowercase().contains("mmproj")
}

fn is_auxiliary(path: &str) -> bool {
    AUXILIARY_RE.is_match(path)
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub struct Grouped {
    pub variants: Vec<Variant>,
    pub mmproj: Option<RemoteFile>,
}

/// Groups GGUF files into variants. `url_for` maps a repo path to its download URL.
/// Returned variants have `fit = Fits`; callers compute the real fit.
pub fn group_variants(files: &[FileEntry], url_for: impl Fn(&str) -> String) -> Grouped {
    let to_remote = |f: &FileEntry| RemoteFile {
        path: f.path.clone(),
        url: url_for(&f.path),
        size: f.size,
        sha256: f.sha256.clone(),
    };

    let ggufs: Vec<&FileEntry> = files.iter().filter(|f| f.path.to_lowercase().ends_with(".gguf")).collect();

    let mmprojs: Vec<&FileEntry> = ggufs.iter().copied().filter(|f| is_mmproj(&f.path)).collect();
    let mmproj = mmprojs
        .iter()
        .find(|f| basename(&f.path).contains("f16") || basename(&f.path).contains("F16"))
        .or_else(|| mmprojs.first())
        .map(|f| to_remote(f));

    // key -> (shard index, file)
    let mut groups: BTreeMap<String, Vec<(u32, &FileEntry)>> = BTreeMap::new();
    for f in ggufs.iter().copied().filter(|f| !is_mmproj(&f.path) && !is_auxiliary(&f.path)) {
        let (stem, idx) = match SHARD_RE.captures(&f.path) {
            Some(c) => {
                let idx: u32 = c[1].parse().unwrap_or(1);
                (f.path[..c.get(0).unwrap().start()].to_string(), idx)
            }
            None => (f.path[..f.path.len() - ".gguf".len()].to_string(), 1),
        };
        groups.entry(stem).or_default().push((idx, f));
    }

    let mut variants: Vec<Variant> = groups
        .into_iter()
        .map(|(key, mut files)| {
            files.sort_by_key(|(i, _)| *i);
            let files: Vec<RemoteFile> = files.into_iter().map(|(_, f)| to_remote(f)).collect();
            let size_bytes = files.iter().map(|f| f.size).sum();
            Variant {
                quant: parse_quant(&key),
                key,
                files,
                size_bytes,
                required_bytes: 0,
                mmproj: mmproj.clone(),
                fit: Fit::Fits,
                params: None,
                est_tps: None,
            }
        })
        .collect();
    variants.sort_by_key(|v| v.size_bytes);
    Grouped { variants, mmproj }
}

/// Directory-safe form of a variant key (keys may contain folder separators).
pub fn dir_name(key: &str) -> String {
    key.chars()
        .map(|c| if c == '/' || c == '\\' || c == ':' { '_' } else { c })
        .collect::<String>()
        .trim_start_matches('.')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fe(path: &str, size: u64) -> FileEntry {
        FileEntry { path: path.into(), size, sha256: None }
    }

    #[test]
    fn groups_shards_quants_and_mmproj() {
        let files = vec![
            fe("BF16/Qwen3.8-27B-BF16-00002-of-00002.gguf", 20),
            fe("BF16/Qwen3.8-27B-BF16-00001-of-00002.gguf", 30),
            fe("Qwen3-4B-Q4_K_M.gguf", 10),
            fe("mmproj-SmolVLM-256M-Instruct-f16.gguf", 1),
            fe("mmproj-SmolVLM-256M-Instruct-Q8_0.gguf", 1),
            fe("README.md", 1),
        ];
        let g = group_variants(&files, |p| format!("https://x/{p}"));
        assert_eq!(g.variants.len(), 2);
        let q4 = &g.variants[0];
        assert_eq!(q4.quant.as_deref(), Some("Q4_K_M"));
        assert_eq!(q4.key, "Qwen3-4B-Q4_K_M");
        let bf = &g.variants[1];
        assert_eq!(bf.quant.as_deref(), Some("BF16"));
        assert_eq!(bf.files.len(), 2);
        assert!(bf.files[0].path.ends_with("00001-of-00002.gguf"));
        assert!(bf.files[1].path.ends_with("00002-of-00002.gguf"));
        assert_eq!(bf.size_bytes, 50);
        assert_eq!(g.mmproj.as_ref().unwrap().path, "mmproj-SmolVLM-256M-Instruct-f16.gguf");
        assert_eq!(bf.mmproj.as_ref().unwrap().path, "mmproj-SmolVLM-256M-Instruct-f16.gguf");
    }

    #[test]
    fn drafters_and_imatrix_are_not_variants() {
        let files = vec![
            fe("MTP/mtp-Qwen3.8-Flash-Next-Q8_0.gguf", 4),
            fe("mtp-Qwen3.8-Flash-Next-Q8_0.gguf", 4),
            fe("eagle3-gpt-oss-120b-Q8_0.gguf", 1),
            fe("dspark/dspark-Inkling-2-Mini-BF16.gguf", 1),
            fe("dspark-Inkling-2-Mini-Q8_0.gguf", 1),
            fe("imatrix_unsloth.gguf", 1),
            fe("Qwen3.8-27B-MTP-Q4_K_M.gguf", 16),
            fe("UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00002.gguf", 50),
            fe("UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00002-of-00002.gguf", 50),
        ];
        let g = group_variants(&files, |p| p.to_string());
        let keys: Vec<&str> = g.variants.iter().map(|v| v.key.as_str()).collect();
        // A model file that merely has MTP layers in its name stays.
        assert_eq!(keys, ["Qwen3.8-27B-MTP-Q4_K_M", "UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL"]);
    }

    #[test]
    fn quant_parsing() {
        assert_eq!(parse_quant("Qwen3-30B-A3B-UD-Q4_K_XL").as_deref(), Some("Q4_K_XL"));
        assert_eq!(parse_quant("model-IQ4_XS").as_deref(), Some("IQ4_XS"));
        assert_eq!(parse_quant("llama-q8_0").as_deref(), Some("Q8_0"));
        assert_eq!(parse_quant("gpt-oss-20b-MXFP4").as_deref(), Some("MXFP4"));
        assert_eq!(parse_quant("Qwen3-4B"), None);
    }
}
