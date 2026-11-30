//! Lists a ModelScope repository's files over git smart HTTP (shallow fetch of HEAD).
//!
//! ModelScope's `repo/files` REST endpoint rate-limits anonymous clients aggressively, while the
//! git endpoint does not. GGUF weights are stored with git LFS, so the shallow pack only contains
//! trees, small files and LFS pointer blobs (which carry each file's sha256 and size).

use std::collections::HashMap;

use flate2::{Decompress, FlushDecompress, Status};
use sha1::{Digest, Sha1};

use super::quant::FileEntry;
use crate::error::{ApiError, ApiResult};

const BASE: &str = "https://www.modelscope.cn";
const MAX_PACK_BYTES: usize = 128 * 1024 * 1024;

type Oid = [u8; 20];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Commit,
    Tree,
    Blob,
    Tag,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Commit => "commit",
            Kind::Tree => "tree",
            Kind::Blob => "blob",
            Kind::Tag => "tag",
        }
    }
}

fn err(msg: impl Into<String>) -> ApiError {
    ApiError::upstream(format!("ModelScope git: {}", msg.into()))
}

fn pkt(line: &str) -> Vec<u8> {
    let mut v = format!("{:04x}", line.len() + 4).into_bytes();
    v.extend_from_slice(line.as_bytes());
    v
}

/// Splits pkt-lines from the start of `buf`; returns (payloads, bytes consumed) up to and including
/// the first payload for which `stop` returns true.
fn read_pkts(buf: &[u8], mut stop: impl FnMut(&[u8]) -> bool) -> ApiResult<(Vec<Vec<u8>>, usize)> {
    let mut pos = 0;
    let mut out = Vec::new();
    while pos + 4 <= buf.len() {
        let len = std::str::from_utf8(&buf[pos..pos + 4])
            .ok()
            .and_then(|h| usize::from_str_radix(h, 16).ok())
            .ok_or_else(|| err("bad pkt-line header"))?;
        if len == 0 {
            pos += 4;
            out.push(Vec::new()); // flush marker
            continue;
        }
        if len < 4 || pos + len > buf.len() {
            return Err(err("truncated pkt-line"));
        }
        let payload = buf[pos + 4..pos + len].to_vec();
        pos += len;
        let done = stop(&payload);
        out.push(payload);
        if done {
            break;
        }
    }
    Ok((out, pos))
}

fn parse_hex_oid(s: &str) -> Option<Oid> {
    let bytes = hex::decode(s.get(..40)?).ok()?;
    bytes.try_into().ok()
}

fn head_from_refs(body: &[u8]) -> ApiResult<Oid> {
    let (lines, _) = read_pkts(body, |_| false)?;
    let mut fallback = None;
    for l in lines.iter().filter(|l| !l.is_empty() && !l.starts_with(b"#")) {
        let text = String::from_utf8_lossy(l);
        let text = text.split('\0').next().unwrap_or_default().trim();
        let Some((sha, name)) = text.split_once(' ') else { continue };
        if name == "HEAD" {
            return parse_hex_oid(sha).ok_or_else(|| err("bad HEAD oid"));
        }
        if fallback.is_none() && (name == "refs/heads/master" || name == "refs/heads/main") {
            fallback = parse_hex_oid(sha);
        }
    }
    fallback.ok_or_else(|| err("repository has no HEAD"))
}

fn read_varint_size(data: &[u8], pos: &mut usize) -> ApiResult<usize> {
    let mut size = 0usize;
    let mut shift = 0;
    loop {
        let b = *data.get(*pos).ok_or_else(|| err("truncated delta header"))?;
        *pos += 1;
        size |= ((b & 0x7f) as usize) << shift;
        shift += 7;
        if b & 0x80 == 0 {
            return Ok(size);
        }
    }
}

fn apply_delta(base: &[u8], delta: &[u8]) -> ApiResult<Vec<u8>> {
    let mut pos = 0;
    let src_len = read_varint_size(delta, &mut pos)?;
    if src_len != base.len() {
        return Err(err("delta base size mismatch"));
    }
    let dst_len = read_varint_size(delta, &mut pos)?;
    let mut out = Vec::with_capacity(dst_len);
    while pos < delta.len() {
        let op = delta[pos];
        pos += 1;
        if op & 0x80 != 0 {
            let mut off = 0usize;
            let mut size = 0usize;
            for i in 0..4 {
                if op & (1 << i) != 0 {
                    off |= (*delta.get(pos).ok_or_else(|| err("truncated copy op"))? as usize) << (8 * i);
                    pos += 1;
                }
            }
            for i in 0..3 {
                if op & (0x10 << i) != 0 {
                    size |= (*delta.get(pos).ok_or_else(|| err("truncated copy op"))? as usize) << (8 * i);
                    pos += 1;
                }
            }
            if size == 0 {
                size = 0x10000;
            }
            out.extend_from_slice(base.get(off..off + size).ok_or_else(|| err("copy op out of range"))?);
        } else if op != 0 {
            let n = op as usize;
            out.extend_from_slice(delta.get(pos..pos + n).ok_or_else(|| err("truncated insert op"))?);
            pos += n;
        } else {
            return Err(err("invalid delta opcode"));
        }
    }
    if out.len() != dst_len {
        return Err(err("delta result size mismatch"));
    }
    Ok(out)
}

