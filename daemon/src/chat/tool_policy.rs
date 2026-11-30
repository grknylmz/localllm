//! Per-chat tool-call policy, read from chat params: healing malformed calls (`tool_heal`), nudging
//! a model that stalls instead of calling a tool (`tool_nudge`), reusing results of repeated
//! read-only calls (`tool_dedupe`), and caps on calls per message (`max_tool_calls`) and on one
//! call's run time (`tool_timeout_secs`). The three flags default to on; absent caps keep the
//! harness defaults.

use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};

/// Highest `max_tool_calls` honoured.
const MAX_CALLS_LIMIT: u64 = 100;
/// Highest `tool_timeout_secs` honoured (30 minutes).
const MAX_TIMEOUT_SECS: u64 = 1800;
/// Nudges per message, so a model that keeps stalling still ends its reply.
pub const MAX_NUDGES: usize = 2;

pub struct ToolPolicy {
    pub heal: bool,
    pub nudge: bool,
    pub dedupe: bool,
    pub max_calls: Option<usize>,
    pub timeout: Option<Duration>,
}

impl ToolPolicy {
    pub fn from_params(p: &Value) -> Self {
        let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(true);
        let positive = |k: &str, max: u64| p.get(k).and_then(Value::as_u64).filter(|n| *n > 0).map(|n| n.min(max));
        ToolPolicy {
            heal: flag("tool_heal"),
            nudge: flag("tool_nudge"),
            dedupe: flag("tool_dedupe"),
            max_calls: positive("max_tool_calls", MAX_CALLS_LIMIT).map(|n| n as usize),
            timeout: positive("tool_timeout_secs", MAX_TIMEOUT_SECS).map(Duration::from_secs),
        }
    }
}

/// `90` → "1m 30s", `300` → "5m", `45` → "45s".
pub fn human_duration(d: Duration) -> String {
    let s = d.as_secs();
    match (s / 60, s % 60) {
        (0, s) => format!("{s}s"),
        (m, 0) => format!("{m}m"),
        (m, s) => format!("{m}m {s}s"),
    }
}

/// Parses tool-call arguments (empty = `{}`). With `heal`, repairs what models commonly get wrong:
/// code fences or prose around the object, trailing commas, single quotes, unquoted keys, Python
/// literals, raw newlines inside strings, and an object double-encoded as a JSON string.
pub fn parse_arguments(raw: &str, heal: bool) -> Result<Value, serde_json::Error> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(json!({}));
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::String(inner)) if heal => match serde_json::from_str::<Value>(&inner) {
            Ok(v) if v.is_object() => Ok(v),
            _ => Ok(Value::String(inner)),
        },
        Ok(v) => Ok(v),
        Err(e) if heal => repair(raw).ok_or(e),
        Err(e) => Err(e),
    }
}

fn repair(raw: &str) -> Option<Value> {
    let (start, end) = (raw.find('{')?, raw.rfind('}')?);
    if end <= start {
        return None;
    }
    let body = &raw[start..=end];
    serde_json::from_str::<Value>(body).ok().or_else(|| serde_json::from_str::<Value>(&normalize(body)).ok()).filter(Value::is_object)
}

/// Rewrites JSON-ish text into JSON: single-quoted strings become double-quoted, raw control
/// characters inside strings are escaped, bare keys are quoted, `True`/`False`/`None` become JSON
/// literals, and commas before `}` / `]` are dropped.
fn normalize(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let next_solid = |from: usize| chars[from..].iter().copied().find(|c| !c.is_whitespace());
    let mut out = String::with_capacity(s.len() + 8);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' || c == '\'' {
            out.push('"');
            i += 1;
            while i < chars.len() && chars[i] != c {
                let ch = chars[i];
                if ch == '\\' && i + 1 < chars.len() {
                    if chars[i + 1] == '\'' {
                        out.push('\'');
                    } else {
                        out.push(ch);
                        out.push(chars[i + 1]);
                    }
                    i += 2;
                    continue;
                }
                match ch {
                    '"' => out.push_str("\\\""),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\t' => out.push_str("\\t"),
                    _ => out.push(ch),
                }
                i += 1;
            }
            out.push('"');
            i += 1;
        } else if c == ',' {
            if !matches!(next_solid(i + 1), Some('}' | ']')) {
                out.push(',');
            }
            i += 1;
        } else if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            if next_solid(i) == Some(':') {
                out.push('"');
                out.push_str(&word);
                out.push('"');
            } else {
                out.push_str(match word.as_str() {
                    "True" => "true",
                    "False" => "false",
                    "None" => "null",
                    w => w,
                });
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

/// Comparison key of a tool name: the part after a `functions.`-style prefix, alphanumerics only,
/// lowercased.
fn name_key(name: &str) -> String {
    let tail = name.trim().rsplit(['.', ':', '/']).next().unwrap_or(name);
    tail.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase()
}

/// The offered tool a slightly wrong name means (case, `-`/`_`/spaces, `functions.` prefixes), when
/// exactly one matches; None when `name` is already offered or nothing matches unambiguously.
pub fn heal_name(name: &str, offered: &[&str]) -> Option<String> {
    if offered.contains(&name) {
        return None;
    }
    let key = name_key(name);
    let mut hits = offered.iter().filter(|o| name_key(o) == key);
    let hit = hits.next()?;
    hits.next().is_none().then(|| hit.to_string())
}

static TOOL_CALL_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<tool_call>\s*(.*?)\s*</tool_call>").unwrap());

/// Tool calls a model wrote into its text as `<tool_call>{"name": …, "arguments": …}</tool_call>`
/// (Hermes / Qwen style) instead of emitting them natively: `(name, arguments JSON)` pairs and the
/// text without those blocks. None unless every block names an offered tool.
pub fn calls_in_text(text: &str, offered: &[&str]) -> Option<(Vec<(String, String)>, String)> {
    let mut calls = Vec::new();
    for cap in TOOL_CALL_TAG.captures_iter(text) {
        let v = parse_arguments(&cap[1], true).ok()?;
        let name = v.get("name").and_then(Value::as_str)?;
        let name = if offered.contains(&name) { name.to_string() } else { heal_name(name, offered)? };
        let args = match v.get("arguments").or_else(|| v.get("parameters")) {
            Some(Value::String(s)) => s.clone(),
            Some(other) => other.to_string(),
            None => "{}".into(),
        };
        calls.push((name, args));
    }
    if calls.is_empty() {
        return None;
    }
    Some((calls, TOOL_CALL_TAG.replace_all(text, "").trim().to_string()))
}

/// A closing sentence that announces a tool action ("Let me check the file:") without making it.
static ANNOUNCED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(let me|let's|i'll|i will|i'm going to|i am going to|next,? i'll)\s+(now\s+)?(check|search|look|read|open|run|fetch|find|list|try|create|write|edit|update|browse|navigate|call|use|inspect|verify|query|grab|pull|test)\b[^.!?\n]{0,160}[.:…]?\s*$",
    )
    .unwrap()
});

