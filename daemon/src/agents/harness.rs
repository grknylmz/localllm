//! Supported coding-agent harnesses, their detection and launch commands.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

/// Which config file format and shape a harness uses.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ConfigKind {
    /// `~/.omp/agent/models.yml`: a managed marker block under `providers:`.
    OmpYaml,
    /// `~/.pi/agent/models.json`: `providers.localllm`.
    PiJson,
    /// `~/.config/opencode/opencode.json[c]`: `provider.localllm` (V1) or `providers.localllm` (V2).
    OpenCodeJson,
}

pub struct Harness {
    pub id: &'static str,
    pub name: &'static str,
    pub binary: &'static str,
    pub config: ConfigKind,
    pub install_command: &'static str,
    /// Can be started on a given model (`--model`); opencode V2 can't.
    pub pins_model: bool,
}

pub const HARNESSES: [Harness; 3] = [
    Harness {
        id: "omp",
        name: "omp",
        binary: "omp",
        config: ConfigKind::OmpYaml,
        install_command: "curl -fsSL https://omp.sh/install | sh",
        pins_model: true,
    },
    Harness {
        id: "pi",
        name: "pi",
        binary: "pi",
        config: ConfigKind::PiJson,
        install_command: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
        pins_model: true,
    },
    Harness {
        id: "opencode",
        name: "opencode",
        binary: "opencode",
        config: ConfigKind::OpenCodeJson,
        install_command: "curl -fsSL https://opencode.ai/v2/install | bash",
        pins_model: false,
    },
];

pub fn get(id: &str) -> Option<&'static Harness> {
    HARNESSES.iter().find(|h| h.id == id)
}

/// Home directory whose harness configs LocalLLM edits (`LOCALLLM_AGENT_HOME` overrides it for tests).
pub fn agent_home() -> PathBuf {
    std::env::var_os("LOCALLLM_AGENT_HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// The user's login shell.
pub fn shell() -> String {
    std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/zsh".into())
}

impl Harness {
    /// The global config file LocalLLM writes its provider into, whether or not it exists yet.
    pub fn config_path(&self) -> PathBuf {
        let home = agent_home();
        match self.config {
            ConfigKind::OmpYaml => home.join(".omp/agent/models.yml"),
            ConfigKind::PiJson => home.join(".pi/agent/models.json"),
            ConfigKind::OpenCodeJson => {
                let dir = home.join(".config/opencode");
                let json = dir.join("opencode.json");
                let jsonc = dir.join("opencode.jsonc");
                if !json.exists() && jsonc.exists() {
                    jsonc
                } else {
                    json
                }
            }
        }
    }

    /// Launch argv (binary first) and extra environment for the harness process.
    pub fn launch(&self, bin: &Path, slug: &str) -> (Vec<String>, Vec<(String, String)>) {
        let bin = bin.to_string_lossy().into_owned();
        let model = format!("localllm/{slug}");
        match self.config {
            // opencode V2's TUI has no `--model` and its shared background service ignores the
            // client's environment; a standalone server reads the model from the inline config.
            ConfigKind::OpenCodeJson => (
                vec![bin, "--standalone".into()],
                vec![("OPENCODE_CONFIG_CONTENT".into(), serde_json::json!({ "model": model }).to_string())],
            ),
            ConfigKind::OmpYaml | ConfigKind::PiJson => (vec![bin, "--model".into(), model], Vec::new()),
        }
    }
}

#[derive(Clone, Default)]
pub struct Detected {
    /// `PATH` for agent sessions: the login shell's plus the usual tool directories.
    pub path_env: String,
    pub bins: HashMap<&'static str, PathBuf>,
    /// `git` on `path_env`, for the changes panel and Arena worktrees.
    pub git: Option<PathBuf>,
}

const PATH_MARKER: &str = "__LOCALLLM_PATH__=";

/// Finds the installed harness binaries on the user's login-shell `PATH` (a GUI app's own `PATH`
/// lacks the user's tool directories).
pub async fn detect() -> Detected {
    let captured = match std::env::var("LOCALLLM_AGENT_PATH") {
        Ok(p) => p,
        Err(_) => match login_path().await {
            Some(p) => p,
            None => std::env::var("PATH").unwrap_or_default(),
        },
    };
    let path_env = crate::mcp::search_path(Some(&captured));
    let bins = HARNESSES
        .iter()
        .filter_map(|h| crate::mcp::resolve_command(h.binary, &path_env).map(|p| (h.id, p)))
        .collect();
    let git = crate::mcp::resolve_command("git", &path_env);
    Detected { path_env, bins, git }
}

async fn login_path() -> Option<String> {
    let mut cmd = tokio::process::Command::new(shell());
    cmd.args(["-l", "-i", "-c", &format!(r#"printf "\n{PATH_MARKER}%s\n" "$PATH""#)])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await.ok()?.ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    stdout.lines().rev().find_map(|l| l.strip_prefix(PATH_MARKER)).filter(|p| !p.is_empty()).map(str::to_string)
}

/// Single-quotes `s` for a POSIX shell.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_for_sh() {
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote("a b"), "'a b'");
    }
}
