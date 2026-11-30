//! Model stores of other LLM apps: the Hugging Face hub cache, Ollama and LM Studio.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::{aggregate, dir_size, file_len, found, human, is_dir, read_dir_paths, remove_path, CleanupItem, ItemKind, Target};
use crate::models::ModelRow;

/// Everything found in the stores under `home` (and the stores' environment overrides).
pub(super) fn scan(home: &Path, models: &[ModelRow]) -> Vec<(CleanupItem, Target)> {
    let mut out = Vec::new();
    if let Ok(root) = hf_root(home).canonicalize() {
        out.extend(scan_hf(&root, models));
    }
    if let Ok(root) = ollama_root(home).canonicalize() {
        out.extend(scan_ollama(&root, models));
    }
    for root in [home.join(".lmstudio/models"), home.join(".cache/lm-studio/models")] {
        if let Ok(root) = root.canonicalize() {
            out.extend(scan_lmstudio(&root, models));
        }
    }
    out
}

// ---- Hugging Face ----

fn hf_root(home: &Path) -> PathBuf {
    if let Some(p) = std::env::var_os("HF_HUB_CACHE") {
        return PathBuf::from(p);
    }
    if let Some(p) = std::env::var_os("HF_HOME") {
        return PathBuf::from(p).join("hub");
    }
    home.join(".cache/huggingface/hub")
}

/// A repo's `blobs/`: bytes of its own files plus the canonical targets (and sizes) of its
/// symlinks into the shared blob store.
struct RepoBlobs {
    own_bytes: u64,
    targets: Vec<(PathBuf, u64)>,
}

fn repo_blobs(repo: &Path) -> RepoBlobs {
    let mut own_bytes = 0;
    let mut targets: Vec<(PathBuf, u64)> = Vec::new();
    for p in read_dir_paths(&repo.join("blobs")) {
        let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
        if meta.file_type().is_symlink() {
            if let Ok(t) = p.canonicalize() {
                if !targets.iter().any(|(x, _)| *x == t) {
                    let len = file_len(&t);
                    targets.push((t, len));
                }
            }
        } else if meta.is_file() {
            own_bytes += meta.len();
        }
    }
    RepoBlobs { own_bytes, targets }
}

fn hf_repos(root: &Path) -> Vec<PathBuf> {
    let mut repos: Vec<PathBuf> = read_dir_paths(root)
        .into_iter()
        .filter(|p| is_dir(p))
        .filter(|p| p.file_name().is_some_and(|n| {
            let n = n.to_string_lossy();
            n.starts_with("models--") || n.starts_with("datasets--")
        }))
        .collect();
    repos.sort();
    repos
}

/// `models--org--name` → (`org/name`, is dataset).
fn hf_label(repo: &Path) -> (String, bool) {
    let name = repo.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (rest, dataset) = match name.strip_prefix("datasets--") {
        Some(r) => (r.to_string(), true),
        None => (name.strip_prefix("models--").unwrap_or(&name).to_string(), false),
    };
    (rest.replace("--", "/"), dataset)
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for p in read_dir_paths(&d) {
            match std::fs::symlink_metadata(&p) {
                Ok(m) if m.is_dir() => stack.push(p),
                Ok(m) if m.is_file() => out.push(p),
                _ => {}
            }
        }
    }
    out.sort();
    out
}

