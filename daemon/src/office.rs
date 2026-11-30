//! Plain text of Office Open XML files (.docx, .pptx, .xlsx), read with a small regex tokenizer
//! over the zipped XML parts.

use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::sync::LazyLock;

use regex::Regex;
use zip::result::ZipError;
use zip::ZipArchive;

/// Bytes read from one XML part at most (zip-bomb guard).
const MAX_XML_BYTES: u64 = 100 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 5_000_000;

/// A tag (`/` for closing, name, attributes ending with `/` when self-closing) or a text run.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"<(/?)([A-Za-z_][\w:.-]*)([^>]*)>|([^<]+)"#).unwrap());
static SLIDE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^ppt/slides/slide(\d+)\.xml$").unwrap());

type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;

enum Tok<'a> {
    /// Name, attributes, self-closing.
    Open(&'a str, &'a str, bool),
    Close(&'a str),
    Text(&'a str),
}

fn tokens(xml: &str) -> impl Iterator<Item = Tok<'_>> {
    TOKEN.captures_iter(xml).map(|c| {
        if let Some(t) = c.get(4) {
            return Tok::Text(t.as_str());
        }
        let name = c.get(2).map_or("", |m| m.as_str());
        let attrs = c.get(3).map_or("", |m| m.as_str());
        if c.get(1).is_some_and(|m| !m.as_str().is_empty()) {
            Tok::Close(name)
        } else {
            Tok::Open(name, attrs, attrs.ends_with('/'))
        }
    })
}