fn inflate(data: &[u8], expected: usize) -> ApiResult<(Vec<u8>, usize)> {
    let mut d = Decompress::new(true);
    let mut out = Vec::with_capacity(expected.max(64));
    loop {
        let before_out = out.len();
        let consumed = d.total_in() as usize;
        if out.capacity() == out.len() {
            out.reserve(out.len().max(1024));
        }
        let status = d
            .decompress_vec(&data[consumed..], &mut out, FlushDecompress::None)
            .map_err(|e| err(format!("zlib: {e}")))?;
        match status {
            Status::StreamEnd => return Ok((out, d.total_in() as usize)),
            _ if out.len() == before_out && d.total_in() as usize == consumed && out.capacity() > out.len() => {
                return Err(err("truncated zlib stream"));
            }
            _ => {}
        }
    }
}

enum Raw {
    Full(Kind, Vec<u8>),
    OfsDelta(usize, Vec<u8>),
    RefDelta(Oid, Vec<u8>),
}

fn object_id(kind: Kind, data: &[u8]) -> Oid {
    let mut h = Sha1::new();
    h.update(format!("{} {}\0", kind.name(), data.len()).as_bytes());
    h.update(data);
    h.finalize().into()
}

/// Parses a v2 packfile into objects keyed by id, resolving OFS/REF deltas.
fn parse_pack(pack: &[u8]) -> ApiResult<HashMap<Oid, (Kind, Vec<u8>)>> {
    if pack.len() < 12 || &pack[..4] != b"PACK" {
        return Err(err("missing PACK header"));
    }
    let count = u32::from_be_bytes(pack[8..12].try_into().unwrap()) as usize;
    let mut pos = 12;
    let mut raws: Vec<(usize, Raw)> = Vec::with_capacity(count);
    for _ in 0..count {
        let start = pos;
        let mut c = *pack.get(pos).ok_or_else(|| err("truncated pack"))?;
        pos += 1;
        let ty = (c >> 4) & 7;
        let mut size = (c & 15) as usize;
        let mut shift = 4;
        while c & 0x80 != 0 {
            c = *pack.get(pos).ok_or_else(|| err("truncated pack"))?;
            pos += 1;
            size |= ((c & 0x7f) as usize) << shift;
            shift += 7;
        }
        let raw = match ty {
            1..=4 => {
                let kind = [Kind::Commit, Kind::Tree, Kind::Blob, Kind::Tag][ty as usize - 1];
                let (data, used) = inflate(&pack[pos..], size)?;
                pos += used;
                Raw::Full(kind, data)
            }
            6 => {
                let mut c = *pack.get(pos).ok_or_else(|| err("truncated pack"))?;
                pos += 1;
                let mut ofs = (c & 0x7f) as usize;
                while c & 0x80 != 0 {
                    c = *pack.get(pos).ok_or_else(|| err("truncated pack"))?;
                    pos += 1;
                    ofs = ((ofs + 1) << 7) | (c & 0x7f) as usize;
                }
                let base = start.checked_sub(ofs).ok_or_else(|| err("bad delta offset"))?;
                let (data, used) = inflate(&pack[pos..], size)?;
                pos += used;
                Raw::OfsDelta(base, data)
            }
            7 => {
                let oid: Oid = pack.get(pos..pos + 20).ok_or_else(|| err("truncated pack"))?.try_into().unwrap();
                pos += 20;
                let (data, used) = inflate(&pack[pos..], size)?;
                pos += used;
                Raw::RefDelta(oid, data)
            }
            _ => return Err(err(format!("unsupported object type {ty}"))),
        };
        raws.push((start, raw));
    }

    let mut by_offset: HashMap<usize, (Kind, Vec<u8>)> = HashMap::new();
    let mut by_id: HashMap<Oid, (Kind, Vec<u8>)> = HashMap::new();
    let mut pending = raws;
    loop {
        let before = pending.len();
        let mut next = Vec::new();
        for (off, raw) in pending {
            let resolved = match &raw {
                Raw::Full(k, d) => Some((*k, d.clone())),
                Raw::OfsDelta(base, d) => match by_offset.get(base) {
                    Some((k, b)) => Some((*k, apply_delta(b, d)?)),
                    None => None,
                },
                Raw::RefDelta(oid, d) => match by_id.get(oid) {
                    Some((k, b)) => Some((*k, apply_delta(b, d)?)),
                    None => None,
                },
            };
            match resolved {
                Some((k, data)) => {
                    by_id.insert(object_id(k, &data), (k, data.clone()));
                    by_offset.insert(off, (k, data));
                }
                None => next.push((off, raw)),
            }
        }
        if next.is_empty() {
            break;
        }
        if next.len() == before {
            return Err(err("unresolvable delta base"));
        }
        pending = next;
    }
    Ok(by_id)
}