/// `root` must be canonical.
fn scan_hf(root: &Path, models: &[ModelRow]) -> Vec<(CleanupItem, Target)> {
    let repos = hf_repos(root);
    let blobs: Vec<RepoBlobs> = repos.iter().map(|r| repo_blobs(r)).collect();
    let mut refcount: HashMap<&Path, usize> = HashMap::new();
    for b in &blobs {
        for (t, _) in &b.targets {
            *refcount.entry(t.as_path()).or_default() += 1;
        }
    }
    let mut out = Vec::new();
    for (repo, b) in repos.iter().zip(&blobs) {
        let bytes = b.own_bytes + b.targets.iter().map(|(_, n)| n).sum::<u64>();
        let shared: u64 = b.targets.iter().filter(|(t, _)| refcount[t.as_path()] > 1).map(|(_, n)| n).sum();
        let (label, dataset) = hf_label(repo);
        let mut detail = Vec::new();
        if dataset {
            detail.push("dataset".to_string());
        }
        if shared > 0 {
            detail.push(format!("shares {} with other repos", human(shared)));
        }
        let duplicate_of = (!dataset)
            .then(|| models.iter().find(|m| m.source == "hf" && m.repo.eq_ignore_ascii_case(&label)))
            .flatten()
            .map(|m| m.id.clone());
        let (mut item, target) = found(ItemKind::HfRepo, label, repo, root, vec![repo.clone()], Some(bytes));
        item.detail = (!detail.is_empty()).then(|| detail.join(" · "));
        item.duplicate_of = duplicate_of;
        out.push((item, target));
    }
    let referenced: HashSet<&Path> = refcount.keys().copied().collect();
    let orphans: Vec<PathBuf> =
        files_under(&root.join("blobs")).into_iter().filter(|p| !referenced.contains(p.as_path())).collect();
    out.extend(aggregate(ItemKind::HfOrphanBlobs, "Unreferenced Hugging Face blobs", root, orphans, "blob"));
    if let Some(parent) = root.parent() {
        let xet = parent.join("xet");
        if is_dir(&xet) {
            out.push(found(ItemKind::HfXetCache, "Hugging Face xet cache", &xet, parent, vec![xet.clone()], Some(dir_size(&xet))));
        }
    }
    out
}

/// Deletes a repo and the shared blobs no other repo links to. `root` must be canonical.
pub(super) fn delete_hf_repo(root: &Path, repo: &Path) -> std::io::Result<u64> {
    let own = repo_blobs(repo);
    let mut freed = remove_path(repo)?;
    let still: HashSet<PathBuf> =
        hf_repos(root).iter().flat_map(|r| repo_blobs(r).targets.into_iter().map(|(t, _)| t)).collect();
    for (t, _) in own.targets {
        if !still.contains(&t) && t.starts_with(root) {
            freed += remove_path(&t)?;
        }
    }
    Ok(freed)
}

// ---- Ollama ----

fn ollama_root(home: &Path) -> PathBuf {
    std::env::var_os("OLLAMA_MODELS").map(PathBuf::from).unwrap_or_else(|| home.join(".ollama/models"))
}

fn ollama_manifests(root: &Path) -> Vec<PathBuf> {
    ["manifests", "manifests-v2"].iter().flat_map(|d| files_under(&root.join(d))).collect()
}

/// Config and layer digests of a manifest (`sha256:<hex>`); `None` if it is not one.
fn manifest_digests(p: &Path) -> Option<Vec<String>> {
    let v: serde_json::Value = serde_json::from_slice(&std::fs::read(p).ok()?).ok()?;
    let mut out = vec![v.get("config")?.get("digest")?.as_str()?.to_string()];
    for l in v.get("layers")?.as_array()? {
        out.push(l.get("digest")?.as_str()?.to_string());
    }
    Some(out)
}

/// `blobs/sha256-<hex>`; `None` for digests that are not plain `algo:hex`.
fn blob_path(root: &Path, digest: &str) -> Option<PathBuf> {
    let (algo, hex) = digest.split_once(':')?;
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric());
    (ok(algo) && ok(hex)).then(|| root.join("blobs").join(format!("{algo}-{hex}")))
}

/// `(<ns/>name, tag)` from `…/<ns>/<name>/<tag>`; the `library` namespace is left out.
fn ollama_name(manifest: &Path) -> Option<(String, String)> {
    let tag = manifest.file_name()?.to_string_lossy().into_owned();
    let name_dir = manifest.parent()?;
    let name = name_dir.file_name()?.to_string_lossy().into_owned();
    let ns = name_dir.parent()?.file_name()?.to_string_lossy().into_owned();
    Some((if ns == "library" { name } else { format!("{ns}/{name}") }, tag))
}