/// Element name without its namespace prefix.
fn local(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

/// Decodes the predefined XML entities and character references; invalid references stay as-is.
fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let decoded = tail.find(';').filter(|&e| e <= 12).and_then(|e| {
            let ent = &tail[1..e];
            let c = match ent {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ => match ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok().and_then(char::from_u32),
                    None => ent.strip_prefix('#').and_then(|d| d.parse().ok()).and_then(char::from_u32),
                },
            };
            c.map(|c| (c, e))
        });
        match decoded {
            Some((c, e)) => {
                out.push(c);
                rest = &tail[e + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Raw value of attribute `name` (exact, prefix included) in a tag's attribute text.
fn attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    for (i, _) in attrs.match_indices(name) {
        if !attrs[..i].chars().next_back().is_none_or(char::is_whitespace) {
            continue;
        }
        let Some(v) = attrs[i + name.len()..].strip_prefix('=') else { continue };
        let Some(q) = v.chars().next().filter(|q| *q == '"' || *q == '\'') else { continue };
        return v[1..].find(q).map(|e| &v[1..1 + e]);
    }
    None
}

/// One XML part as text; `None` when the archive has no such entry.
fn entry(zip: &mut Archive, name: &str) -> Result<Option<String>, String> {
    let file = match zip.by_name(name) {
        Ok(f) => f,
        Err(ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut buf = Vec::new();
    file.take(MAX_XML_BYTES).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

/// Plain text of a `docx`, `pptx` or `xlsx` file.
pub fn extract(ext: &str, bytes: &[u8]) -> Result<String, String> {
    let invalid = || format!("not a valid {} file", ext.to_uppercase());
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(|_| invalid())?;
    let raw = match ext {
        "docx" => docx(&mut zip)?,
        "pptx" => pptx(&mut zip)?,
        "xlsx" => xlsx(&mut zip)?,
        _ => return Err(format!("unsupported document type .{ext}")),
    };
    raw.ok_or_else(invalid).map(|t| finish(&t))
}

/// Trims line ends, collapses blank-line runs to one, trims, and caps the length.
fn finish(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut blank = false;
    for line in raw.lines().map(str::trim_end) {
        if line.is_empty() {
            blank = !out.is_empty();
            continue;
        }
        if blank {
            out.push('\n');
            blank = false;
        }
        out.push_str(line);
        out.push('\n');
    }
    let trimmed = out.trim();
    match trimmed.char_indices().nth(MAX_TEXT_CHARS) {
        Some((i, _)) => format!("{}\n…[truncated]", &trimmed[..i]),
        None => trimmed.to_string(),
    }
}

fn docx(zip: &mut Archive) -> Result<Option<String>, String> {
    let Some(xml) = entry(zip, "word/document.xml")? else { return Ok(None) };
    let mut out = String::new();
    let (mut in_t, mut in_tabs, mut cells) = (false, false, 0usize);
    for tok in tokens(&xml) {
        match tok {
            Tok::Open("w:t", _, false) => in_t = true,
            Tok::Close("w:t") => in_t = false,
            Tok::Text(t) if in_t => out.push_str(&unescape(t)),
            // Tab stop definitions, not tab characters.
            Tok::Open("w:tabs", _, false) => in_tabs = true,
            Tok::Close("w:tabs") => in_tabs = false,
            Tok::Open("w:tab", _, _) if !in_tabs => out.push('\t'),
            Tok::Open("w:br" | "w:cr", _, _) => out.push('\n'),
            Tok::Open("w:tc", _, false) => cells += 1,
            // Paragraphs inside a table cell stay on the row's line.
            Tok::Close("w:p") if cells > 0 => out.push(' '),
            Tok::Close("w:p") => out.push('\n'),
            Tok::Close("w:tc") => {
                cells = cells.saturating_sub(1);
                out.truncate(out.trim_end_matches(' ').len());
                out.push('\t');
            }
            Tok::Close("w:tr") => {
                out.truncate(out.trim_end_matches('\t').len());
                out.push('\n');
            }
            _ => {}
        }
    }
    Ok(Some(out))
}

fn pptx(zip: &mut Archive) -> Result<Option<String>, String> {
    let mut slides: Vec<(u32, String)> = zip
        .file_names()
        .filter_map(|n| SLIDE.captures(n).and_then(|c| c[1].parse().ok()).map(|i| (i, n.to_string())))
        .collect();
    if slides.is_empty() {
        return Ok(None);
    }
    slides.sort();
    let mut out = String::new();
    for (n, name) in slides {
        let Some(xml) = entry(zip, &name)? else { continue };
        out.push_str(&format!("## Slide {n}\n"));
        let mut in_t = false;
        for tok in tokens(&xml) {
            match tok {
                Tok::Open("a:t", _, false) => in_t = true,
                Tok::Close("a:t") => in_t = false,
                Tok::Text(t) if in_t => out.push_str(&unescape(t)),
                Tok::Close("a:p") | Tok::Open("a:br", _, _) => out.push('\n'),
                _ => {}
            }
        }
        out.push_str("\n\n");
    }
    Ok(Some(out))
}

/// Strings of `xl/sharedStrings.xml`: each `<si>` is the concatenation of its `<t>` texts
/// (phonetic hints excluded).
fn shared_strings(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let (mut cur, mut in_t, mut in_rph) = (String::new(), false, false);
    for tok in tokens(xml) {
        match tok {
            Tok::Open(n, _, sc) if local(n) == "si" => {
                cur.clear();
                if sc {
                    out.push(String::new());
                }
            }
            Tok::Close(n) if local(n) == "si" => out.push(std::mem::take(&mut cur)),
            Tok::Open(n, _, false) if local(n) == "rPh" => in_rph = true,
            Tok::Close(n) if local(n) == "rPh" => in_rph = false,
            Tok::Open(n, _, false) if local(n) == "t" => in_t = true,
            Tok::Close(n) if local(n) == "t" => in_t = false,
            Tok::Text(t) if in_t && !in_rph => cur.push_str(&unescape(t)),
            _ => {}
        }
    }
    out
}

/// Zero-based column of a cell reference like `AB12`; `None` without letters.
fn column(r: &str) -> Option<usize> {
    let letters: Vec<u8> = r.bytes().take_while(u8::is_ascii_alphabetic).collect();
    if letters.is_empty() || letters.len() > 3 {
        return None;
    }
    let n = letters.iter().fold(0usize, |acc, b| acc * 26 + (b.to_ascii_uppercase() - b'A') as usize + 1);
    Some(n - 1)
}

fn xlsx(zip: &mut Archive) -> Result<Option<String>, String> {
    let Some(workbook) = entry(zip, "xl/workbook.xml")? else { return Ok(None) };
    let shared = entry(zip, "xl/sharedStrings.xml")?.map(|x| shared_strings(&x)).unwrap_or_default();
    let mut targets = HashMap::new();
    if let Some(rels) = entry(zip, "xl/_rels/workbook.xml.rels")? {
        for tok in tokens(&rels) {
            if let Tok::Open(n, attrs, _) = tok {
                if local(n) == "Relationship" {
                    if let (Some(id), Some(target)) = (attr(attrs, "Id"), attr(attrs, "Target")) {
                        let target = unescape(target);
                        let path = match target.strip_prefix('/') {
                            Some(t) => t.to_string(),
                            None => format!("xl/{target}"),
                        };
                        targets.insert(id.to_string(), path);
                    }
                }
            }
        }
    }
    let sheets: Vec<(String, String)> = tokens(&workbook)
        .filter_map(|tok| match tok {
            Tok::Open(n, attrs, _) if local(n) == "sheet" => {
                let name = unescape(attr(attrs, "name")?);
                let path = targets.get(attr(attrs, "r:id")?)?.clone();
                Some((name, path))
            }
            _ => None,
        })
        .collect();
    let mut out = String::new();
    for (name, path) in sheets {
        let Some(xml) = entry(zip, &path)? else { continue };
        out.push_str(&format!("## Sheet: {name}\n"));
        sheet(&xml, &shared, &mut out);
        out.push_str("\n\n");
    }
    Ok(Some(out))
}

/// Appends one worksheet's rows: cells joined by tabs at their columns, empty rows skipped.
fn sheet(xml: &str, shared: &[String], out: &mut String) {
    let mut row: Vec<String> = Vec::new();
    let (mut col, mut cell_col) = (0usize, 0usize);
    let mut cell_type = String::new();
    let mut val = String::new();
    let (mut in_v, mut in_is, mut in_t, mut in_rph) = (false, false, false, false);
    let flush = |row: &mut Vec<String>, out: &mut String| {
        while row.last().is_some_and(String::is_empty) {
            row.pop();
        }
        if !row.is_empty() {
            out.push_str(&row.join("\t"));
            out.push('\n');
        }
        row.clear();
    };
    for tok in tokens(xml) {
        match tok {
            Tok::Open(n, _, sc) if local(n) == "row" => {
                row.clear();
                col = 0;
                if sc {
                    continue;
                }
            }
            Tok::Close(n) if local(n) == "row" => flush(&mut row, out),
            Tok::Open(n, attrs, sc) if local(n) == "c" => {
                cell_col = attr(attrs, "r").and_then(column).unwrap_or(col);
                cell_type = attr(attrs, "t").unwrap_or("").to_string();
                val.clear();
                if sc {
                    col = cell_col + 1;
                }
            }
            Tok::Close(n) if local(n) == "c" => {
                let value = match cell_type.as_str() {
                    "s" => val.trim().parse::<usize>().ok().and_then(|i| shared.get(i)).cloned().unwrap_or_default(),
                    "b" => if val.trim() == "1" { "TRUE" } else { "FALSE" }.to_string(),
                    _ => std::mem::take(&mut val),
                };
                // Tabs and newlines inside a cell would break the row layout.
                let value = value.replace(['\t', '\n', '\r'], " ");
                if row.len() <= cell_col {
                    row.resize(cell_col + 1, String::new());
                }
                row[cell_col] = value;
                col = cell_col + 1;
            }
            Tok::Open(n, _, false) if local(n) == "v" => in_v = true,
            Tok::Close(n) if local(n) == "v" => in_v = false,
            Tok::Open(n, _, false) if local(n) == "is" => in_is = true,
            Tok::Close(n) if local(n) == "is" => in_is = false,
            Tok::Open(n, _, false) if local(n) == "rPh" => in_rph = true,
            Tok::Close(n) if local(n) == "rPh" => in_rph = false,
            Tok::Open(n, _, false) if local(n) == "t" => in_t = true,
            Tok::Close(n) if local(n) == "t" => in_t = false,
            Tok::Text(t) if in_v || (in_is && in_t && !in_rph) => val.push_str(&unescape(t)),
            _ => {}
        }
    }
    flush(&mut row, out);
}

/// A zip archive of `(name, content)` entries, stored uncompressed.
#[cfg(test)]
pub(crate) fn test_zip(files: &[(&str, &str)]) -> Vec<u8> {
    use std::io::Write;
    let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, content) in files {
        w.start_file(*name, opts).unwrap();
        w.write_all(content.as_bytes()).unwrap();
    }
    w.finish().unwrap().into_inner()
}

/// A minimal .docx whose `<w:body>` is `body`.
#[cfg(test)]
pub(crate) fn test_docx(body: &str) -> Vec<u8> {
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{body}</w:body></w:document>"#
    );
    test_zip(&[("word/document.xml", &xml)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(text: &str) -> String {
        format!(r#"<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">{text}</w:t></w:r></w:p>"#)
    }

    #[test]
    fn docx_paragraphs_and_table() {
        let cell = |t: &str| format!("<w:tc><w:tcPr/>{}</w:tc>", p(t));
        let table = format!(
            "<w:tbl><w:tr>{}{}</w:tr><w:tr>{}{}</w:tr></w:tbl>",
            cell("a1"),
            cell("b1"),
            cell("a2"),
            cell("b2")
        );
        let body = format!(
            "{}{}{table}<w:p><w:r><w:t>x</w:t><w:tab/><w:t>y</w:t><w:br/><w:t>z</w:t></w:r></w:p>",
            p("Tom &amp; Jerry"),
            p("Second &#233;&#x41;")
        );
        let text = extract("docx", &test_docx(&body)).unwrap();
        assert_eq!(text, "Tom & Jerry\nSecond éA\na1\tb1\na2\tb2\nx\ty\nz");
    }

    #[test]
    fn pptx_slides_in_numeric_order() {
        let slide = |t: &str| format!(r#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#);
        let bytes = test_zip(&[
            ("ppt/slides/slide10.xml", &slide("ten")),
            ("ppt/slides/slide2.xml", &slide("two")),
            ("ppt/slides/slide1.xml", &slide("one")),
            ("ppt/slides/_rels/slide1.xml.rels", "<Relationships/>"),
        ]);
        let text = extract("pptx", &bytes).unwrap();
        assert_eq!(text, "## Slide 1\none\n\n## Slide 2\ntwo\n\n## Slide 10\nten");
    }

    #[test]
    fn xlsx_cells_and_sheets() {
        let workbook = r#"<workbook xmlns:r="r"><sheets><sheet name="Q&amp;A" sheetId="1" r:id="rId7"/></sheets></workbook>"#;
        let rels = r#"<Relationships><Relationship Id="rId7" Type="t" Target="worksheets/data.xml"/></Relationships>"#;
        let strings = r#"<sst><si><t>a</t></si><si><r><t>hel</t></r><r><t>lo</t></r></si></sst>"#;
        let data = r#"<worksheet><sheetData>
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>c</t></is></c><c r="D1"/></row>
            <row r="2"><c r="A2"><v>42.5</v></c><c r="B2" t="b"><v>1</v></c><c r="C2" t="s"><v>1</v></c></row>
            <row r="3"><c r="A3"/></row>
            <row r="4"><c r="AA4"><f>1+1</f><v>2</v></c></row>
        </sheetData></worksheet>"#;
        let bytes = test_zip(&[
            ("xl/workbook.xml", workbook),
            ("xl/_rels/workbook.xml.rels", rels),
            ("xl/sharedStrings.xml", strings),
            ("xl/worksheets/data.xml", data),
        ]);
        let text = extract("xlsx", &bytes).unwrap();
        let row4 = format!("{}2", "\t".repeat(26));
        assert_eq!(text, format!("## Sheet: Q&A\na\t\tc\n42.5\tTRUE\thello\n{row4}"));
    }

    #[test]
    fn garbage_is_an_error() {
        assert!(extract("docx", b"not a zip").is_err());
        assert!(extract("xlsx", &test_zip(&[("other.xml", "<x/>")])).is_err());
    }

    #[test]
    fn unescape_keeps_invalid_refs() {
        assert_eq!(unescape("a &amp; b &bogus; &#xZZ; &"), "a & b &bogus; &#xZZ; &");
    }
}