fn tree_entries(data: &[u8]) -> ApiResult<Vec<(String, bool, Oid)>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < data.len() {
        let sp = data[pos..].iter().position(|b| *b == b' ').ok_or_else(|| err("bad tree entry"))? + pos;
        let nul = data[sp..].iter().position(|b| *b == 0).ok_or_else(|| err("bad tree entry"))? + sp;
        let mode = std::str::from_utf8(&data[pos..sp]).map_err(|_| err("bad tree mode"))?;
        let name = String::from_utf8_lossy(&data[sp + 1..nul]).into_owned();
        let oid: Oid = data.get(nul + 1..nul + 21).ok_or_else(|| err("bad tree entry"))?.try_into().unwrap();
        out.push((name, mode == "40000", oid));
        pos = nul + 21;
    }
    Ok(out)
}

/// Parses a git-lfs pointer: returns (sha256, size).
fn lfs_pointer(data: &[u8]) -> Option<(String, u64)> {
    let text = std::str::from_utf8(data).ok()?;
    if !text.starts_with("version https://git-lfs") {
        return None;
    }
    let mut oid = None;
    let mut size = None;
    for line in text.lines() {
        if let Some(h) = line.strip_prefix("oid sha256:") {
            oid = Some(h.trim().to_string());
        } else if let Some(s) = line.strip_prefix("size ") {
            size = s.trim().parse().ok();
        }
    }
    Some((oid?, size?))
}

fn walk(
    objects: &HashMap<Oid, (Kind, Vec<u8>)>,
    tree: &Oid,
    prefix: &str,
    out: &mut Vec<FileEntry>,
) -> ApiResult<()> {
    let (kind, data) = objects.get(tree).ok_or_else(|| err("tree missing from pack"))?;
    if *kind != Kind::Tree {
        return Err(err("expected tree object"));
    }
    for (name, is_dir, oid) in tree_entries(data)? {
        let path = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        if is_dir {
            walk(objects, &oid, &path, out)?;
        } else if let Some((_, blob)) = objects.get(&oid) {
            match lfs_pointer(blob) {
                Some((sha256, size)) => out.push(FileEntry { path, size, sha256: Some(sha256) }),
                None => out.push(FileEntry { path, size: blob.len() as u64, sha256: None }),
            }
        }
        // Submodule commits (mode 160000) have no blob in the pack and are skipped.
    }
    Ok(())
}

/// Lists every file at HEAD with its real size (LFS-aware) and sha256 when known.
pub fn list_from_pack_response(head: &Oid, body: &[u8]) -> ApiResult<Vec<FileEntry>> {
    // Response: optional "shallow <oid>" lines, a flush, then "NAK", then the raw pack.
    let (_, used) = read_pkts(body, |p| p.starts_with(b"NAK"))?;
    let pack = &body[used..];
    let objects = parse_pack(pack)?;
    let (kind, commit) = objects.get(head).ok_or_else(|| err("HEAD commit missing from pack"))?;
    if *kind != Kind::Commit {
        return Err(err("HEAD is not a commit"));
    }
    let tree_line = std::str::from_utf8(commit)
        .ok()
        .and_then(|c| c.lines().find_map(|l| l.strip_prefix("tree ")))
        .and_then(parse_hex_oid)
        .ok_or_else(|| err("commit has no tree"))?;
    let mut out = Vec::new();
    walk(&objects, &tree_line, "", &mut out)?;
    Ok(out)
}