fn scan_ollama(root: &Path, models: &[ModelRow]) -> Vec<(CleanupItem, Target)> {
    let manifests: Vec<(PathBuf, Vec<String>)> =
        ollama_manifests(root).into_iter().filter_map(|p| manifest_digests(&p).map(|d| (p, d))).collect();
    let mut refcount: HashMap<&str, usize> = HashMap::new();
    for (_, digests) in &manifests {
        for d in digests.iter().collect::<HashSet<_>>() {
            *refcount.entry(d.as_str()).or_default() += 1;
        }
    }
    let mut out = Vec::new();
    for (p, digests) in &manifests {
        let Some((name, tag)) = ollama_name(p) else { continue };
        let unique: HashSet<&String> = digests.iter().collect();
        let size = |d: &&String| blob_path(root, d).map_or(0, |b| file_len(&b));
        let bytes: u64 = unique.iter().map(size).sum();
        let shared: u64 = unique.iter().filter(|d| refcount[d.as_str()] > 1).map(size).sum();
        let duplicate_of = models
            .iter()
            .find(|m| m.source == "ollama" && m.repo.strip_prefix("library/").unwrap_or(&m.repo) == name && m.variant == tag)
            .map(|m| m.id.clone());
        let (mut item, target) = found(ItemKind::OllamaModel, format!("{name}:{tag}"), p, root, vec![p.clone()], Some(bytes));
        item.detail = (shared > 0).then(|| format!("shares {} with other models", human(shared)));
        item.duplicate_of = duplicate_of;
        out.push((item, target));
    }
    out
}

/// Deletes a manifest and the blobs no remaining manifest references. `root` must be canonical.
pub(super) fn delete_ollama_manifest(root: &Path, manifest: &Path) -> std::io::Result<u64> {
    let digests = manifest_digests(manifest).unwrap_or_default();
    let mut freed = remove_path(manifest)?;
    let still: HashSet<String> = ollama_manifests(root).iter().filter_map(|p| manifest_digests(p)).flatten().collect();
    for d in digests {
        if still.contains(&d) {
            continue;
        }
        if let Some(b) = blob_path(root, &d) {
            freed += remove_path(&b)?;
        }
    }
    Ok(freed)
}

// ---- LM Studio ----