pub const NUDGE_EMPTY: &str = "Your last reply was empty. Continue: call a tool if you still need one, otherwise answer the user.";
pub const NUDGE_ANNOUNCED: &str = "You said you would use a tool but did not call it. Make the tool call now, or answer the user if no tool is needed.";

/// The nudge for a round that ended without tool calls, if it stalled: no text right after tool
/// results (`after_tool`), or a closing sentence that announces an action it never took.
pub fn nudge_for(content: &str, after_tool: bool) -> Option<&'static str> {
    let text = content.trim();
    if text.is_empty() {
        return after_tool.then_some(NUDGE_EMPTY);
    }
    let last = text.lines().last().unwrap_or(text);
    ANNOUNCED.is_match(last).then_some(NUDGE_ANNOUNCED)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heals_common_argument_mistakes() {
        let cases = [
            ("```json\n{\"query\": \"rust\"}\n```", json!({ "query": "rust" })),
            ("{'query': 'rust', 'n': 3,}", json!({ "query": "rust", "n": 3 })),
            ("{query: \"it's\", deep: True, none: None}", json!({ "query": "it's", "deep": true, "none": null })),
            ("{\"content\": \"line 1\nline 2\"}", json!({ "content": "line 1\nline 2" })),
            ("\"{\\\"path\\\": \\\"a.txt\\\"}\"", json!({ "path": "a.txt" })),
            ("Sure: {\"url\": \"https://x.y\", \"tags\": [1, 2,],}", json!({ "url": "https://x.y", "tags": [1, 2] })),
            ("", json!({})),
        ];
        for (raw, want) in cases {
            assert_eq!(parse_arguments(raw, true).unwrap(), want, "{raw}");
        }
        assert!(parse_arguments("{'query': 'rust'}", false).is_err());
        assert!(parse_arguments("not json at all", true).is_err());
    }

    #[test]
    fn heals_names_only_when_unambiguous() {
        let offered = ["web_search", "web_fetch", "read_file"];
        assert_eq!(heal_name("Web-Search", &offered).as_deref(), Some("web_search"));
        assert_eq!(heal_name("functions.read_file", &offered).as_deref(), Some("read_file"));
        assert_eq!(heal_name("web_search", &offered), None);
        assert_eq!(heal_name("search", &offered), None);
        assert_eq!(heal_name("websearch", &["web_search", "Web-Search"]), None);
    }

    #[test]
    fn finds_tool_calls_written_as_text() {
        let offered = ["web_search"];
        let text = "Searching.\n<tool_call>\n{\"name\": \"web_search\", \"arguments\": {\"query\": \"rust\"}}\n</tool_call>";
        let (calls, rest) = calls_in_text(text, &offered).unwrap();
        assert_eq!(calls, vec![("web_search".to_string(), "{\"query\":\"rust\"}".to_string())]);
        assert_eq!(rest, "Searching.");
        assert!(calls_in_text("<tool_call>{\"name\": \"rm_rf\", \"arguments\": {}}</tool_call>", &offered).is_none());
        assert!(calls_in_text("no calls here", &offered).is_none());
    }

    #[test]
    fn nudges_stalls_but_not_answers() {
        assert_eq!(nudge_for("  ", true), Some(NUDGE_EMPTY));
        assert_eq!(nudge_for("", false), None);
        assert_eq!(nudge_for("Found the file. Let me read it now:", false), Some(NUDGE_ANNOUNCED));
        assert_eq!(nudge_for("I'll search the web for the latest release.", true), Some(NUDGE_ANNOUNCED));
        assert_eq!(nudge_for("Tokyo is the capital. Let me know if you need anything else.", false), None);
        assert_eq!(nudge_for("I'll be happy to help with anything else.", false), None);
    }

    #[test]
    fn policy_defaults_and_caps() {
        let p = ToolPolicy::from_params(&json!({}));
        assert!(p.heal && p.nudge && p.dedupe && p.max_calls.is_none() && p.timeout.is_none());
        let p = ToolPolicy::from_params(&json!({ "tool_heal": false, "max_tool_calls": 500, "tool_timeout_secs": 0 }));
        assert!(!p.heal && p.max_calls == Some(100) && p.timeout.is_none());
        assert_eq!(human_duration(Duration::from_secs(90)), "1m 30s");
    }
}