pub async fn list_files(http: &reqwest::Client, id: &str) -> ApiResult<Vec<FileEntry>> {
    let repo = format!("{BASE}/{id}.git");
    let refs = super::send_ok(http.get(format!("{repo}/info/refs")).query(&[("service", "git-upload-pack")]))
        .await?
        .bytes()
        .await?;
    let head = head_from_refs(&refs)?;
    let mut body = pkt(&format!("want {} ofs-delta no-progress\n", hex::encode(head)));
    body.extend(pkt("deepen 1\n"));
    body.extend_from_slice(b"0000");
    body.extend(pkt("done\n"));
    let resp = super::send_ok(
        http.post(format!("{repo}/git-upload-pack"))
            .header("Content-Type", "application/x-git-upload-pack-request")
            .header("Accept", "application/x-git-upload-pack-result")
            .body(body),
    )
    .await?;
    if resp.content_length().is_some_and(|n| n as usize > MAX_PACK_BYTES) {
        return Err(err("repository metadata too large"));
    }
    let bytes = resp.bytes().await?;
    if bytes.len() > MAX_PACK_BYTES {
        return Err(err("repository metadata too large"));
    }
    tokio::task::spawn_blocking(move || list_from_pack_response(&head, &bytes))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn z(data: &[u8]) -> Vec<u8> {
        let mut e = ZlibEncoder::new(Vec::new(), Compression::default());
        e.write_all(data).unwrap();
        e.finish().unwrap()
    }

    fn obj_header(ty: u8, mut size: usize) -> Vec<u8> {
        let mut out = vec![(ty << 4) | (size & 15) as u8];
        size >>= 4;
        while size > 0 {
            *out.last_mut().unwrap() |= 0x80;
            out.push((size & 0x7f) as u8);
            size >>= 7;
        }
        out
    }

    #[test]
    fn lists_files_from_shallow_pack_with_lfs_and_delta() {
        let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:abcd\nsize 396705472\n".to_vec();
        let readme = b"# hello readme with some text".to_vec();
        let pointer_id = object_id(Kind::Blob, &pointer);
        // Second blob is stored as an OFS delta of the README.
        let readme2 = b"# hello readme with some text, plus more".to_vec();
        let readme2_id = object_id(Kind::Blob, &readme2);
        let readme_id = object_id(Kind::Blob, &readme);

        let mut sub = Vec::new();
        sub.extend(b"100644 shard-00001-of-00002.gguf\0");
        sub.extend(pointer_id);
        let sub_id = object_id(Kind::Tree, &sub);
        let mut root = Vec::new();
        root.extend(b"100644 README.md\0");
        root.extend(readme_id);
        root.extend(b"40000 BF16\0");
        root.extend(sub_id);
        root.extend(b"100644 notes.md\0");
        root.extend(readme2_id);
        root.extend(b"100644 model-Q4_K_M.gguf\0");
        root.extend(pointer_id);
        let root_id = object_id(Kind::Tree, &root);
        let commit = format!("tree {}\nauthor x <x> 0 +0000\n\nmsg\n", hex::encode(root_id)).into_bytes();
        let commit_id = object_id(Kind::Commit, &commit);

        // delta: copy all of readme then insert ", plus more"
        let mut delta = vec![readme.len() as u8, readme2.len() as u8];
        delta.extend([0x80 | 0x10, readme.len() as u8]); // copy offset 0, size len
        let ins = b", plus more";
        delta.push(ins.len() as u8);
        delta.extend(ins);

        let mut pack = b"PACK".to_vec();
        pack.extend(2u32.to_be_bytes());
        pack.extend(6u32.to_be_bytes());
        for (ty, data) in [(1u8, &commit), (2, &root), (2, &sub), (3, &pointer)] {
            pack.extend(obj_header(ty, data.len()));
            pack.extend(z(data));
        }
        let readme_off = pack.len();
        pack.extend(obj_header(3, readme.len()));
        pack.extend(z(&readme));
        let delta_off = pack.len();
        pack.extend(obj_header(6, delta.len()));
        pack.push((delta_off - readme_off) as u8); // < 128, single byte
        pack.extend(z(&delta));

        let mut body = pkt(&format!("shallow {}\n", hex::encode(commit_id)));
        body.extend_from_slice(b"0000");
        body.extend(pkt("NAK\n"));
        body.extend(&pack);

        let mut files = list_from_pack_response(&commit_id, &body).unwrap();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let summary: Vec<(String, u64, Option<String>)> =
            files.into_iter().map(|f| (f.path, f.size, f.sha256)).collect();
        assert_eq!(
            summary,
            vec![
                ("BF16/shard-00001-of-00002.gguf".into(), 396705472, Some("abcd".into())),
                ("README.md".into(), readme.len() as u64, None),
                ("model-Q4_K_M.gguf".into(), 396705472, Some("abcd".into())),
                ("notes.md".into(), readme2.len() as u64, None),
            ]
        );
    }

    #[test]
    fn head_is_read_from_advertisement() {
        let sha = "4c6091bc857fe0dffa19c581a7ccc7def1b126ff";
        let mut body = pkt("# service=git-upload-pack\n");
        body.extend_from_slice(b"0000");
        body.extend(pkt(&format!("{sha} HEAD\0multi_ack ofs-delta shallow\n")));
        body.extend(pkt(&format!("{sha} refs/heads/master\n")));
        body.extend_from_slice(b"0000");
        assert_eq!(hex::encode(head_from_refs(&body).unwrap()), sha);
    }
}