fn scan_lmstudio(root: &Path, models: &[ModelRow]) -> Vec<(CleanupItem, Target)> {
    let mut out = Vec::new();
    let mut publishers = read_dir_paths(root);
    publishers.sort();
    for publisher in publishers.into_iter().filter(|p| is_dir(p)) {
        let mut repos = read_dir_paths(&publisher);
        repos.sort();
        for repo in repos.into_iter().filter(|p| is_dir(p)) {
            let label = format!(
                "{}/{}",
                publisher.file_name().unwrap_or_default().to_string_lossy(),
                repo.file_name().unwrap_or_default().to_string_lossy()
            );
            let duplicate_of =
                models.iter().find(|m| m.source == "hf" && m.repo.eq_ignore_ascii_case(&label)).map(|m| m.id.clone());
            let (mut item, target) = found(ItemKind::LmstudioModel, label, &repo, root, vec![repo.clone()], Some(dir_size(&repo)));
            item.duplicate_of = duplicate_of;
            out.push((item, target));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cleanup::temp_dir;

    fn write(p: &Path, bytes: usize) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![1u8; bytes]).unwrap();
    }

    fn model(source: &str, repo: &str, variant: &str) -> ModelRow {
        ModelRow {
            id: format!("id-{repo}"),
            source: source.into(),
            repo: repo.into(),
            variant: variant.into(),
            display_name: repo.into(),
            primary_path: String::new(),
            mmproj_path: None,
            size_bytes: 0,
            quant: None,
            arch: None,
            ctx_max: None,
            has_vision: false,
            load_ctx: 0,
            load_ngl: 0,
            added_at: String::new(),
            format: "gguf".into(),
            is_embedding: false,
            last_used_at: None,
        }
    }

    #[test]
    fn hf_repos_share_blobs_and_delete_keeps_shared() {
        let root = temp_dir("hf");
        let shared = root.join("blobs/aa/shared");
        let unique = root.join("blobs/bb/unique-a");
        write(&shared, 100);
        write(&unique, 50);
        write(&root.join("blobs/cc/orphan"), 30);
        let a = root.join("models--a--x");
        let b = root.join("models--b--y");
        std::fs::create_dir_all(a.join("blobs")).unwrap();
        std::fs::create_dir_all(b.join("blobs")).unwrap();
        std::os::unix::fs::symlink(&shared, a.join("blobs/s1")).unwrap();
        std::os::unix::fs::symlink(&unique, a.join("blobs/u1")).unwrap();
        std::os::unix::fs::symlink(&shared, b.join("blobs/s1")).unwrap();
        write(&b.join("blobs/own"), 20);

        let items = scan_hf(&root, &[model("hf", "A/X", "q")]);
        let get = |label: &str| items.iter().find(|(i, _)| i.label == label).unwrap();
        let (ia, ta) = get("a/x");
        assert_eq!(ia.bytes, Some(150));
        assert_eq!(ia.duplicate_of.as_deref(), Some("id-A/X"));
        assert!(ia.detail.as_deref().unwrap().starts_with("shares"));
        assert_eq!(get("b/y").0.bytes, Some(120));
        let (orphans, _) = items.iter().find(|(i, _)| i.kind == ItemKind::HfOrphanBlobs).unwrap();
        assert_eq!(orphans.bytes.map(|b| b > 0), Some(true));
        assert_eq!(orphans.detail.as_deref(), Some("1 blob"));

        delete_hf_repo(&root, &ta.paths[0]).unwrap();
        assert!(!a.exists());
        assert!(shared.exists());
        assert!(!unique.exists());
        assert!(b.join("blobs/own").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ollama_delete_removes_only_unreferenced_blobs() {
        let root = temp_dir("ollama");
        let manifest = |p: &Path, layers: &[&str]| {
            let layers: Vec<_> = layers.iter().map(|d| serde_json::json!({ "digest": d })).collect();
            let v = serde_json::json!({ "config": { "digest": "sha256:cfg" }, "layers": layers });
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, v.to_string()).unwrap();
        };
        let m1 = root.join("manifests/registry.ollama.ai/library/llama3.2/3b");
        let m2 = root.join("manifests/registry.ollama.ai/someone/coder/latest");
        manifest(&m1, &["sha256:base", "sha256:only1"]);
        manifest(&m2, &["sha256:base"]);
        for d in ["cfg", "base", "only1"] {
            write(&root.join(format!("blobs/sha256-{d}")), 10);
        }
        let items = scan_ollama(&root, &[model("ollama", "llama3.2", "3b")]);
        let labels: Vec<&str> = items.iter().map(|(i, _)| i.label.as_str()).collect();
        assert_eq!(labels, vec!["llama3.2:3b", "someone/coder:latest"]);
        assert_eq!(items[0].0.bytes, Some(30));
        assert_eq!(items[0].0.duplicate_of.as_deref(), Some("id-llama3.2"));
        assert_eq!(items[1].0.duplicate_of, None);

        delete_ollama_manifest(&root, &m1).unwrap();
        assert!(!m1.exists());
        assert!(!root.join("blobs/sha256-only1").exists());
        assert!(root.join("blobs/sha256-base").exists());
        assert!(root.join("blobs/sha256-cfg").exists());
        assert_eq!(blob_path(&root, "sha256:../../etc"), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
