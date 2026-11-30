mod efksync;
mod paths;
mod remote;
mod runner;
mod uiboot;
mod update;
mod watch;

use paths::{capture_login_shell_path, child_path_for, installed_efk_path_for, sidecar_path_from_current_exe};
use runner::{CommandOutput, CommandRunner, CommandSpec, StdCommandRunner};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tauri::Manager;
use update::{apply_value, check_value, current_build, retry_pending_restarts, Platform};
use watch::{load_watchers, poll_identity, reap_watchers, save_watchers, ProcessTable, RealProcessTable, WatchRecord};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct FactoryRow {
    pub id: String,
    pub root: String,
    pub valid: bool,
    pub missing: bool,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub watch_port: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct FactoriesResponse {
    factories: Vec<FactoryRow>,
    factories_path: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Harness {
    Hermes,
    ClaudeCode,
    Generic,
}

impl Harness {
    pub fn parse(raw: &str) -> Result<Self, ApiError> {
        match raw {
            "hermes" => Ok(Self::Hermes),
            "claude-code" => Ok(Self::ClaudeCode),
            "generic" => Ok(Self::Generic),
            _ => Err(ApiError::new("HARNESS_UNKNOWN", "Unknown harness")),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Hermes => "hermes",
            Self::ClaudeCode => "claude-code",
            Self::Generic => "generic",
        }
    }
}

pub const ALLOW_LIST: [&str; 21] = [
    "install_self",
    "efk_sync_status",
    "guide",
    "factories",
    "daemon_status",
    "daemon_install",
    "watch_start",
    "watch_stop",
    "reassign_port",
    "update_check",
    "update_apply",
    "overview",
    "run_action",
    "ui_ready",
    "ui_status",
    "remote_status",
    "remote_connect",
    "remote_disconnect",
    "setup_probe",
    "setup_action",
    "market_action",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApiError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    /// The failed command's JSON stdout, when it printed one (setup_action only; e.g. skill audit warnings).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

impl ApiError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            remediation: None,
            detail: None,
        }
    }
}

fn stderr_tail(stderr: &str) -> String {
    let bytes = stderr.as_bytes();
    if bytes.len() <= 2000 {
        return stderr.to_string();
    }
    String::from_utf8_lossy(&bytes[bytes.len() - 2000..]).to_string()
}

fn parse_cli_error(stderr: &str) -> Option<ApiError> {
    let line = stderr.lines().last()?.trim();
    let parsed: Value = serde_json::from_str(line).ok()?;
    // efkerr writes {"error_code","message","remediation"}; "code" is the legacy key.
    let code = parsed
        .get("error_code")
        .or_else(|| parsed.get("code"))?
        .as_str()?;
    let message = parsed.get("message")?.as_str()?;
    let mut err = ApiError::new(code, message);
    err.remediation = parsed
        .get("remediation")
        .and_then(Value::as_str)
        .filter(|r| !r.is_empty())
        .map(str::to_string);
    Some(err)
}

pub fn valid_factory<'a>(id: &str, rows: &'a [FactoryRow]) -> Result<&'a FactoryRow, ApiError> {
    let found = rows
        .iter()
        .find(|row| row.id == id)
        .ok_or_else(|| ApiError::new("FACTORY_UNKNOWN", format!("Factory id not found: {id}")))?;
    if !found.valid || found.missing {
        return Err(ApiError::new("FACTORY_INVALID", format!("Factory id invalid: {id}")));
    }
    Ok(found)
}

/// Installs the bundled efk where the app runs it from (`--to` the installed binary's dir);
/// without `--to`, install-self would write ~/.local/bin and leave the app on a stale binary.
pub fn build_install_self(sidecar: &Path, installed_efk: &Path) -> CommandSpec {
    let to = installed_efk.parent().unwrap_or_else(|| Path::new("."));
    CommandSpec {
        argv: vec![
            sidecar.display().to_string(),
            "install-self".to_string(),
            "--json".to_string(),
            "--to".to_string(),
            to.display().to_string(),
        ],
        cwd: None,
        stdin: None,
    }
}

pub fn build_guide(installed_efk: &Path, harness: Harness) -> CommandSpec {
    CommandSpec {
        argv: vec![
            installed_efk.display().to_string(),
            "guide".to_string(),
            "--harness".to_string(),
            harness.as_str().to_string(),
        ],
        cwd: None,
        stdin: None,
    }
}

pub fn build_factories(installed_efk: &Path) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "factories".to_string(), "--json".to_string()],
        cwd: None,
        stdin: None,
    }
}

pub fn build_daemon_status(installed_efk: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "daemon".to_string(), "status".to_string()],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

/// `efk overview --json` runs in the factory root so its default `--dir .factory` resolves there.
pub fn build_overview(installed_efk: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "overview".to_string(), "--json".to_string()],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

/// Parses overview stdout and rejects payloads that are not the v1 contract.
pub fn parse_overview(stdout: &str) -> Result<Value, ApiError> {
    let value = parse_json_stdout(stdout)?;
    match value.get("v").and_then(Value::as_i64) {
        Some(1) => Ok(value),
        _ => Err(ApiError::new("PARSE_FAILED", "Unsupported overview payload version")),
    }
}

/// How one allowlisted efk invocation is shaped: fixed words, positional ids, and flags with a
/// value check. Nothing outside this table can be run from the UI.
#[derive(Clone, Copy)]
enum Val {
    /// `^[A-Za-z0-9._:-]+$`, not starting with `-`.
    Id,
    /// A task status the board knows.
    Status,
    /// 1..=500 chars after trim; one argv element, never interpolated.
    Reason,
    /// The literal `-` (read the routine file from stdin).
    Dash,
    /// A cron expression: 1..=120 chars, no control characters, not starting with `-`.
    Cron,
    /// An IANA zone name: 1..=64 chars of `[A-Za-z0-9_/+-]`, not starting with `-`.
    Zone,
    /// A sha256 hex digest (64 lowercase hex chars).
    Sha,
    /// A boolean flag: takes no value.
    Bool,
    /// A `config set` value: <= 4096 chars, no control characters, never starting with `-`
    /// (so it can never be read as a flag; Rust also puts `--` before the key/value pairs).
    Value,
    /// Exactly `on` or `off`.
    OnOff,
    /// An effect ceiling: `reversible`, `irreversible` or `financial`.
    Ceiling,
    /// A shared-pack id: `^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$` (Go `market.idRe`, internal/market/market.go).
    PackId,
    /// A kit id: `valid_action_id`, or `skill:<owner>/<repo>/<skill>` (see `valid_kit_id`).
    KitId,
    /// Exactly `code` or `folder`.
    Mode,
    /// An MCP server command: `^[A-Za-z0-9_./@+-]+$` (Go `commandRe`, internal/cli/kitdiscovered.go:31), not starting with `-`.
    Command,
}

struct ActionSpec {
    words: &'static [&'static str],
    /// Number of positional ids after the words.
    ids: usize,
    /// (flag, value check, required).
    flags: &'static [(&'static str, Val, bool)],
    /// Human approval: Rust appends `--via app`; the UI can never pass it (or `--quote`).
    approval: bool,
    /// Per-position value checks for the positionals; positions past the end are `Val::Id`.
    id_vals: &'static [Val],
    /// Prefix the first id must carry (`effect:`), if any.
    id_prefix: Option<&'static str>,
    /// Routine file verbs and `ask`: the body arrives as `stdin` (<= 64 KB), never as a path.
    stdin: bool,
}

const TASK_STATUSES: [&str; 8] = [
    "queued",
    "claimed",
    "submitted",
    "verified_pass",
    "verified_fail",
    "blocked",
    "blocked_human",
    "released",
];

const ACTIONS: &[ActionSpec] = &[
    ActionSpec { words: &["pending"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["plan", "show"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // `--autonomous` without `--confirm` is the read-only preview of "approve and run autonomously"; Rust adds `--via app` to both.
    ActionSpec { words: &["plan", "approve"], ids: 1, flags: &[("--confirm", Val::Id, false), ("--autonomous", Val::Bool, false), ("--up-to", Val::Ceiling, false)], approval: true, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["plan", "reject"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // Sends a review-blocked plan back to the planner; never approves (the review runs again).
    ActionSpec { words: &["plan", "revise"], ids: 1, flags: &[("--note", Val::Reason, false)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["config", "diff"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["apply"], ids: 0, flags: &[("--confirm", Val::Id, true)], approval: true, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["approve"], ids: 1, flags: &[("--confirm", Val::Id, true)], approval: true, id_vals: &[], id_prefix: Some("effect:"), stdin: false },
    ActionSpec { words: &["killswitch", "off"], ids: 0, flags: &[("--confirm", Val::Id, true)], approval: true, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["killswitch", "on"], ids: 0, flags: &[("--reason", Val::Reason, true)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["unblock"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // A worker's question: the human's answer arrives as stdin (`reply <task> --stdin`); never an approval.
    ActionSpec { words: &["reply"], ids: 1, flags: &[("--stdin", Val::Bool, true)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    ActionSpec { words: &["requeue"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["cancel"], ids: 1, flags: &[("--expect-status", Val::Status, false)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["release"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["diagnostics"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["task", "show"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["task", "auto-approve"], ids: 2, flags: &[("--up-to", Val::Ceiling, false), ("--confirm", Val::Id, false)], approval: true, id_vals: &[Val::Id, Val::OnOff], id_prefix: None, stdin: false },
    ActionSpec { words: &["task", "log"], ids: 1, flags: &[("--run", Val::Id, false)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // Daemon and worker controls. `--efk-bin` (install) and `--effective` (config show) are added in Rust.
    ActionSpec { words: &["daemon", "status"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["daemon", "install"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["daemon", "uninstall"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["config", "show", "--sources"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["config", "show"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // Config editor. `schema` gets `--json` from Rust; `set` writes only <root>/.factory/efk.yaml
    // (Rust adds `--dir`; `--config`/`--set` are never accepted). Key/value pairs follow `--`.
    ActionSpec { words: &["config", "schema"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["config", "check"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["config", "set", "--yaml", "-"], ids: 0, flags: &[("--expect-sha", Val::Sha, true), ("--dry-run", Val::Bool, false)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    ActionSpec { words: &["config", "set"], ids: 0, flags: &[("--expect-sha", Val::Sha, true), ("--dry-run", Val::Bool, false)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // Routines. Files go via stdin (`--file -` becomes the positional `-`); approval verbs get `--via app`.
    ActionSpec { words: &["routine", "list"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["routine", "show"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["routine", "preview"], ids: 0, flags: &[("--schedule", Val::Cron, true), ("--timezone", Val::Zone, false)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["routine", "add"], ids: 0, flags: &[("--file", Val::Dash, true)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    ActionSpec { words: &["routine", "edit"], ids: 1, flags: &[("--file", Val::Dash, true)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    ActionSpec { words: &["routine", "approve"], ids: 1, flags: &[("--confirm", Val::Id, true)], approval: true, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["routine", "resume"], ids: 1, flags: &[("--confirm", Val::Id, true)], approval: true, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["routine", "pause"], ids: 1, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // New request: the request text arrives as stdin (`ask --file -`); it only queues a planning task, never approves.
    ActionSpec { words: &["ask"], ids: 0, flags: &[("--file", Val::Dash, true), ("--id", Val::Id, false)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    // Share as pack (Settings): export prints the draft; publish takes the edited pack on stdin and opens a registry PR with the host's gh.
    ActionSpec { words: &["pack", "export"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["pack", "publish"], ids: 0, flags: &[("--stdin", Val::Bool, true)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
];

/// Setup verbs the New factory sheet runs in a folder that is not a factory yet (`setup_action`).
/// None approves or applies anything; `--dir` is pinned to `<folder>/.factory` as in `run_action`.
/// Text the human typed (answers, workflow, follow-up reply) arrives as stdin, never as argv.
const SETUP_ACTIONS: &[ActionSpec] = &[
    ActionSpec { words: &["interview", "start"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["interview", "next"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["interview", "show"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["interview", "answer"], ids: 1, flags: &[("--stdin", Val::Bool, true)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    ActionSpec { words: &["interview", "workflow", "-"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    // Before the plain `clarify`: a reply from stdin (`{"questions":[]}` = continue without follow-up questions).
    // Without --workflow: the intent-level pass (D4).
    ActionSpec { words: &["interview", "clarify", "-"], ids: 0, flags: &[("--workflow", Val::Id, false)], approval: false, id_vals: &[], id_prefix: None, stdin: true },
    ActionSpec { words: &["interview", "clarify"], ids: 0, flags: &[("--workflow", Val::Id, false), ("--run", Val::Bool, true)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["interview", "done"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["routine", "preview"], ids: 0, flags: &[("--schedule", Val::Cron, true), ("--timezone", Val::Zone, false)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["discover"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["kit", "add"], ids: 1, flags: &[("--accept-warnings", Val::Bool, false), ("--command", Val::Command, false)], approval: false, id_vals: &[Val::KitId], id_prefix: None, stdin: false },
    ActionSpec { words: &["kit", "decline"], ids: 1, flags: &[], approval: false, id_vals: &[Val::KitId], id_prefix: None, stdin: false },
    ActionSpec { words: &["init"], ids: 0, flags: &[("--mode", Val::Mode, true)], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // `--efk-bin` is added in Rust (the installed efk), as for run_action.
    ActionSpec { words: &["daemon", "install"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    // Start this folder's interview from a shared pack (fresh folder only; efk refuses MARKET_FOLDER_IN_USE).
    ActionSpec { words: &["pack", "install"], ids: 1, flags: &[], approval: false, id_vals: &[Val::PackId], id_prefix: None, stdin: false },
];

/// Marketplace verbs (`market_action`): read the public pack registry through the local efk. No folder:
/// `build_from` gets the OS temp dir as root, so the pinned `--dir` names a path these verbs never read.
const MARKET_ACTIONS: &[ActionSpec] = &[
    ActionSpec { words: &["pack", "list"], ids: 0, flags: &[], approval: false, id_vals: &[], id_prefix: None, stdin: false },
    ActionSpec { words: &["pack", "show"], ids: 1, flags: &[], approval: false, id_vals: &[Val::PackId], id_prefix: None, stdin: false },
];

pub fn build_market_action(installed_efk: &Path, argv: &[String]) -> Result<CommandSpec, ApiError> {
    build_from(MARKET_ACTIONS, installed_efk, &std::env::temp_dir().display().to_string(), argv, None)
}

/// Largest routine file the app sends (the Go side enforces the same cap).
pub const MAX_ROUTINE_BYTES: usize = 64 << 10;

pub const MAX_REASON_CHARS: usize = 500;

fn action_err(msg: impl Into<String>) -> ApiError {
    ApiError::new("ACTION_REJECTED", msg)
}

/// A config key for `config set`: dotted segments of `[A-Za-z0-9_-]`, starting with a letter.
pub fn valid_config_key(k: &str) -> bool {
    !k.is_empty()
        && k.len() <= 200
        && k.split('.').all(|seg| {
            seg.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && seg.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        })
}

/// A config value: <= 4096 chars, no control characters, not starting with `-`.
pub fn valid_config_value(v: &str) -> bool {
    v.chars().count() <= 4096 && !v.starts_with('-') && !v.chars().any(char::is_control)
}

pub fn valid_action_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

/// A kit id the setup sheet may add or decline: a catalogue or `mcp:` id (`valid_action_id`), or
/// `skill:<owner>/<repo>/<skill>` with `[A-Za-z0-9._-]` segments (internal/cli/kitdiscovered.go skillIDRe).
pub fn valid_kit_id(v: &str) -> bool {
    if let Some(rest) = v.strip_prefix("skill:") {
        let parts: Vec<&str> = rest.split('/').collect();
        return parts.len() == 3
            && parts.iter().all(|p| {
                !p.is_empty() && *p != "." && *p != ".." && !p.starts_with('-') && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            });
    }
    valid_action_id(v)
}

fn check_val(kind: Val, flag: &str, value: &str) -> Result<(), ApiError> {
    let ok = match kind {
        Val::Id => valid_action_id(value),
        Val::Status => TASK_STATUSES.contains(&value),
        Val::Reason => {
            let n = value.trim().chars().count();
            (1..=MAX_REASON_CHARS).contains(&n)
        }
        Val::Dash => value == "-",
        Val::Cron => {
            let n = value.chars().count();
            (1..=120).contains(&n) && !value.starts_with('-') && !value.chars().any(char::is_control)
        }
        Val::Zone => {
            let n = value.len();
            (1..=64).contains(&n) && !value.starts_with('-') && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '/' | '+' | '-'))
        }
        Val::Sha => value.len() == 64 && value.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
        Val::Bool => true,
        Val::Value => valid_config_value(value),
        Val::OnOff => matches!(value, "on" | "off"),
        Val::Ceiling => matches!(value, "reversible" | "irreversible" | "financial"),
        Val::KitId => valid_kit_id(value),
        Val::Mode => matches!(value, "code" | "folder"),
        Val::PackId => {
            let b = value.as_bytes();
            let end = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
            (2..=48).contains(&b.len()) && end(b[0]) && end(b[b.len() - 1]) && b.iter().all(|&c| end(c) || c == b'-')
        }
        Val::Command => !value.is_empty() && value.len() <= 4096 && !value.starts_with('-') && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '@' | '+' | '-')),
    };
    if ok {
        Ok(())
    } else {
        Err(action_err(format!("Invalid value for {flag}")))
    }
}

/// Validates a UI-supplied argv against the allowlist and builds the exact command. `--dir` and
/// `--via app` are added here; the UI cannot send `--dir`, `--via` or `--quote` (nor any flag the
/// verb does not list, nor a repeated flag).
pub fn build_action(installed_efk: &Path, root: &str, argv: &[String], stdin: Option<&str>) -> Result<CommandSpec, ApiError> {
    build_from(ACTIONS, installed_efk, root, argv, stdin)
}

/// Validates a setup argv against `SETUP_ACTIONS` (the New factory sheet; `root` is a validated folder).
pub fn build_setup_action(installed_efk: &Path, root: &str, argv: &[String], stdin: Option<&str>) -> Result<CommandSpec, ApiError> {
    build_from(SETUP_ACTIONS, installed_efk, root, argv, stdin)
}

fn build_from(table: &[ActionSpec], installed_efk: &Path, root: &str, argv: &[String], stdin: Option<&str>) -> Result<CommandSpec, ApiError> {
    let spec = table
        .iter()
        .find(|a| argv.len() >= a.words.len() && a.words.iter().zip(argv).all(|(w, g)| w == g))
        .ok_or_else(|| action_err("Unknown action"))?;
    let rest = &argv[spec.words.len()..];
    if rest.len() < spec.ids {
        return Err(action_err("Missing id"));
    }
    let (ids, flags) = rest.split_at(spec.ids);
    // `config set k v ...`: flags, then `--`, then key/value pairs.
    let is_set_pairs = spec.words == ["config", "set"];
    let (flags, pairs): (&[String], &[String]) = match flags.iter().position(|f| f == "--") {
        Some(i) if is_set_pairs => (&flags[..i], &flags[i + 1..]),
        _ => (flags, &[]),
    };
    if is_set_pairs {
        if pairs.is_empty() || pairs.len() % 2 != 0 {
            return Err(action_err("config set needs key/value pairs after --"));
        }
        for kv in pairs.chunks(2) {
            if !valid_config_key(&kv[0]) {
                return Err(action_err("Invalid config key"));
            }
            check_val(Val::Value, "value", &kv[1])?;
        }
    }
    for (i, id) in ids.iter().enumerate() {
        let kind = spec.id_vals.get(i).copied().unwrap_or(Val::Id);
        if !matches!(kind, Val::Id) {
            check_val(kind, "value", id)?;
        }
        if (matches!(kind, Val::Id) && !valid_action_id(id)) || (i == 0 && spec.id_prefix.is_some_and(|p| !id.starts_with(p))) {
            return Err(action_err("Invalid id"));
        }
    }
    let mut seen: Vec<&str> = Vec::new();
    let mut out_flags: Vec<String> = Vec::new();
    let mut it = flags.iter();
    while let Some(flag) = it.next() {
        let (name, kind, _) = spec
            .flags
            .iter()
            .find(|(n, _, _)| n == flag)
            .ok_or_else(|| action_err(format!("Flag not allowed: {flag}")))?;
        if seen.contains(name) {
            return Err(action_err(format!("Repeated flag: {flag}")));
        }
        seen.push(name);
        if matches!(kind, Val::Bool) {
            out_flags.push(name.to_string());
            continue;
        }
        let value = it.next().ok_or_else(|| action_err(format!("Missing value for {flag}")))?;
        check_val(*kind, name, value)?;
        out_flags.push(name.to_string());
        out_flags.push(if matches!(kind, Val::Reason) { value.trim().to_string() } else { value.clone() });
    }
    for (name, _, required) in spec.flags {
        if *required && !seen.contains(name) {
            return Err(action_err(format!("Missing flag: {name}")));
        }
    }
    match (spec.stdin, stdin) {
        (true, None) => return Err(action_err("Missing input")),
        (true, Some(b)) if b.len() > MAX_ROUTINE_BYTES => return Err(action_err("Input is larger than 64 KB")),
        (false, Some(_)) => return Err(action_err("This action takes no input")),
        _ => {}
    }
    let mut args: Vec<String> = vec![installed_efk.display().to_string()];
    args.extend(spec.words.iter().map(|w| w.to_string()));
    args.extend(ids.iter().cloned());
    if spec.stdin && spec.words.first() == Some(&"routine") {
        // `routine add|edit`: `--file -` is the positional `-` on the CLI; it must precede any flag.
        out_flags.drain(..);
        args.push("-".to_string());
    }
    if spec.words.first() == Some(&"routine") && matches!(spec.words.get(1), Some(&"list") | Some(&"show") | Some(&"preview")) {
        args.push("--json".to_string());
    }
    args.extend(out_flags);
    if spec.words == ["daemon", "install"] {
        // The service runs the installed efk, never a UI-supplied path.
        args.push("--efk-bin".to_string());
        args.push(installed_efk.display().to_string());
    }
    if spec.words == ["config", "show"] || spec.words == ["config", "show", "--sources"] {
        args.push("--effective".to_string());
    }
    if spec.words == ["config", "schema"] || spec.words == ["discover"] {
        args.push("--json".to_string());
    }
    if spec.approval {
        args.push("--via".to_string());
        args.push("app".to_string());
    }
    args.push("--dir".to_string());
    args.push(Path::new(root).join(".factory").display().to_string());
    if is_set_pairs {
        args.push("--".to_string());
        args.extend(pairs.iter().cloned());
    }
    Ok(CommandSpec { argv: args, cwd: Some(root.to_string()), stdin: stdin.map(str::to_string) })
}

/// Read-only verbs print one JSON object per line (empty stdout = nothing); the rest print one object.
pub fn parse_action_output(argv: &[String], stdout: &str) -> Result<Value, ApiError> {
    if argv.get(..3) == Some(&["config".to_string(), "show".to_string(), "--sources".to_string()][..]) {
        return Ok(parse_sources(stdout));
    }
    if argv.get(..2) == Some(&["config".to_string(), "show".to_string()][..]) {
        let mut v = parse_effective_limits(stdout)?;
        v["roles"] = parse_effective_roles(stdout);
        return Ok(v);
    }
    let many = matches!(argv.first().map(String::as_str), Some("pending")) || argv.get(..2) == Some(&["config".to_string(), "diff".to_string()][..]);
    if !many {
        return parse_json_stdout(stdout);
    }
    let mut rows = Vec::new();
    for line in stdout.lines().filter(|l| !l.trim().is_empty()) {
        rows.push(parse_json_stdout(line)?);
    }
    Ok(Value::Array(rows))
}

/// `config show --effective --sources` prints `key<TAB>value<TAB>source` lines:
/// `[{"key","value","source"}]` (value is the CLI's display text).
pub fn parse_sources(stdout: &str) -> Value {
    let rows: Vec<Value> = stdout
        .lines()
        .filter_map(|l| {
            let mut p = l.splitn(3, '\t');
            let (k, v, s) = (p.next()?, p.next()?, p.next()?);
            Some(json!({ "key": k, "value": v, "source": s }))
        })
        .collect();
    Value::Array(rows)
}

/// Role names and stages from the effective config: `{"<role>": {"stage": "PRODUCE"}}` (stage is
/// omitted for a legacy role without one). Roles are 4-space-indented keys under `roles:`, their
/// `stage:` an 8-space-indented scalar.
pub fn parse_effective_roles(stdout: &str) -> Value {
    let mut roles = serde_json::Map::new();
    let mut in_roles = false;
    let mut cur: Option<String> = None;
    for line in stdout.lines() {
        if !line.starts_with(' ') && !line.trim().is_empty() {
            in_roles = line.trim_end() == "roles:";
            cur = None;
        } else if in_roles {
            let indent = line.len() - line.trim_start().len();
            let t = line.trim();
            if indent == 4 && t.ends_with(':') {
                let name = t.trim_end_matches(':').to_string();
                roles.insert(name.clone(), json!({}));
                cur = Some(name);
            } else if indent == 8 {
                if let (Some(name), Some(v)) = (&cur, t.strip_prefix("stage:")) {
                    roles.insert(name.clone(), json!({ "stage": v.trim() }));
                }
            }
        }
    }
    Value::Object(roles)
}

/// `config show --effective` prints YAML; only `limits.max_workers` is read, as
/// `{"limits":{"max_workers":N}}` (no YAML dependency: the key is a 4-space-indented scalar).
pub fn parse_effective_limits(stdout: &str) -> Result<Value, ApiError> {
    let mut in_limits = false;
    for line in stdout.lines() {
        if !line.starts_with(' ') && !line.trim().is_empty() {
            in_limits = line.trim_end() == "limits:";
        } else if in_limits {
            if let Some(v) = line.trim().strip_prefix("max_workers:") {
                if let Ok(n) = v.trim().parse::<u32>() {
                    return Ok(serde_json::json!({ "limits": { "max_workers": n } }));
                }
            }
        }
    }
    Err(ApiError::new("PARSE_FAILED", "limits.max_workers not found in the effective config"))
}

pub fn build_daemon_install(installed_efk: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![
            installed_efk.display().to_string(),
            "daemon".to_string(),
            "install".to_string(),
            "--efk-bin".to_string(),
            installed_efk.display().to_string(),
        ],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

pub fn build_watch_start(installed_efk: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "watch".to_string()],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

pub fn build_reassign_port(installed_efk: &Path, id: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![
            installed_efk.display().to_string(),
            "factories".to_string(),
            "reassign-port".to_string(),
            id.to_string(),
        ],
        cwd: None,
        stdin: None,
    }
}

/// The user's home folder: `HOME`, else `USERPROFILE` (Windows), else empty (never matches a real folder).
fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default())
}

/// The folder the New factory sheet sets up: an absolute, existing directory with a UTF-8 path,
/// not `/` and not the home folder itself. Returns it canonical (symlinks resolved): the cwd of
/// every setup command and the base of `--dir`.
pub fn validate_setup_root(raw: &str, home: &Path) -> Result<PathBuf, ApiError> {
    let bad = |m: &str| ApiError::new("SETUP_ROOT_INVALID", m);
    if raw.is_empty() || raw.chars().any(char::is_control) || !Path::new(raw).is_absolute() {
        return Err(bad("Pick a folder (an absolute path)."));
    }
    let root = fs::canonicalize(raw).map_err(|_| bad("That folder does not exist."))?;
    if !root.is_dir() {
        return Err(bad("That is a file, not a folder."));
    }
    if root.to_str().is_none() {
        return Err(bad("Folder names must be valid UTF-8."));
    }
    let home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    if root.parent().is_none() || root == home {
        return Err(bad("Pick a project folder, not the top of the disk or your home folder."));
    }
    Ok(root)
}

/// What the New factory sheet needs about a folder; `registered_id` is the registry row whose
/// root resolves to the same canonical path.
pub fn probe_setup_root(root: &Path, rows: &[FactoryRow]) -> Value {
    let f = root.join(".factory");
    let registered = rows
        .iter()
        .find(|r| fs::canonicalize(&r.root).map(|p| p == root).unwrap_or(false))
        .map(|r| r.id.clone());
    json!({
        "root": root.display().to_string(),
        "name": root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "git": root.join(".git").exists(),
        "interview": f.join("interview").join("state.json").is_file(),
        "intent": f.join("intent.yaml").is_file(),
        "config": f.join("efk.yaml").is_file(),
        "registered_id": registered,
    })
}

/// Like `run_with_mapping` + `parse_json_stdout`, but a failed command's JSON stdout rides along as
/// `detail` (`kit add skill:…` prints its audit warnings before SKILL_AUDIT_WARNINGS).
pub fn run_setup(runner: Arc<dyn CommandRunner>, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<Value, ApiError> {
    let out = runner.run(spec, env).map_err(|err| ApiError::new("COMMAND_FAILED", err))?;
    if out.status == 0 {
        return parse_json_stdout(&out.stdout);
    }
    let mut err = parse_cli_error(&out.stderr).unwrap_or_else(|| ApiError::new("COMMAND_FAILED", stderr_tail(&out.stderr)));
    err.detail = serde_json::from_str::<Value>(out.stdout.trim()).ok();
    Err(err)
}

/// `market_action` on a blocking thread: one `MARKET_ACTIONS` verb. It always runs THIS computer's
/// efk (the registry is public and needs no host), so it works in remote mode and never goes through
/// `efk_target`. `installed` finds this computer's efk (`check_installed_exists`; a test passes its own).
fn market_action_with(ctx: &AppCtx, argv: &[String], installed: impl FnOnce() -> Result<PathBuf, ApiError>) -> Result<Value, ApiError> {
    let env = base_env(ctx);
    let installed = installed()?;
    let spec = build_market_action(&installed, argv)?;
    let out = run_with_mapping(ctx.runner.clone(), &spec, &env)?;
    parse_json_stdout(&out.stdout)
}

/// `setup_probe` on a blocking thread: what a picked folder already has. New factory sets a factory
/// up on THIS computer (its folder, its efk, its registry), so while the app is connected to
/// another computer this refuses, as `watch_start` does, before anything else runs: a factory set
/// up here would never appear in the remote factory list. It uses `ctx.runner`, never `efk_target`.
/// `installed` finds this computer's efk (`check_installed_exists`; a test passes its own).
fn setup_probe_with(ctx: &AppCtx, root: &str, installed: impl FnOnce() -> Result<PathBuf, ApiError>) -> Result<Value, ApiError> {
    if is_remote(ctx) {
        return Err(remote_unsupported());
    }
    let env = base_env(ctx);
    let installed = installed()?;
    let dir = validate_setup_root(root, &home_dir())?;
    let out = run_with_mapping(ctx.runner.clone(), &build_factories(&installed), &env)?;
    let parsed: FactoriesResponse = serde_json::from_str(&out.stdout).map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse factories JSON"))?;
    Ok(probe_setup_root(&dir, &parsed.factories))
}

/// `setup_action` on a blocking thread: one `SETUP_ACTIONS` verb in a picked folder. Refuses in
/// remote mode first, like `setup_probe_with`, which also says what `installed` is.
fn setup_action_with(ctx: &AppCtx, root: &str, argv: &[String], stdin: Option<&str>, installed: impl FnOnce() -> Result<PathBuf, ApiError>) -> Result<Value, ApiError> {
    if is_remote(ctx) {
        return Err(remote_unsupported());
    }
    let env = base_env(ctx);
    let installed = installed()?;
    let dir = validate_setup_root(root, &home_dir())?;
    let spec = build_setup_action(&installed, &dir.to_string_lossy(), argv, stdin)?;
    run_setup(ctx.runner.clone(), &spec, &env)
}

#[derive(Default)]
struct WatchState {
    by_id: HashMap<String, WatchRecord>,
}

/// Hot-loaded UI state: the selected bundle (if any) and its boot guard.
pub struct UiState {
    root: PathBuf,
    shell: String,
    active: Option<Arc<uiboot::BootGuard>>,
}

impl UiState {
    fn ready(&self) -> Value {
        if let Some(g) = &self.active {
            g.ready();
        }
        json!({ "ok": true })
    }

    fn status(&self) -> uiboot::UiStatus {
        uiboot::status(&self.root, &self.shell, self.active.as_deref())
    }
}

#[derive(Default)]
struct RemoteSlot {
    saved: Option<remote::Saved>,
    runner: Option<Arc<dyn CommandRunner>>,
}

/// The runner and efk path every factory command uses: the remote server's in remote mode,
/// else the local installed efk. Call only from a blocking thread (it may build the HTTPS client).
fn efk_target(ctx: &AppCtx) -> Result<(Arc<dyn CommandRunner>, PathBuf), ApiError> {
    let mut slot = ctx.remote.lock().expect("remote lock poisoned");
    if let Some(mut saved) = slot.saved.clone() {
        if slot.runner.is_none() {
            let t = remote::https(&saved.conn).map_err(|e| ApiError::new("REMOTE_UNREACHABLE", e))?;
            // First use after launch: refresh the identity (efk path, version, protocol) the server
            // reports now; on failure keep the cached one and let the command surface the error.
            if let Ok(id) = remote::fetch_identity(&t) {
                saved.identity = id;
                let _ = remote::save(&ctx.remote_file, &saved);
                slot.saved = Some(saved.clone());
            }
            slot.runner = Some(Arc::new(remote::RemoteRunner { t: Arc::new(t) }));
        }
        let runner = slot.runner.clone().expect("runner just set");
        return Ok((runner, PathBuf::from(saved.identity.efk_bin)));
    }
    drop(slot);
    Ok((ctx.runner.clone(), check_installed_exists()?))
}

fn is_remote(ctx: &AppCtx) -> bool {
    ctx.remote.lock().expect("remote lock poisoned").saved.is_some()
}

fn remote_unsupported() -> ApiError {
    ApiError::new("REMOTE_UNSUPPORTED", "This action runs only on the computer that hosts the factory")
}

/// Pending daemon restarts are retried only against this computer's registry, never a remote one.
fn should_retry_restarts(ctx: &AppCtx) -> bool {
    !is_remote(ctx)
}

struct AppCtx {
    runner: Arc<dyn CommandRunner>,
    watchers_file: PathBuf,
    watch_log_dir: PathBuf,
    app_data_dir: PathBuf,
    watches: Mutex<WatchState>,
    shell_path: Mutex<Option<String>>,
    restart_retry_running: Mutex<bool>,
    /// Startup efk sync; efk commands wait (bounded) until it leaves `Pending`.
    efk_sync: Arc<(Mutex<efksync::SyncOutcome>, Condvar)>,
    /// Remote mode: the saved connection and, once built on a blocking thread, its runner.
    remote: Mutex<RemoteSlot>,
    remote_file: PathBuf,
}

impl AppCtx {
    fn persist_watchers(&self) {
        let lock = self.watches.lock().expect("watches lock poisoned");
        let rows: Vec<WatchRecord> = lock.by_id.values().cloned().collect();
        save_watchers(&self.watchers_file, &rows);
    }
}

fn reap_startup_watchers(watchers_file: &Path, table: &mut dyn ProcessTable) {
    let rows = load_watchers(watchers_file);
    let _ = reap_watchers(&rows, table);
    save_watchers(watchers_file, &[]);
}

fn stop_watch_for_id<F>(ctx: &AppCtx, id: &str, mut kill: F) -> bool
where
    F: FnMut(u32),
{
    let removed = {
        let mut lock = ctx.watches.lock().expect("watches lock poisoned");
        lock.by_id.remove(id)
    };
    if let Some(row) = removed {
        kill(row.pid);
        ctx.persist_watchers();
        return true;
    }
    ctx.persist_watchers();
    false
}

fn platform_key() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn installed_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    let localapp = std::env::var("LOCALAPPDATA").ok();
    PathBuf::from(installed_efk_path_for(platform_key(), &home, localapp.as_deref()))
}

fn sidecar_path() -> Result<PathBuf, ApiError> {
    let exe = std::env::current_exe().map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
    Ok(sidecar_path_from_current_exe(platform_key(), &exe))
}

fn base_env(ctx: &AppCtx) -> HashMap<String, String> {
    wait_for_efk_sync(ctx, Duration::from_secs(60));
    child_env(ctx)
}

/// Waits until the startup sync has finished (or `limit` passes), so no efk call races the install.
fn wait_for_efk_sync(ctx: &AppCtx, limit: Duration) {
    let (lock, cv) = &*ctx.efk_sync;
    let guard = lock.lock().expect("efk sync lock poisoned");
    let _ = cv.wait_timeout_while(guard, limit, |s| *s == efksync::SyncOutcome::Pending);
}

/// Background startup sync of the installed efk with the shipped one; never blocks the window.
fn start_efk_sync(ctx: Arc<AppCtx>) {
    std::thread::spawn(move || {
        let env = child_env(&ctx);
        let outcome = match sidecar_path() {
            Ok(sidecar) => efksync::sync_installed_efk(ctx.runner.clone(), &env, &sidecar, &installed_path(), &ctx.app_data_dir),
            Err(err) => {
                let failed = efksync::SyncOutcome::Failed { code: err.code, message: err.message };
                efksync::append_sync_log(&ctx.app_data_dir, &failed, vec![]);
                failed
            }
        };
        if let efksync::SyncOutcome::Failed { code, message } = &outcome {
            eprintln!("efk sync failed: {code}: {message}");
        }
        let (lock, cv) = &*ctx.efk_sync;
        *lock.lock().expect("efk sync lock poisoned") = outcome;
        cv.notify_all();
    });
}

fn child_env(ctx: &AppCtx) -> HashMap<String, String> {
    let mut env = HashMap::new();
    let process_path = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_default();
    if platform_key() == "windows" {
        env.insert("PATH".to_string(), process_path);
        return env;
    }

    let mut shell_path_lock = ctx.shell_path.lock().expect("shell path lock poisoned");
    if shell_path_lock.is_none() {
        let shell = std::env::var("SHELL").ok();
        let found = capture_login_shell_path(shell.as_deref(), &process_path, Duration::from_secs(3));
        *shell_path_lock = found;
    }
    let path = child_path_for(
        platform_key(),
        &home,
        &process_path,
        shell_path_lock.as_deref(),
    );
    env.insert("PATH".to_string(), path);
    env
}

fn check_installed_exists() -> Result<PathBuf, ApiError> {
    let installed = installed_path();
    if !installed.exists() {
        return Err(ApiError::new("NOT_INSTALLED", "EFK is not installed"));
    }
    Ok(installed)
}

fn run_with_mapping(runner: Arc<dyn CommandRunner>, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<CommandOutput, ApiError> {
    let out = runner
        .run(spec, env)
        .map_err(|err| ApiError::new("COMMAND_FAILED", err))?;

    if out.status == 0 {
        return Ok(out);
    }

    if let Some(err) = parse_cli_error(&out.stderr) {
        return Err(err);
    }

    Err(ApiError::new("COMMAND_FAILED", stderr_tail(&out.stderr)))
}

/// `efk diagnostics` exits 1 when a check fails but still prints its JSON: accept exit 0 or 1 when
/// stdout is the diagnostics payload; anything else takes the usual error mapping.
pub fn run_diagnostics(runner: Arc<dyn CommandRunner>, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<Value, ApiError> {
    let out = runner.run(spec, env).map_err(|err| ApiError::new("COMMAND_FAILED", err))?;
    if out.status == 0 || out.status == 1 {
        if let Ok(v) = serde_json::from_str::<Value>(&out.stdout) {
            if v.get("checks").is_some_and(Value::is_array) {
                return Ok(v);
            }
        }
        if out.status == 0 {
            return Err(ApiError::new("PARSE_FAILED", "Failed to parse JSON output"));
        }
    }
    if let Some(err) = parse_cli_error(&out.stderr) {
        return Err(err);
    }
    Err(ApiError::new("COMMAND_FAILED", stderr_tail(&out.stderr)))
}

fn parse_json_stdout(stdout: &str) -> Result<Value, ApiError> {
    serde_json::from_str::<Value>(stdout).map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse JSON output"))
}

fn resolve_factory(ctx: &AppCtx, runner: Arc<dyn CommandRunner>, installed: &Path, id: &str) -> Result<FactoryRow, ApiError> {
    let env = base_env(ctx);
    let factories = build_factories(installed);
    let out = run_with_mapping(runner, &factories, &env)?;
    let parsed: FactoriesResponse = serde_json::from_str(&out.stdout)
        .map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse factories JSON"))?;
    Ok(valid_factory(id, &parsed.factories)?.clone())
}

fn kill_pid(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).output();
    }
}

/// Pairs with a server: identity first, then save, then swap the slot. Any failure leaves the
/// previous connection (slot and remote.json) untouched.
fn connect_with(ctx: &AppCtx, conn: remote::Conn, t: Arc<dyn remote::Transport>) -> Result<Value, ApiError> {
    let identity = remote::fetch_identity(t.as_ref())?;
    let saved = remote::Saved { conn, identity };
    remote::save(&ctx.remote_file, &saved).map_err(|e| ApiError::new("COMMAND_FAILED", e.to_string()))?;
    let mut slot = ctx.remote.lock().expect("remote lock poisoned");
    slot.saved = Some(saved.clone());
    slot.runner = Some(Arc::new(remote::RemoteRunner { t }));
    Ok(remote::status_value(Some(&saved)))
}

fn disconnect_with(ctx: &AppCtx) -> Value {
    remote::forget(&ctx.remote_file);
    let mut slot = ctx.remote.lock().expect("remote lock poisoned");
    *slot = RemoteSlot::default();
    remote::status_value(None)
}

/// Saved view plus a live probe: `reachable` and, on failure, `error` (code, message, remediation).
fn status_with_probe(ctx: &AppCtx) -> Value {
    let saved = ctx.remote.lock().expect("remote lock poisoned").saved.clone();
    let mut v = remote::status_value(saved.as_ref());
    if let Some(s) = saved {
        match remote::https(&s.conn).map_err(|e| ApiError::new("REMOTE_UNREACHABLE", e)).and_then(|t| remote::fetch_identity(&t)) {
            Ok(_) => v["reachable"] = json!(true),
            Err(e) => {
                v["reachable"] = json!(false);
                v["error"] = serde_json::to_value(e).unwrap_or(Value::Null);
            }
        }
    }
    v
}

mod app_commands {
    use super::*;

    #[tauri::command]
    pub async fn remote_status(state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || Ok(status_with_probe(&ctx)))
            .await
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn remote_connect(connection: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let conn = remote::parse_conn(&connection)?;
            let t = remote::https(&conn).map_err(|e| ApiError::new("REMOTE_UNREACHABLE", e))?;
            connect_with(&ctx, conn, Arc::new(t))
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn remote_disconnect(state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || Ok(disconnect_with(&ctx)))
            .await
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    /// No-op unless this is the selected bundle still inside its deadline; never touches `.bad`.
    #[tauri::command]
    pub fn ui_ready(state: tauri::State<'_, Arc<UiState>>) -> Result<Value, ApiError> {
        Ok(state.ready())
    }

    #[tauri::command]
    pub fn ui_status(state: tauri::State<'_, Arc<UiState>>) -> Result<Value, ApiError> {
        serde_json::to_value(state.status()).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))
    }

    #[tauri::command]
    pub async fn install_self(state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let runner = ctx.runner.clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let sidecar = sidecar_path()?;
            let out = run_with_mapping(runner, &build_install_self(&sidecar, &installed_path()), &env)?;
            parse_json_stdout(&out.stdout)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    /// Startup efk sync outcome; waits for it to finish so the UI can show a notice.
    #[tauri::command]
    pub async fn efk_sync_status(state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            wait_for_efk_sync(&ctx, Duration::from_secs(60));
            let outcome = ctx.efk_sync.0.lock().expect("efk sync lock poisoned").clone();
            serde_json::to_value(outcome).map_err(|err| ApiError::new("PARSE_FAILED", err.to_string()))
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn guide(harness: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<String, ApiError> {
        let ctx = state.inner().clone();
        let runner = ctx.runner.clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let installed = check_installed_exists()?;
            let parsed = Harness::parse(&harness)?;
            let out = run_with_mapping(runner, &build_guide(&installed, parsed), &env)?;
            Ok(out.stdout)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn factories(state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        let ctx_b = ctx.clone();
        let value = tauri::async_runtime::spawn_blocking(move || {
            let (runner, installed) = efk_target(&ctx_b)?;
            let out = run_with_mapping(runner, &build_factories(&installed), &env)?;
            parse_json_stdout(&out.stdout)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))??;

        if should_retry_restarts(&ctx) {
            if let Ok(parsed) = serde_json::from_value::<FactoriesResponse>(value.clone()) {
                let should_start = {
                    let mut lock = ctx.restart_retry_running.lock().expect("restart lock poisoned");
                    if *lock {
                        false
                    } else {
                        *lock = true;
                        true
                    }
                };

                if should_start {
                    let ctx_for_retry = ctx.clone();
                    let rows = parsed.factories;
                    tauri::async_runtime::spawn(async move {
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            let env = base_env(&ctx_for_retry);
                            let home = std::env::var("HOME").unwrap_or_default();
                            let _ = retry_pending_restarts(
                                ctx_for_retry.runner.clone(),
                                env,
                                &ctx_for_retry.app_data_dir,
                                Platform::detect(),
                                &home,
                                &rows,
                            );
                            let mut lock = ctx_for_retry.restart_retry_running.lock().expect("restart lock poisoned");
                            *lock = false;
                        })
                        .await;
                    });
                }
            }
        }

        Ok(value)
    }

    #[tauri::command]
    pub async fn daemon_status(id: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let (runner, installed) = efk_target(&ctx)?;
            let row = resolve_factory(&ctx, runner.clone(), &installed, &id)?;
            let out = run_with_mapping(runner, &build_daemon_status(&installed, &row.root), &env)?;
            parse_json_stdout(&out.stdout)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn run_action(id: String, argv: Vec<String>, stdin: Option<String>, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let (runner, installed) = efk_target(&ctx)?;
            let row = resolve_factory(&ctx, runner.clone(), &installed, &id)?;
            let spec = build_action(&installed, &row.root, &argv, stdin.as_deref())?;
            if argv.first().map(String::as_str) == Some("diagnostics") {
                return run_diagnostics(runner, &spec, &env);
            }
            let out = run_with_mapping(runner, &spec, &env)?;
            parse_action_output(&argv, &out.stdout)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    /// New factory sheet: what a picked folder already has (read-only; files and the registry).
    #[tauri::command]
    pub async fn setup_probe(root: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || setup_probe_with(&ctx, &root, check_installed_exists))
            .await
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    /// New factory sheet: one `SETUP_ACTIONS` verb in a picked folder (not a registered factory yet).
    #[tauri::command]
    pub async fn setup_action(root: String, argv: Vec<String>, stdin: Option<String>, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || setup_action_with(&ctx, &root, &argv, stdin.as_deref(), check_installed_exists))
            .await
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    /// Marketplace: `pack list` / `pack show <id>` through this computer's efk (works in remote mode).
    #[tauri::command]
    pub async fn market_action(argv: Vec<String>, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || market_action_with(&ctx, &argv, check_installed_exists))
            .await
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn overview(id: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let (runner, installed) = efk_target(&ctx)?;
            let row = resolve_factory(&ctx, runner.clone(), &installed, &id)?;
            let out = run_with_mapping(runner, &build_overview(&installed, &row.root), &env)?;
            parse_overview(&out.stdout)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn daemon_install(id: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let (runner, installed) = efk_target(&ctx)?;
            let row = resolve_factory(&ctx, runner.clone(), &installed, &id)?;
            let out = run_with_mapping(runner, &build_daemon_install(&installed, &row.root), &env)?;
            match parse_json_stdout(&out.stdout) {
                Ok(v) => Ok(v),
                Err(_) => Ok(json!({ "ok": true })),
            }
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn reassign_port(id: String, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        tauri::async_runtime::spawn_blocking(move || {
            let (runner, installed) = efk_target(&ctx)?;
            let _ = resolve_factory(&ctx, runner.clone(), &installed, &id)?;
            let out = run_with_mapping(runner, &build_reassign_port(&installed, &id), &env)?;
            match parse_json_stdout(&out.stdout) {
                Ok(v) => Ok(v),
                Err(_) => Ok(json!({ "ok": true })),
            }
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn update_check() -> Result<Value, ApiError> {
        let home = std::env::var("HOME").unwrap_or_default();
        let current = current_build();
        tauri::async_runtime::spawn_blocking(move || check_value(current, &home, std::env::var("EFK_UPDATE_FEED").ok()))
            .await
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn update_apply(state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let ctx = state.inner().clone();
        let env = base_env(&ctx);
        let runner = ctx.runner.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let home = std::env::var("HOME").unwrap_or_default();
            let exe = std::env::current_exe().map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
            apply_value(runner, env, Platform::detect(), &home, &ctx.app_data_dir, &exe)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?
    }

    #[tauri::command]
    pub async fn watch_start(id: String, app: tauri::AppHandle, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        if is_remote(state.inner()) {
            return Err(remote_unsupported());
        }
        let runner = state.runner.clone();
        let installed = check_installed_exists()?;
        let installed_for_lookup = installed.clone();
        let row = tauri::async_runtime::spawn_blocking({
            let state_ref = state.inner().clone();
            let id = id.clone();
            move || resolve_factory(&state_ref, runner, &installed_for_lookup, &id)
        })
        .await
        .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))??;

        let log_file = state.watch_log_dir.join(format!("watch-{}.log", row.id));
        if let Some(parent) = log_file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let stdout_file = File::create(&log_file).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
        let stderr_file = stdout_file
            .try_clone()
            .map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;

        let mut cmd = Command::new(&installed);
        cmd.arg("watch")
            .current_dir(&row.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file));

        let child = cmd.spawn().map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
        let pid = child.id();
        let mut started_at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let table = RealProcessTable;
        if let Some(info) = table.lookup(pid) {
            started_at_ms = info.started_at_ms;
        }

        {
            let mut lock = state.watches.lock().expect("watches lock poisoned");
            lock.by_id.insert(
                row.id.clone(),
                WatchRecord {
                    id: row.id.clone(),
                    pid,
                    started_at_ms,
                },
            );
        }
        state.persist_watchers();

        let port = row.watch_port;
        let identity = tauri::async_runtime::spawn_blocking({
            let root = row.root.clone();
            move || poll_identity(port, Path::new(&root), Duration::from_secs(10), Duration::from_millis(250))
        })
        .await
        .map_err(|err| ApiError::new("PORT_UNREACHABLE", err.to_string()))?;

        if let Err(code) = identity {
            kill_pid(pid);
            let mut lock = state.watches.lock().expect("watches lock poisoned");
            lock.by_id.remove(&row.id);
            drop(lock);
            state.persist_watchers();
            return Err(ApiError::new(&code, code.clone()));
        }

        let label = format!("dashboard-{}", row.id);
        let url = format!("http://127.0.0.1:{port}");
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.set_focus();
        } else {
            let parsed = tauri::Url::parse(&url).map_err(|err| ApiError::new("PORT_UNREACHABLE", err.to_string()))?;
            let _ = tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(parsed))
                .title("EFK Dashboard")
                .build()
                .map_err(|err| ApiError::new("PORT_UNREACHABLE", err.to_string()))?;
        }

        Ok(json!({ "port": port }))
    }

    #[tauri::command]
    pub async fn watch_stop(id: String, app: tauri::AppHandle, state: tauri::State<'_, Arc<AppCtx>>) -> Result<Value, ApiError> {
        let _ = stop_watch_for_id(state.inner(), &id, kill_pid);

        let label = format!("dashboard-{id}");
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.close();
        }

        Ok(json!({ "ok": true }))
    }
}

struct WindowNavigator {
    app: tauri::AppHandle,
}

impl uiboot::Navigator for WindowNavigator {
    fn to_embedded(&self) {
        let url = match self.app.config().build.dev_url.clone() {
            Some(dev) if cfg!(dev) => dev,
            _ => {
                let raw = if cfg!(windows) { "http://tauri.localhost/index.html" } else { "tauri://localhost/index.html" };
                match tauri::Url::parse(raw) {
                    Ok(u) => u,
                    Err(_) => return,
                }
            }
        };
        if let Some(w) = self.app.get_webview_window("main") {
            let _ = w.navigate(url);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut seen = HashSet::new();
    for name in ALLOW_LIST {
        seen.insert(name);
    }
    if seen.len() != ALLOW_LIST.len() {
        panic!("duplicate allow-list commands");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol("efkui", |ctx, req| {
            let ui = ctx.app_handle().state::<Arc<UiState>>();
            let served = match ui.active.as_ref().filter(|g| g.is_live()) {
                Some(g) => uiboot::serve(&ui.root.join(g.version()), req.method().as_str(), req.uri().path()),
                None => uiboot::Served { status: 404, content_type: "text/plain", body: Vec::new() },
            };
            tauri::http::Response::builder()
                .status(served.status)
                .header("Content-Type", served.content_type)
                .body(served.body)
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
        })
        .setup(|app| {
            let app_data = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("efk-desktop"));
            let watchers_file = app_data.join("watchers.json");
            let watch_log_dir = app_data.join("logs");

            let mut table = RealProcessTable;
            reap_startup_watchers(&watchers_file, &mut table);

            let remote_file = app_data.join("remote.json");
            let ctx = Arc::new(AppCtx {
                runner: Arc::new(StdCommandRunner),
                watchers_file,
                watch_log_dir,
                app_data_dir: app_data,
                watches: Mutex::new(WatchState::default()),
                shell_path: Mutex::new(None),
                restart_retry_running: Mutex::new(false),
                efk_sync: Arc::new((Mutex::new(efksync::SyncOutcome::Pending), Condvar::new())),
                remote: Mutex::new(RemoteSlot { saved: remote::load(&remote_file), runner: None }),
                remote_file,
            });
            start_efk_sync(ctx.clone());
            let ui_root = ctx.app_data_dir.join("ui");
            app.manage(ctx);

            let shell = app.package_info().version.to_string();
            let active = uiboot::resolve(&ui_root, &shell).and_then(|ver| {
                // No pending marker, no bundle: a bundle is never loaded unguarded.
                uiboot::BootGuard::begin(&uiboot::state_dir(&ui_root), &ver).ok().map(Arc::new)
            });
            let url = match &active {
                Some(_) => tauri::WebviewUrl::External(
                    tauri::Url::parse("efkui://localhost/index.html").map_err(|e| e.to_string())?,
                ),
                None => tauri::WebviewUrl::App("index.html".into()),
            };
            app.manage(Arc::new(UiState { root: ui_root, shell, active: active.clone() }));
            let builder = tauri::WebviewWindowBuilder::new(app, "main", url)
                .title("EFK Desktop")
                .inner_size(1280.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true);
            // macOS: transparent overlay title bar; AppShell draws a 40px drag strip under it.
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
            builder.build()?;
            if let Some(guard) = active {
                let nav = WindowNavigator { app: app.handle().clone() };
                std::thread::spawn(move || guard.run_deadline(&uiboot::RealClock, &nav));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_commands::install_self,
            app_commands::efk_sync_status,
            app_commands::guide,
            app_commands::factories,
            app_commands::daemon_status,
            app_commands::daemon_install,
            app_commands::watch_start,
            app_commands::watch_stop,
            app_commands::reassign_port,
            app_commands::update_check,
            app_commands::update_apply,
            app_commands::overview,
            app_commands::run_action,
            app_commands::ui_ready,
            app_commands::ui_status,
            app_commands::remote_status,
            app_commands::remote_connect,
            app_commands::remote_disconnect,
            app_commands::setup_probe,
            app_commands::setup_action,
            app_commands::market_action
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::watch::{ProcessInfo, ProcessTable};
    use std::fs;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[derive(Default)]
    struct FakeRunner {
        calls: Mutex<Vec<CommandSpec>>,
        /// The env each call got, in the order of `calls`.
        envs: Mutex<Vec<HashMap<String, String>>>,
        queue: Mutex<Vec<Result<CommandOutput, String>>>,
    }

    impl FakeRunner {
        fn push(&self, out: Result<CommandOutput, String>) {
            self.queue.lock().expect("queue lock").push(out);
        }
    }

    impl CommandRunner for FakeRunner {
        fn run(&self, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<CommandOutput, String> {
            self.calls.lock().expect("calls lock").push(spec.clone());
            self.envs.lock().expect("envs lock").push(env.clone());
            self.queue.lock().expect("queue lock").remove(0)
        }
    }

    #[test]
    fn block_on_inside_spawn_blocking_works() {
        let v = tauri::async_runtime::block_on(async {
            tauri::async_runtime::spawn_blocking(|| tauri::async_runtime::block_on(async { 41 + 1 })).await.expect("join")
        });
        assert_eq!(v, 42);
    }

    #[test]
    fn ac3_allow_list_has_exact_commands() {
        assert_eq!(ALLOW_LIST.len(), 21);
        assert!(ALLOW_LIST.contains(&"market_action"));
        assert!(ALLOW_LIST.contains(&"overview"));
        assert!(ALLOW_LIST.contains(&"remote_connect"));
        assert!(ALLOW_LIST.contains(&"setup_probe") && ALLOW_LIST.contains(&"setup_action"));
    }

    #[test]
    fn every_allow_listed_command_is_registered() {
        let src = include_str!("lib.rs");
        let start = src.find("generate_handler![").expect("handler list");
        let body = &src[start..start + src[start..].find("])").expect("end of handler list")];
        let registered: HashSet<&str> = body.split("app_commands::").skip(1).map(|s| s.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).next().unwrap_or("")).collect();
        let allowed: HashSet<&str> = ALLOW_LIST.iter().copied().collect();
        assert_eq!(registered, allowed);
    }

    #[test]
    fn ac3_child_path_has_absolute_efk_bin_prefix_and_no_home_literal() {
        let out = child_path_for("linux", "/home/alice", "/usr/bin", Some("/usr/local/bin:/usr/bin"));
        assert!(out.starts_with("/home/alice/.efk/bin:"));
        assert!(!out.contains("$HOME"));
    }

    #[test]
    fn ac2_id_commands_resolve_factories_then_command_with_root_cwd() {
        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput {
            status: 0,
            stdout: r#"{"factories":[{"id":"f1","root":"/tmp/r","valid":true,"missing":false,"name":"n","watch_port":5454}],"factories_path":"/tmp/p"}"#.to_string(),
            stderr: String::new(),
        }));
        runner.push(Ok(CommandOutput {
            status: 0,
            stdout: r#"{"running":true,"last_tick_at":"2025-01-01T00:00:00.000Z","interval_sec":30}"#.to_string(),
            stderr: String::new(),
        }));

        let env = HashMap::new();
        let installed = PathBuf::from("/bin/efk");
        let row = resolve_factory(
            &AppCtx {
                runner: runner.clone(),
                watchers_file: PathBuf::new(),
                watch_log_dir: PathBuf::new(),
                app_data_dir: PathBuf::new(),
                watches: Mutex::new(WatchState::default()),
                shell_path: Mutex::new(None),
                restart_retry_running: Mutex::new(false),
                efk_sync: Arc::new((Mutex::new(efksync::SyncOutcome::InSync), Condvar::new())),
                remote: Mutex::new(RemoteSlot::default()),
                remote_file: PathBuf::new(),
            },
            runner.clone(),
            &installed,
            "f1",
        )
        .expect("row");
        assert_eq!(row.root, "/tmp/r");

        let _ = run_with_mapping(runner.clone(), &build_daemon_status(&installed, &row.root), &env).expect("status");
        let calls = runner.calls.lock().expect("calls");
        assert_eq!(calls[0].argv, vec!["/bin/efk", "factories", "--json"]);
        assert_eq!(calls[1].argv, vec!["/bin/efk", "daemon", "status"]);
        assert_eq!(calls[1].cwd.as_deref(), Some("/tmp/r"));
    }

    #[test]
    fn ac2_non_json_stderr_maps_to_command_failed_tail_and_bad_json_parse_failed() {
        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput {
            status: 1,
            stdout: String::new(),
            stderr: "no json\nraw stderr".to_string(),
        }));
        let out = run_with_mapping(runner, &CommandSpec { argv: vec!["efk".to_string()], cwd: None, stdin: None }, &HashMap::new()).unwrap_err();
        assert_eq!(out.code, "COMMAND_FAILED");
        assert!(out.message.contains("raw stderr"));

        let bad = parse_json_stdout("not json").unwrap_err();
        assert_eq!(bad.code, "PARSE_FAILED");
    }

    #[test]
    fn ac6c_json_stderr_envelope_passes_cli_code() {
        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput {
            status: 1,
            stdout: String::new(),
            stderr: "{\"code\":\"FACTORY_UNKNOWN\",\"message\":\"x\"}".to_string(),
        }));
        let out = run_with_mapping(runner, &CommandSpec { argv: vec!["efk".to_string()], cwd: None, stdin: None }, &HashMap::new()).unwrap_err();
        assert_eq!(out.code, "FACTORY_UNKNOWN");
        assert_eq!(out.message, "x");
    }

    struct FakeTable {
        processes: HashMap<u32, ProcessInfo>,
        killed: Vec<u32>,
    }

    impl ProcessTable for FakeTable {
        fn lookup(&self, pid: u32) -> Option<ProcessInfo> {
            self.processes.get(&pid).cloned()
        }

        fn kill(&mut self, pid: u32) {
            self.killed.push(pid);
        }
    }

    fn temp_file(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time ok")
            .as_nanos();
        std::env::temp_dir().join(format!("efk-desktop-{name}-{stamp}.json"))
    }

    #[test]
    fn ac5_reaper_kills_only_matching_pid_and_start_time() {
        let records = vec![
            WatchRecord {
                id: "owned".to_string(),
                pid: 100,
                started_at_ms: 42,
            },
            WatchRecord {
                id: "reused".to_string(),
                pid: 200,
                started_at_ms: 7,
            },
            WatchRecord {
                id: "foreign".to_string(),
                pid: 300,
                started_at_ms: 9,
            },
        ];

        let mut table = FakeTable {
            processes: HashMap::from([
                (100, ProcessInfo { pid: 100, started_at_ms: 42 }),
                (200, ProcessInfo { pid: 200, started_at_ms: 99 }),
            ]),
            killed: vec![],
        };

        let reaped = reap_watchers(&records, &mut table);
        assert_eq!(reaped, vec!["owned".to_string()]);
        assert_eq!(table.killed, vec![100]);
    }

    #[test]
    fn ac5_startup_reaps_only_watchers_json_records_and_clears_file() {
        let watchers_file = temp_file("startup-reap");
        save_watchers(
            &watchers_file,
            &[WatchRecord {
                id: "from-file".to_string(),
                pid: 701,
                started_at_ms: 11,
            }],
        );

        let mut table = FakeTable {
            processes: HashMap::from([
                (701, ProcessInfo { pid: 701, started_at_ms: 11 }),
                (999, ProcessInfo { pid: 999, started_at_ms: 11 }),
            ]),
            killed: vec![],
        };

        reap_startup_watchers(&watchers_file, &mut table);
        assert_eq!(table.killed, vec![701]);
        assert_eq!(load_watchers(&watchers_file), Vec::<WatchRecord>::new());

        let _ = fs::remove_file(&watchers_file);
    }

    #[test]
    fn ac5_watch_stop_kills_only_target_removes_record_and_makes_no_runner_calls() {
        let watchers_file = temp_file("watch-stop");
        let runner_impl = Arc::new(FakeRunner::default());
        let runner_dyn: Arc<dyn CommandRunner> = runner_impl.clone();
        let ctx = AppCtx {
            runner: runner_dyn,
            watchers_file: watchers_file.clone(),
            watch_log_dir: std::env::temp_dir(),
            app_data_dir: std::env::temp_dir(),
            watches: Mutex::new(WatchState {
                by_id: HashMap::from([
                    (
                        "a".to_string(),
                        WatchRecord {
                            id: "a".to_string(),
                            pid: 12,
                            started_at_ms: 1,
                        },
                    ),
                    (
                        "b".to_string(),
                        WatchRecord {
                            id: "b".to_string(),
                            pid: 34,
                            started_at_ms: 2,
                        },
                    ),
                ]),
            }),
            shell_path: Mutex::new(None),
            restart_retry_running: Mutex::new(false),
            efk_sync: Arc::new((Mutex::new(efksync::SyncOutcome::InSync), Condvar::new())),
            remote: Mutex::new(RemoteSlot::default()),
            remote_file: PathBuf::new(),
        };
        ctx.persist_watchers();

        let mut killed = Vec::new();
        let did_stop = stop_watch_for_id(&ctx, "a", |pid| killed.push(pid));

        assert!(did_stop);
        assert_eq!(killed, vec![12]);
        let remaining = ctx.watches.lock().expect("watches lock");
        assert!(remaining.by_id.contains_key("b"));
        assert!(!remaining.by_id.contains_key("a"));
        drop(remaining);
        assert_eq!(load_watchers(&watchers_file).len(), 1);
        assert_eq!(runner_impl.calls.lock().expect("calls lock").len(), 0);

        let _ = fs::remove_file(&watchers_file);
    }

    #[test]
    fn ac10_platform_paths_and_path_source() {
        assert_eq!(
            installed_efk_path_for("macos", "/Users/alice", None),
            "/Users/alice/.efk/bin/efk"
        );
        assert_eq!(
            installed_efk_path_for("windows", "C:/Users/Alice", Some("C:/Users/Alice/AppData/Local")),
            "C:/Users/Alice/AppData/Local/efk/bin/efk.exe"
        );
    }

    #[test]
    fn install_self_targets_the_installed_efk_dir() {
        let spec = build_install_self(&PathBuf::from("/App/efk"), &PathBuf::from("/Users/alice/.efk/bin/efk"));
        assert_eq!(spec.argv, vec!["/App/efk", "install-self", "--json", "--to", "/Users/alice/.efk/bin"]);
    }

    /// Contract: the Go `efk factories --json` golden (internal/cli/factories_test.go writes and
    /// checks the same file) parses into the rows the app uses.
    #[test]
    fn go_factories_golden_parses_into_factory_rows() {
        let raw = include_str!("../tests/fixtures/factories.json");
        let parsed: FactoriesResponse = serde_json::from_value(parse_json_stdout(raw).expect("json")).expect("shape");
        assert_eq!(parsed.factories_path, "/tmp/efk-fixture/factories.json");
        assert_eq!(parsed.factories.len(), 4);
        let r = &parsed.factories[0];
        assert_eq!((r.id.as_str(), r.name.as_str(), r.root.as_str(), r.watch_port), ("efk-fixture0", "running", "/tmp/efk-fixture/running", 4747));
        assert!(r.valid && !r.missing);
        assert!(valid_factory("efk-fixture1", &parsed.factories).is_ok());
        assert_eq!(valid_factory("efk-fixture2", &parsed.factories).unwrap_err().code, "FACTORY_INVALID");
        assert_eq!(valid_factory("efk-fixture3", &parsed.factories).unwrap_err().code, "FACTORY_INVALID");
    }

    #[test]
    fn ac8_overview_spec_runs_efk_overview_json_in_factory_root() {
        let spec = build_overview(&PathBuf::from("/bin/efk"), "/tmp/r");
        assert_eq!(spec.argv, vec!["/bin/efk", "overview", "--json"]);
        assert_eq!(spec.cwd.as_deref(), Some("/tmp/r"));
    }

    #[test]
    fn ac9_efkerr_envelope_maps_error_code_and_remediation() {
        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput {
            status: 1,
            stdout: String::new(),
            stderr: "{\"error_code\":\"NOT_A_FACTORY\",\"message\":\"no factory\",\"remediation\":\"Run efk init\"}\n".to_string(),
        }));
        let err = run_with_mapping(runner, &build_overview(&PathBuf::from("/bin/efk"), "/tmp/r"), &HashMap::new()).unwrap_err();
        assert_eq!(err.code, "NOT_A_FACTORY");
        assert_eq!(err.message, "no factory");
        assert_eq!(err.remediation.as_deref(), Some("Run efk init"));
        let json = serde_json::to_value(&err).expect("serialize");
        assert_eq!(json["code"], "NOT_A_FACTORY");
        assert_eq!(json["remediation"], "Run efk init");
    }

    #[test]
    fn ac9_missing_binary_maps_to_command_failed() {
        let out = run_with_mapping(
            Arc::new(StdCommandRunner),
            &CommandSpec { argv: vec!["/nonexistent/efk-overview-test".to_string(), "overview".to_string()], cwd: None, stdin: None },
            &HashMap::new(),
        )
        .unwrap_err();
        assert_eq!(out.code, "COMMAND_FAILED");
    }

    #[test]
    fn ac9_overview_payload_must_be_json_v1() {
        assert_eq!(parse_overview("{\"v\":1,\"stages\":[]}").expect("v1")["v"], 1);
        assert_eq!(parse_overview("{\"v\":2}").unwrap_err().code, "PARSE_FAILED");
        assert_eq!(parse_overview("{\"stages\":").unwrap_err().code, "PARSE_FAILED");
        assert_eq!(parse_overview("").unwrap_err().code, "PARSE_FAILED");
        let no_remediation = serde_json::to_value(ApiError::new("X", "y")).expect("ser");
        assert!(no_remediation.get("remediation").is_none());
    }

    fn act(argv: &[&str]) -> Result<CommandSpec, ApiError> {
        let v: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        build_action(Path::new("/bin/efk"), "/tmp/r", &v, None)
    }

    fn argv_of(argv: &[&str]) -> Vec<String> {
        act(argv).expect("allowed").argv
    }

    fn setup(argv: &[&str], stdin: Option<&str>) -> Result<CommandSpec, ApiError> {
        let v: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        build_setup_action(Path::new("/bin/efk"), "/tmp/r", &v, stdin)
    }

    fn sv(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn setup_actions_build_the_exact_argv() {
        let d = ["--dir", "/tmp/r/.factory"];
        let cases: Vec<(Vec<&str>, Option<&str>, Vec<&str>)> = vec![
            (vec!["interview", "start"], None, vec!["/bin/efk", "interview", "start"]),
            (vec!["interview", "next"], None, vec!["/bin/efk", "interview", "next"]),
            (vec!["interview", "show"], None, vec!["/bin/efk", "interview", "show"]),
            (vec!["interview", "done"], None, vec!["/bin/efk", "interview", "done"]),
            (vec!["interview", "answer", "wf.ship-pr.1.inputs", "--stdin"], Some("-- a\nb"), vec!["/bin/efk", "interview", "answer", "wf.ship-pr.1.inputs", "--stdin"]),
            (vec!["interview", "workflow", "-"], Some("{}"), vec!["/bin/efk", "interview", "workflow", "-"]),
            (vec!["interview", "clarify", "-", "--workflow", "ship-pr"], Some("{\"questions\":[]}"), vec!["/bin/efk", "interview", "clarify", "-", "--workflow", "ship-pr"]),
            (vec!["interview", "clarify", "--workflow", "ship-pr", "--run"], None, vec!["/bin/efk", "interview", "clarify", "--workflow", "ship-pr", "--run"]),
            (vec!["interview", "clarify", "--run"], None, vec!["/bin/efk", "interview", "clarify", "--run"]),
            (vec!["interview", "clarify", "-"], Some("{\"questions\":[]}"), vec!["/bin/efk", "interview", "clarify", "-"]),
            (vec!["routine", "preview", "--schedule", "30 8 * * 1-5", "--timezone", "America/New_York"], None, vec!["/bin/efk", "routine", "preview", "--json", "--schedule", "30 8 * * 1-5", "--timezone", "America/New_York"]),
            (vec!["discover"], None, vec!["/bin/efk", "discover", "--json"]),
            (vec!["kit", "add", "skill:anthropics/skills/pdf", "--accept-warnings"], None, vec!["/bin/efk", "kit", "add", "skill:anthropics/skills/pdf", "--accept-warnings"]),
            (vec!["kit", "add", "mcp:github", "--command", "/usr/local/bin/github-mcp"], None, vec!["/bin/efk", "kit", "add", "mcp:github", "--command", "/usr/local/bin/github-mcp"]),
            (vec!["kit", "decline", "gh-cli"], None, vec!["/bin/efk", "kit", "decline", "gh-cli"]),
            (vec!["init", "--mode", "folder"], None, vec!["/bin/efk", "init", "--mode", "folder"]),
            (vec!["pack", "install", "weekly-newsletter"], None, vec!["/bin/efk", "pack", "install", "weekly-newsletter"]),
        ];
        for (argv, stdin, want) in cases {
            let spec = setup(&argv, stdin).unwrap_or_else(|e| panic!("{argv:?}: {}", e.message));
            let mut w = sv(&want);
            w.extend(sv(&d));
            assert_eq!(spec.argv, w, "{argv:?}");
            assert_eq!(spec.cwd.as_deref(), Some("/tmp/r"));
            assert_eq!(spec.stdin.as_deref(), stdin);
        }
        let install = setup(&["daemon", "install"], None).expect("install");
        assert_eq!(install.argv, sv(&["/bin/efk", "daemon", "install", "--efk-bin", "/bin/efk", "--dir", "/tmp/r/.factory"]));
    }

    #[test]
    fn setup_actions_refuse_other_verbs_and_shapes() {
        let refused: Vec<(Vec<&str>, Option<&str>)> = vec![
            (vec!["apply", "--confirm", "t"], None),
            (vec!["plan", "approve", "p", "--confirm", "t"], None),
            (vec!["config", "set", "--expect-sha", "x", "--", "a", "b"], None),
            (vec!["kit", "remove", "gh-cli"], None),
            (vec!["daemon", "uninstall"], None),
            (vec!["interview", "answer", "goals", "text"], None),
            (vec!["interview", "answer", "goals", "--stdin"], None),
            (vec!["interview", "start"], Some("x")),
            (vec!["interview", "clarify", "--workflow", "x"], None),
            (vec!["interview", "clarify", "--workflow", "x", "--prompt"], None),
            (vec!["interview", "workflow", "wf.yaml"], None),
            (vec!["kit", "add", "skill:a/b"], None),
            (vec!["kit", "add", "skill:foo"], None),
            (vec!["kit", "add", "skill:a/../c"], None),
            (vec!["kit", "add", "-x"], None),
            (vec!["kit", "add", "gh-cli", "--command", "-rf"], None),
            (vec!["kit", "add", "mcp:x", "--command", "npx -y srv"], None),
            (vec!["kit", "add", "mcp:x", "--command", "--dir"], None),
            (vec!["kit", "add", "mcp:x", "--command", "a\nb"], None),
            (vec!["interview", "clarify", "--workflow", "--run"], None),
            (vec!["init", "--mode", "both"], None),
            (vec!["init"], None),
            (vec!["discover", "--dir", "/etc"], None),
            (vec!["interview", "next", "--dir", "/etc"], None),
            (vec!["pack", "install", "Bad_ID"], None),
            (vec!["pack", "install", "-x"], None),
            (vec!["pack", "install", "ab-"], None),
            (vec!["pack", "install", "../a"], None),
            (vec!["pack", "list"], None),
            (vec!["pack", "publish", "--stdin"], Some("{}")),
        ];
        for (argv, stdin) in refused {
            let err = setup(&argv, stdin).expect_err(&format!("{argv:?} must be refused"));
            assert_eq!(err.code, "ACTION_REJECTED", "{argv:?}");
        }
    }

    #[test]
    fn pack_actions_build_and_refuse() {
        let dir = "/tmp/r/.factory";
        assert_eq!(argv_of(&["pack", "export"]), ["/bin/efk", "pack", "export", "--dir", dir]);
        let v = sv(&["pack", "publish", "--stdin"]);
        let spec = build_action(Path::new("/bin/efk"), "/tmp/r", &v, Some("{}")).expect("publish");
        assert_eq!(spec.argv, ["/bin/efk", "pack", "publish", "--stdin", "--dir", dir]);
        assert_eq!(spec.stdin.as_deref(), Some("{}"));
        let err = act(&["pack", "publish", "--stdin"]).expect_err("publish needs stdin");
        assert_eq!(err.code, "ACTION_REJECTED");
        assert!(err.message.contains("Missing input"), "{}", err.message);
        assert_eq!(act(&["pack", "install", "x1"]).expect_err("install is a setup verb").code, "ACTION_REJECTED");
        assert_eq!(act(&["pack", "list"]).expect_err("list is a market verb").code, "ACTION_REJECTED");
    }

    #[test]
    fn market_actions_build_and_refuse() {
        let tmp = std::env::temp_dir();
        let dir = tmp.join(".factory").display().to_string();
        let market = |argv: &[&str]| build_market_action(Path::new("/bin/efk"), &sv(argv));
        let list = market(&["pack", "list"]).expect("list");
        assert_eq!(list.argv, ["/bin/efk", "pack", "list", "--dir", dir.as_str()]);
        assert_eq!(list.stdin, None);
        let show = market(&["pack", "show", "weekly-newsletter"]).expect("show");
        assert_eq!(show.argv, ["/bin/efk", "pack", "show", "weekly-newsletter", "--dir", dir.as_str()]);
        for argv in [
            vec!["pack", "install", "weekly-newsletter"],
            vec!["pack", "publish", "--stdin"],
            vec!["pack", "show", "Bad"],
            vec!["pack", "show", "../a"],
            vec!["pack", "list", "--dir", "/etc"],
            vec!["interview", "start"],
        ] {
            assert_eq!(market(&argv).expect_err(&format!("{argv:?} must be refused")).code, "ACTION_REJECTED", "{argv:?}");
        }
    }

    #[test]
    fn pack_export_output_parses() {
        let out = parse_action_output(&["pack".into(), "export".into()], "{\n  \"schema\": 1,\n  \"id\": \"a1\"\n}\n").expect("parses");
        assert_eq!(out, json!({"schema": 1, "id": "a1"}));
    }

    #[test]
    fn run_action_refuses_setup_only_verbs() {
        for argv in [vec!["interview", "start"], vec!["init", "--mode", "code"], vec!["discover"], vec!["kit", "decline", "gh-cli"]] {
            assert!(act(&argv).is_err(), "{argv:?}");
        }
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock").as_nanos();
        let d = std::env::temp_dir().join(format!("efk-setup-{name}-{nanos}"));
        fs::create_dir_all(&d).expect("mkdir");
        d
    }

    #[test]
    fn setup_root_validation() {
        let d = scratch_dir("root");
        let home = scratch_dir("home");
        let file = d.join("f.txt");
        fs::write(&file, "x").expect("write");
        let canon = fs::canonicalize(&d).expect("canon");
        assert_eq!(validate_setup_root(&d.display().to_string(), &home).expect("ok"), canon);
        for bad in ["rel/dir".to_string(), "/no/such/dir/efk".to_string(), file.display().to_string(), "/".to_string(), home.display().to_string(), format!("{}\n", d.display()), String::new()] {
            assert_eq!(validate_setup_root(&bad, &home).expect_err(&bad).code, "SETUP_ROOT_INVALID", "{bad:?}");
        }
        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn probe_reports_state_and_registration() {
        let d = fs::canonicalize(scratch_dir("probe")).expect("canon");
        fs::create_dir_all(d.join(".git")).expect("git");
        fs::create_dir_all(d.join(".factory")).expect("factory");
        fs::write(d.join(".factory/intent.yaml"), "packs: [sdlc]\n").expect("intent");
        let v = probe_setup_root(&d, &[]);
        assert_eq!(v["git"], json!(true));
        assert_eq!(v["intent"], json!(true));
        assert_eq!(v["interview"], json!(false));
        assert_eq!(v["config"], json!(false));
        assert_eq!(v["registered_id"], Value::Null);
        assert_eq!(v["root"], json!(d.display().to_string()));
        let row = FactoryRow { id: "f1".into(), root: format!("{}/.", d.display()), valid: true, missing: false, name: String::new(), watch_port: 0 };
        assert_eq!(probe_setup_root(&d, &[row])["registered_id"], json!("f1"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn run_setup_keeps_stdout_as_detail() {
        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput {
            status: 1,
            stdout: "{\"id\":\"skill:a/b/c\",\"pass\":true,\"warnings\":[\"runs a script\"]}\n".into(),
            stderr: "{\"error_code\":\"SKILL_AUDIT_WARNINGS\",\"message\":\"m\",\"remediation\":\"r\"}\n".into(),
        }));
        let spec = CommandSpec { argv: vec!["/bin/efk".into()], cwd: None, stdin: None };
        let err = run_setup(runner, &spec, &HashMap::new()).expect_err("fails");
        assert_eq!(err.code, "SKILL_AUDIT_WARNINGS");
        assert_eq!(err.detail.expect("detail")["warnings"][0], json!("runs a script"));
        assert!(serde_json::to_value(ApiError::new("X", "y")).expect("ser").get("detail").is_none());
    }

    #[test]
    fn ac2_each_action_builds_exactly_the_expected_argv() {
        let dir = "/tmp/r/.factory";
        assert_eq!(argv_of(&["pending"]), ["/bin/efk", "pending", "--dir", dir]);
        assert_eq!(argv_of(&["plan", "show", "p1"]), ["/bin/efk", "plan", "show", "p1", "--dir", dir]);
        assert_eq!(argv_of(&["config", "diff"]), ["/bin/efk", "config", "diff", "--dir", dir]);
        assert_eq!(
            argv_of(&["plan", "approve", "p1", "--confirm", "ab12cd34"]),
            ["/bin/efk", "plan", "approve", "p1", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]
        );
        assert_eq!(argv_of(&["plan", "reject", "p1"]), ["/bin/efk", "plan", "reject", "p1", "--dir", dir]);
        assert_eq!(
            argv_of(&["approve", "effect:e1", "--confirm", "ab12cd34"]),
            ["/bin/efk", "approve", "effect:e1", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]
        );
        assert_eq!(argv_of(&["apply", "--confirm", "ab12cd34"]), ["/bin/efk", "apply", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]);
        assert_eq!(
            argv_of(&["killswitch", "off", "--confirm", "ab12cd34"]),
            ["/bin/efk", "killswitch", "off", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]
        );
        assert_eq!(argv_of(&["unblock", "p.a"]), ["/bin/efk", "unblock", "p.a", "--dir", dir]);
        assert_eq!(act(&["pending"]).expect("spec").cwd.as_deref(), Some("/tmp/r"));
        for spec in ["plan approve p1 --confirm ab12cd34", "apply --confirm ab12cd34", "killswitch off --confirm ab12cd34"] {
            let v: Vec<&str> = spec.split(' ').collect();
            let argv = argv_of(&v);
            assert!(argv.windows(2).any(|w| w == ["--via", "app"]));
            assert!(!argv.iter().any(|a| a == "--quote"));
        }
    }

    #[test]
    fn factory_actions_allowlist_is_exactly_the_new_verbs() {
        let dir = "/tmp/r/.factory";
        assert_eq!(argv_of(&["daemon", "status"]), ["/bin/efk", "daemon", "status", "--dir", dir]);
        assert_eq!(argv_of(&["daemon", "uninstall"]), ["/bin/efk", "daemon", "uninstall", "--dir", dir]);
        assert_eq!(
            argv_of(&["daemon", "install"]),
            ["/bin/efk", "daemon", "install", "--efk-bin", "/bin/efk", "--dir", dir]
        );
        assert_eq!(argv_of(&["config", "show"]), ["/bin/efk", "config", "show", "--effective", "--dir", dir]);
        // The UI cannot choose the binary, widen config show, or set values.
        assert!(act(&["daemon", "install", "--efk-bin", "/tmp/evil"]).is_err());
        assert!(act(&["config", "show", "--set", "limits.max_workers=9"]).is_err());
        assert!(act(&["config", "show", "--config", "/etc/x"]).is_err());
        assert!(act(&["daemon", "status", "--dir", "/x"]).is_err());
        assert!(act(&["daemon", "uninstall", "x"]).is_err());
        assert!(act(&["daemon"]).is_err());
        assert!(act(&["daemon", "--once"]).is_err());
        // `config set` needs --expect-sha and `--` pairs (see config_editor_actions_*).
        assert!(act(&["config", "set"]).is_err());
        // The full action surface, pinned: adding a verb must update this count deliberately.
        assert_eq!(ACTIONS.len(), 39);
        assert!(ACTIONS.iter().filter(|a| a.words[0] == "config" && a.words.get(1) == Some(&"set")).all(|a| !a.approval));
    }

    #[test]
    fn config_editor_actions_build_exactly_the_expected_argv() {
        let dir = "/tmp/r/.factory";
        let sha = "a".repeat(64);
        assert_eq!(argv_of(&["config", "schema"]), ["/bin/efk", "config", "schema", "--json", "--dir", dir]);
        assert_eq!(argv_of(&["config", "check"]), ["/bin/efk", "config", "check", "--dir", dir]);
        assert_eq!(
            argv_of(&["config", "show", "--sources"]),
            ["/bin/efk", "config", "show", "--sources", "--effective", "--dir", dir]
        );
        assert_eq!(
            argv_of(&["config", "set", "--expect-sha", &sha, "--dry-run", "--", "limits.max_workers", "4", "name", "Fábrica ✓"]),
            ["/bin/efk", "config", "set", "--expect-sha", &sha, "--dry-run", "--dir", dir, "--", "limits.max_workers", "4", "name", "Fábrica ✓"]
        );
        let raw = act_in(&["config", "set", "--yaml", "-", "--expect-sha", &sha], Some("name: x\n")).expect("raw");
        assert_eq!(raw.argv, ["/bin/efk", "config", "set", "--yaml", "-", "--expect-sha", &sha, "--dir", dir]);
        assert_eq!(raw.stdin.as_deref(), Some("name: x\n"));
        // set never approves: no --via app.
        assert!(!argv_of(&["config", "set", "--expect-sha", &sha, "--", "name", "x"]).contains(&"--via".to_string()));
        assert!(act(&["config", "set", "--", "name", "x"]).is_err(), "expect-sha is required");
        assert!(act(&["config", "set", "--expect-sha", "nothex", "--", "name", "x"]).is_err());
        assert!(act(&["config", "set", "--expect-sha", &sha, "--", "name"]).is_err(), "odd pairs");
        assert!(act(&["config", "set", "--expect-sha", &sha, "--", "bad key", "x"]).is_err());
        assert!(act(&["config", "set", "--expect-sha", &sha, "--", "name", "line\nbreak"]).is_err());
        assert!(act(&["config", "set", "--expect-sha", &sha, "name", "x"]).is_err(), "pairs need --");
        assert!(act(&["config", "set", "--yaml", "-", "--expect-sha", &sha]).is_err(), "raw needs stdin");
        assert!(act_in(&["config", "set", "--expect-sha", &sha, "--", "name", "x"], Some("y")).is_err());
        assert!(act(&["config", "schema", "--dir", "/x"]).is_err());
        assert!(act(&["config", "diff", "--sources"]).is_err());
    }

    #[test]
    fn config_set_accepts_the_exact_argv_the_ui_emits() {
        // Mirrors `setArgv` in desktop/ui/src/config.ts; keep the two in sync.
        let sha = "a".repeat(64);
        for dry in [false, true] {
            let mut ui = vec!["config", "set", "--expect-sha", &sha];
            if dry {
                ui.push("--dry-run");
            }
            ui.extend(["--", "limits.max_workers", "6", "name", "x"]);
            assert!(act(&ui).is_ok(), "UI argv rejected (dry_run={dry}): {ui:?}");
            // Same pairs without `--` are rejected (the original bug).
            ui.retain(|a| *a != "--");
            assert!(act(&ui).is_err(), "pairs without -- must be rejected (dry_run={dry})");
        }
    }

    #[test]
    fn config_set_rejects_config_and_set_flags() {
        let sha = "a".repeat(64);
        for bad in [
            vec!["config", "set", "--config", "/etc/x", "--expect-sha", &sha, "--", "name", "x"],
            vec!["config", "set", "--set", "name=x", "--expect-sha", &sha, "--", "name", "x"],
            vec!["config", "set", "--expect-sha", &sha, "--via", "app", "--", "name", "x"],
            vec!["config", "set", "--expect-sha", &sha, "--dir", "/x", "--", "name", "x"],
            vec!["config", "set", "--yaml", "-", "--config", "/etc/x", "--expect-sha", &sha],
        ] {
            assert!(act_in(&bad, if bad.contains(&"--yaml") { Some("x") } else { None }).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn config_set_value_rejects_leading_dash() {
        let sha = "a".repeat(64);
        for v in ["-1", "--config", "--set=x"] {
            assert!(act(&["config", "set", "--expect-sha", &sha, "--", "limits.max_workers", v]).is_err(), "{v}");
        }
        assert!(act(&["config", "set", "--expect-sha", &sha, "--", "--config", "x"]).is_err());
        assert!(valid_config_value(""));
        assert!(valid_config_value("a-b, c"));
    }

    #[test]
    fn config_check_rejects_config_and_set_flags() {
        assert!(act(&["config", "check", "--config", "/etc/x"]).is_err());
        assert!(act(&["config", "check", "--set", "limits.max_workers=9"]).is_err());
        assert!(act(&["config", "schema", "--config", "/etc/x"]).is_err());
    }

    #[test]
    fn config_sources_parse_to_rows() {
        let argv: Vec<String> = ["config", "show", "--sources"].iter().map(|s| s.to_string()).collect();
        let v = parse_action_output(&argv, "limits.max_workers\t2\tfile\nname\tdemo\tdefault\n").expect("rows");
        assert_eq!(v, json!([{"key": "limits.max_workers", "value": "2", "source": "file"}, {"key": "name", "value": "demo", "source": "default"}]));
    }

    #[test]
    fn effective_config_yields_max_workers_only() {
        let yaml = "name: s\nlimits:\n    max_concurrent_gates: 1\n    max_workers: 3\nother:\n    max_workers: 9\n";
        assert_eq!(parse_effective_limits(yaml).expect("ok")["limits"]["max_workers"], 3);
        assert_eq!(parse_effective_limits("other:\n    max_workers: 9\n").unwrap_err().code, "PARSE_FAILED");
        let argv: Vec<String> = ["config", "show"].iter().map(|s| s.to_string()).collect();
        assert_eq!(parse_action_output(&argv, yaml).expect("ok")["limits"]["max_workers"], 3);
    }

    #[test]
    fn effective_config_yields_roles_with_stages() {
        let yaml = "name: s\nroles:\n    engineer:\n        stage: PRODUCE\n        model: m\n    legacy:\n        model: m\n    reviewer:\n        stage: VERIFY\nlimits:\n    max_workers: 2\n";
        let argv: Vec<String> = ["config", "show"].iter().map(|s| s.to_string()).collect();
        let v = parse_action_output(&argv, yaml).expect("ok");
        assert_eq!(v["limits"]["max_workers"], 2);
        assert_eq!(v["roles"], json!({"engineer": {"stage": "PRODUCE"}, "legacy": {}, "reviewer": {"stage": "VERIFY"}}));
    }

    #[test]
    fn ac10_cancel_argv_carries_the_dialog_status() {
        assert_eq!(
            argv_of(&["cancel", "p.a", "--expect-status", "queued"]),
            ["/bin/efk", "cancel", "p.a", "--expect-status", "queued", "--dir", "/tmp/r/.factory"]
        );
        assert!(act(&["cancel", "p.a", "--expect-status", "bogus"]).is_err());
    }

    #[test]
    fn board_actions_allowlist_is_exactly_the_new_verbs() {
        let dir = "/tmp/r/.factory";
        assert_eq!(argv_of(&["release", "p.a"]), ["/bin/efk", "release", "p.a", "--dir", dir]);
        assert_eq!(argv_of(&["requeue", "p.a"]), ["/bin/efk", "requeue", "p.a", "--dir", dir]);
        assert_eq!(argv_of(&["task", "show", "p.a"]), ["/bin/efk", "task", "show", "p.a", "--dir", dir]);
        assert_eq!(argv_of(&["task", "log", "p.a"]), ["/bin/efk", "task", "log", "p.a", "--dir", dir]);
        assert_eq!(
            argv_of(&["task", "log", "p.a", "--run", "r-1"]),
            ["/bin/efk", "task", "log", "p.a", "--run", "r-1", "--dir", dir]
        );
        // release never takes a token, quote or via from the UI; task add and other task verbs stay out
        for bad in [
            vec!["release", "p.a", "--confirm", "ab12cd34"],
            vec!["release", "p.a", "--quote", "y"],
            vec!["release", "p.a", "--via", "app"],
            vec!["release"],
            vec!["task", "add", "t", "desc"],
            vec!["task", "show"],
            vec!["task", "show", "-x"],
            vec!["task", "show", "p.a", "--run", "r1"],
            vec!["task", "log", "p.a", "--run", "../x"],
            vec!["task", "log", "p.a", "--run", "r1", "--run", "r2"],
            vec!["task", "log", "p.a", "--dir", "/x"],
            vec!["task"],
        ] {
            assert!(act(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn ac1_unknown_verb_rejected() {
        assert!(act(&["rm", "-rf", "x"]).is_err());
        assert!(act(&["plan", "add", "f.md"]).is_err());
        assert!(act(&[]).is_err());
    }

    #[test]
    fn ac1_unknown_flag_rejected() {
        assert!(act(&["plan", "show", "p1", "--force"]).is_err());
        assert!(act(&["unblock", "p.a", "--reason", "x"]).is_err());
        assert!(act(&["plan", "approve", "p1", "--confirm", "ab12cd34", "--via", "app"]).is_err());
    }

    #[test]
    fn ac1_bad_ids_rejected() {
        for id in ["-x", "a b", "a;b", "", "a/b", "$(x)", "--dir"] {
            assert!(act(&["plan", "show", id]).is_err(), "{id}");
        }
        assert!(act(&["approve", "p1", "--confirm", "ab12cd34"]).is_err());
        assert!(act(&["plan", "approve", "p1", "--confirm", "-x"]).is_err());
    }

    #[test]
    fn ac1_quote_rejected_everywhere() {
        assert!(act(&["plan", "approve", "p1", "--confirm", "ab12cd34", "--quote", "yes"]).is_err());
        assert!(act(&["apply", "--confirm", "ab12cd34", "--quote", "yes"]).is_err());
        assert!(act(&["approve", "effect:e1", "--quote", "yes", "--confirm", "ab12cd34"]).is_err());
        assert!(act(&["killswitch", "off", "--confirm", "ab12cd34", "--quote", "y"]).is_err());
        assert!(act(&["plan", "reject", "p1", "--quote", "y"]).is_err());
    }

    #[test]
    fn ac1_killswitch_reason_bounds() {
        assert!(act(&["killswitch", "on", "--reason", ""]).is_err());
        assert!(act(&["killswitch", "on", "--reason", "   "]).is_err());
        assert!(act(&["killswitch", "on", "--reason", &"x".repeat(501)]).is_err());
        assert!(act(&["killswitch", "on"]).is_err());
        let ok = act(&["killswitch", "on", "--reason", &"x".repeat(500)]).expect("500 ok");
        assert_eq!(ok.argv[4].len(), 500);
        let spaced = act(&["killswitch", "on", "--reason", "  stop; rm -rf  "]).expect("one element");
        assert_eq!(spaced.argv[4], "stop; rm -rf");
    }

    #[test]
    fn ac1_second_dir_rejected() {
        assert!(act(&["pending", "--dir", "/etc"]).is_err());
        assert!(act(&["plan", "show", "p1", "--dir", "/a", "--dir", "/b"]).is_err());
        assert!(act(&["unblock", "p.a", "--dir", "/a"]).is_err());
    }

    #[test]
    fn ac1_repeated_flag_rejected() {
        assert!(act(&["apply", "--confirm", "ab12cd34", "--confirm", "ab12cd34"]).is_err());
    }

    #[test]
    fn action_output_parses_lines_for_read_verbs() {
        let argv = vec!["pending".to_string()];
        assert_eq!(parse_action_output(&argv, "").expect("empty"), json!([]));
        assert_eq!(parse_action_output(&argv, "{\"id\":\"a\"}\n{\"id\":\"b\"}\n").expect("rows"), json!([{"id":"a"},{"id":"b"}]));
        let diff = vec!["config".to_string(), "diff".to_string()];
        assert_eq!(parse_action_output(&diff, "").expect("no diff"), json!([]));
        let show = vec!["plan".to_string(), "show".to_string(), "p".to_string()];
        assert_eq!(parse_action_output(&show, "{\"title\":\"t\"}").expect("obj"), json!({"title":"t"}));
        assert!(parse_action_output(&show, "nope").is_err());
    }

    fn act_in(argv: &[&str], stdin: Option<&str>) -> Result<CommandSpec, ApiError> {
        let v: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        build_action(Path::new("/bin/efk"), "/tmp/r", &v, stdin)
    }

    #[test]
    fn ac12_routine_actions_build_exactly_the_expected_argv() {
        let dir = "/tmp/r/.factory";
        assert_eq!(argv_of(&["routine", "list"]), ["/bin/efk", "routine", "list", "--json", "--dir", dir]);
        assert_eq!(argv_of(&["routine", "show", "nightly"]), ["/bin/efk", "routine", "show", "nightly", "--json", "--dir", dir]);
        assert_eq!(
            argv_of(&["routine", "preview", "--schedule", "0 9 * * 1", "--timezone", "America/Los_Angeles"]),
            ["/bin/efk", "routine", "preview", "--json", "--schedule", "0 9 * * 1", "--timezone", "America/Los_Angeles", "--dir", dir]
        );
        assert_eq!(argv_of(&["routine", "pause", "nightly"]), ["/bin/efk", "routine", "pause", "nightly", "--dir", dir]);
        for verb in ["approve", "resume"] {
            assert_eq!(
                argv_of(&["routine", verb, "nightly", "--confirm", "ab12cd34"]),
                ["/bin/efk", "routine", verb, "nightly", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]
            );
        }
        let add = act_in(&["routine", "add", "--file", "-"], Some("id: a")).expect("add");
        assert_eq!(add.argv, ["/bin/efk", "routine", "add", "-", "--dir", dir]);
        assert_eq!(add.stdin.as_deref(), Some("id: a"));
        let edit = act_in(&["routine", "edit", "nightly", "--file", "-"], Some("id: nightly")).expect("edit");
        assert_eq!(edit.argv, ["/bin/efk", "routine", "edit", "nightly", "-", "--dir", dir]);
        assert_eq!(edit.stdin.as_deref(), Some("id: nightly"));
    }

    #[test]
    fn ac12_routine_files_are_stdin_only_and_capped_at_64kb() {
        assert!(act_in(&["routine", "add", "--file", "-"], None).is_err());
        assert!(act_in(&["routine", "add", "--file", "/etc/passwd"], Some("x")).is_err());
        assert!(act_in(&["routine", "add"], Some("x")).is_err());
        assert!(act_in(&["routine", "add", "--file", "-"], Some(&"a".repeat(MAX_ROUTINE_BYTES))).is_ok());
        assert!(act_in(&["routine", "add", "--file", "-"], Some(&"a".repeat(MAX_ROUTINE_BYTES + 1))).is_err());
        assert!(act_in(&["routine", "edit", "n", "--file", "-"], Some(&"a".repeat(MAX_ROUTINE_BYTES + 1))).is_err());
        // stdin on a verb that takes none is refused
        assert!(act_in(&["routine", "pause", "n"], Some("x")).is_err());
        assert!(act_in(&["pending"], Some("x")).is_err());
    }

    #[test]
    fn task_auto_approve_is_human_only_and_validated() {
        let dir = "/tmp/r/.factory";
        assert_eq!(
            argv_of(&["task", "auto-approve", "T1", "on", "--up-to", "irreversible"]),
            ["/bin/efk", "task", "auto-approve", "T1", "on", "--up-to", "irreversible", "--via", "app", "--dir", dir]
        );
        assert_eq!(
            argv_of(&["task", "auto-approve", "T1", "on", "--up-to", "irreversible", "--confirm", "tok1"]),
            ["/bin/efk", "task", "auto-approve", "T1", "on", "--up-to", "irreversible", "--confirm", "tok1", "--via", "app", "--dir", dir]
        );
        for bad in [
            &["task", "auto-approve", "T1", "maybe"][..],
            &["task", "auto-approve", "T1", "on", "--up-to", "everything"],
            &["task", "auto-approve", "T1", "on", "--via", "app"],
            &["task", "auto-approve", "T1", "on", "--quote", "y"],
            &["task", "auto-approve", "-x", "on"],
            &["task", "auto-approve", "T1"],
        ] {
            assert_eq!(act(bad).expect_err("rejected").code, "ACTION_REJECTED", "{bad:?}");
        }
    }

    #[test]
    fn ac12_routine_approval_cannot_be_forged_or_widened() {
        assert!(act(&["routine", "approve", "n", "--confirm", "ab12cd34", "--via", "app"]).is_err());
        assert!(act(&["routine", "approve", "n", "--confirm", "ab12cd34", "--quote", "y"]).is_err());
        assert!(act(&["routine", "approve", "n"]).is_err());
        assert!(act(&["routine", "resume", "n"]).is_err());
        assert!(act(&["routine", "pause", "n", "--confirm", "t"]).is_err());
        assert!(act(&["routine", "preview"]).is_err());
        assert!(act(&["routine", "preview", "--schedule", "--dir"]).is_err());
        assert!(act(&["routine", "preview", "--schedule", "* * * * *", "--timezone", "../x y"]).is_err());
        assert!(act(&["routine", "show", "-x"]).is_err());
        assert!(act(&["routine", "delete", "n"]).is_err());
        assert!(act(&["routine"]).is_err());
    }

    #[test]
    fn reply_takes_the_answer_on_stdin_only() {
        let dir = "/tmp/r/.factory";
        let a = act_in(&["reply", "p.a", "--stdin"], Some("Use 4747.")).expect("reply");
        assert_eq!(a.argv, ["/bin/efk", "reply", "p.a", "--stdin", "--dir", dir]);
        assert_eq!(a.stdin.as_deref(), Some("Use 4747."));
        for bad in [&["reply", "p.a", "Use 4747."][..], &["reply", "p.a"], &["reply", "--stdin"], &["reply", "p.a", "--stdin", "--dir", "/tmp"]] {
            assert!(act_in(bad, Some("x")).is_err(), "{bad:?}");
        }
        assert!(act_in(&["reply", "p.a", "--stdin"], None).is_err(), "stdin is required");
    }

    #[test]
    fn ac6_ask_takes_its_request_on_stdin_only() {
        let dir = "/tmp/r/.factory";
        let a = act_in(&["ask", "--file", "-"], Some("build x")).expect("ask");
        assert_eq!(a.argv, ["/bin/efk", "ask", "--file", "-", "--dir", dir]);
        assert_eq!(a.stdin.as_deref(), Some("build x"));
        let a = act_in(&["ask", "--file", "-", "--id", "my-plan"], Some("build x")).expect("ask id");
        assert_eq!(a.argv, ["/bin/efk", "ask", "--file", "-", "--id", "my-plan", "--dir", dir]);
        // `a:b` passes Rust's id check; Go rejects it with USAGE.
        assert!(act_in(&["ask", "--file", "-", "--id", "a:b"], Some("x")).is_ok());
        for bad in [
            &["ask", "--file", "-", "--id", "-x"][..],
            &["ask", "--file", "-", "--id", "a b"],
            &["ask", "--file", "-", "--quote", "y"],
            &["ask", "--file", "-", "--via", "app"],
            &["ask", "--file", "-", "--dir", "/tmp"],
            &["ask", "free text"],
            &["ask", "--file", "/etc/passwd"],
            &["ask"],
            &["ask", "--file", "-", "--file", "-"],
        ] {
            let e = act_in(bad, Some("x")).expect_err("rejected");
            assert_eq!(e.code, "ACTION_REJECTED", "{bad:?}");
        }
        assert_eq!(act_in(&["ask", "--file", "-"], None).expect_err("no stdin").code, "ACTION_REJECTED");
        assert!(act_in(&["ask", "--file", "-"], Some(&"a".repeat(MAX_ROUTINE_BYTES))).is_ok());
        assert_eq!(act_in(&["ask", "--file", "-"], Some(&"a".repeat(MAX_ROUTINE_BYTES + 1))).expect_err("big").code, "ACTION_REJECTED");
        let spec = ACTIONS.iter().find(|a| a.words == ["ask"]).expect("spec");
        assert!(!spec.approval);
    }

    #[test]
    fn plan_approve_autonomous_specs_build_exact_argv() {
        let dir = "/tmp/r/.factory";
        assert_eq!(
            argv_of(&["plan", "approve", "p1", "--autonomous", "--up-to", "reversible"]),
            ["/bin/efk", "plan", "approve", "p1", "--autonomous", "--up-to", "reversible", "--via", "app", "--dir", dir]
        );
        assert_eq!(
            argv_of(&["plan", "approve", "p1", "--autonomous", "--up-to", "reversible", "--confirm", "ab12cd34"]),
            ["/bin/efk", "plan", "approve", "p1", "--autonomous", "--up-to", "reversible", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]
        );
        assert_eq!(argv_of(&["plan", "approve", "p1", "--confirm", "ab12cd34"]), ["/bin/efk", "plan", "approve", "p1", "--confirm", "ab12cd34", "--via", "app", "--dir", dir]);
        for bad in [
            &["plan", "approve", "p1", "--autonomous", "--up-to", "everything"][..],
            &["plan", "approve", "p1", "--autonomous", "--autonomous"],
            &["plan", "approve", "p1", "--autonomous", "--via", "app"],
            &["plan", "approve", "p1", "--autonomous", "--quote", "y"],
            &["plan", "approve", "p1", "--up-to"],
        ] {
            assert!(act(bad).is_err(), "{bad:?}");
        }
        // Requests never carry autonomy: no allowlisted `ask` takes --autonomous.
        for bad in [
            &["ask", "--autonomous", "--file", "-", "--up-to", "reversible"][..],
            &["ask", "--autonomous", "--file", "-", "--up-to", "reversible", "--confirm", "ab12cd34"],
            &["ask", "--autonomous", "--probe"],
            &["ask", "--file", "-", "--autonomous"],
        ] {
            assert!(act_in(bad, Some("x")).is_err(), "{bad:?}");
        }
        assert!(act(&["ask", "--autonomous", "--probe"]).is_err());
        assert!(ACTIONS.iter().all(|a| a.words.first() != Some(&"ask") || a.words == ["ask"]));
        assert!(!ACTIONS.iter().find(|a| a.words == ["ask"]).unwrap().approval);
    }

    #[test]
    fn plan_revise_is_one_bare_verb_with_an_optional_note() {
        let dir = "/tmp/r/.factory";
        assert_eq!(argv_of(&["plan", "revise", "p1"]), ["/bin/efk", "plan", "revise", "p1", "--dir", dir]);
        assert_eq!(
            argv_of(&["plan", "revise", "p1", "--note", "  answer b2  "]),
            ["/bin/efk", "plan", "revise", "p1", "--note", "answer b2", "--dir", dir]
        );
        for bad in [
            vec!["plan", "revise"],
            vec!["plan", "revise", "p1", "--note", ""],
            vec!["plan", "revise", "p1", "--note", "  "],
            vec!["plan", "revise", "p1", "--confirm", "ab12cd34"],
            vec!["plan", "revise", "p1", "--via", "app"],
            vec!["plan", "revise", "p1", "--quote", "y"],
            vec!["plan", "revise", "p1", "--dir", "/x"],
        ] {
            assert!(act(&bad).is_err(), "{bad:?}");
        }
        let long = "x".repeat(501);
        assert!(act(&["plan", "revise", "p1", "--note", &long]).is_err());
        let plan: Vec<_> = ACTIONS.iter().filter(|a| a.words[0] == "plan").map(|a| a.words[1]).collect();
        assert_eq!(plan, ["show", "approve", "reject", "revise"]);
        assert!(!ACTIONS.iter().find(|a| a.words == ["plan", "revise"]).unwrap().approval);
    }

    #[test]
    fn ac12_routine_verbs_added_are_exactly_the_eight() {
        let routine: Vec<_> = ACTIONS.iter().filter(|a| a.words[0] == "routine").map(|a| a.words[1]).collect();
        assert_eq!(routine, ["list", "show", "preview", "add", "edit", "approve", "resume", "pause"]);
        let approvals: Vec<_> = ACTIONS.iter().filter(|a| a.words[0] == "routine" && a.approval).map(|a| a.words[1]).collect();
        assert_eq!(approvals, ["approve", "resume"]);
    }

    fn diag_out(status: i32, stdout: &str, stderr: &str) -> Result<CommandOutput, String> {
        Ok(CommandOutput { status, stdout: stdout.to_string(), stderr: stderr.to_string() })
    }

    #[test]
    fn ac6_diagnostics_is_a_read_only_action_with_no_args() {
        let spec = build_action(Path::new("/bin/efk"), "/r", &["diagnostics".to_string()], None).expect("diagnostics");
        assert_eq!(spec.argv, ["/bin/efk", "diagnostics", "--dir", "/r/.factory"]);
        assert!(build_action(Path::new("/bin/efk"), "/r", &["diagnostics".to_string(), "x".to_string()], None).is_err());
        let a = ACTIONS.iter().find(|a| a.words == ["diagnostics"]).expect("spec");
        assert!(!a.approval);
    }

    #[test]
    fn ac6_diagnostics_exit_codes() {
        let spec = CommandSpec { argv: vec!["efk".into()], cwd: None, stdin: None };
        let env = HashMap::new();
        let good = r#"{"status":"fail","checks":[{"id":"gh","status":"fail","detail":"d","fix":"f"}]}"#;
        let run = |out| {
            let r = Arc::new(FakeRunner::default());
            r.push(out);
            run_diagnostics(r, &spec, &env)
        };
        assert_eq!(run(diag_out(0, good, "")).expect("exit 0")["status"], "fail");
        assert_eq!(run(diag_out(1, good, "")).expect("exit 1")["checks"][0]["id"], "gh");
        assert!(run(diag_out(1, "not json", "boom")).is_err());
        assert!(run(diag_out(1, "{}", "boom")).is_err());
        assert_eq!(run(diag_out(2, good, "boom")).expect_err("exit 2").code, "COMMAND_FAILED");
    }

    fn test_ctx(runner: Arc<dyn CommandRunner>, slot: RemoteSlot, remote_file: PathBuf) -> AppCtx {
        AppCtx {
            runner,
            watchers_file: PathBuf::new(),
            watch_log_dir: PathBuf::new(),
            app_data_dir: PathBuf::new(),
            watches: Mutex::new(WatchState::default()),
            shell_path: Mutex::new(None),
            restart_retry_running: Mutex::new(false),
            efk_sync: Arc::new((Mutex::new(efksync::SyncOutcome::InSync), Condvar::new())),
            remote: Mutex::new(slot),
            remote_file,
        }
    }

    fn saved_with(bin: &str, host: &str, address: &str) -> remote::Saved {
        remote::Saved {
            conn: remote::Conn { address: address.to_string(), fingerprint: "a".repeat(64), token: "b".repeat(64) },
            identity: remote::Identity { v: 1, efk_bin: bin.to_string(), version: "1.0.0".to_string(), build: "abc1234".to_string(), hostname: host.to_string() },
        }
    }

    #[test]
    fn efk_target_local_requires_installed() {
        if installed_path().exists() {
            return;
        }
        let ctx = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot::default(), PathBuf::new());
        let err = efk_target(&ctx).err().expect("not installed");
        assert_eq!(err.code, "NOT_INSTALLED");
    }

    #[test]
    fn efk_target_remote_uses_saved_bin() {
        let fake = Arc::new(FakeRunner::default());
        fake.push(Ok(CommandOutput {
            status: 0,
            stdout: r#"{"factories":[{"id":"f1","root":"/srv/r","valid":true,"missing":false}],"factories_path":"/p"}"#.to_string(),
            stderr: String::new(),
        }));
        let fake_dyn: Arc<dyn CommandRunner> = fake.clone();
        let slot = RemoteSlot { saved: Some(saved_with("/srv/efk", "ms-a2", "ms-a2:7643")), runner: Some(fake_dyn.clone()) };
        let local: Arc<dyn CommandRunner> = Arc::new(FakeRunner::default());
        let ctx = test_ctx(local, slot, PathBuf::new());
        let (runner, bin) = efk_target(&ctx).expect("remote target");
        assert!(Arc::ptr_eq(&runner, &fake_dyn));
        assert_eq!(bin, PathBuf::from("/srv/efk"));
        let row = resolve_factory(&ctx, runner, &bin, "f1").expect("row");
        assert_eq!(row.root, "/srv/r");
        assert_eq!(fake.calls.lock().expect("calls")[0].argv, vec!["/srv/efk", "factories", "--json"]);
    }

    #[test]
    fn remote_mode_watch_unsupported() {
        let slot = RemoteSlot { saved: Some(saved_with("/srv/efk", "ms-a2", "ms-a2:7643")), runner: None };
        let ctx = test_ctx(Arc::new(FakeRunner::default()), slot, PathBuf::new());
        assert!(is_remote(&ctx));
        assert_eq!(remote_unsupported().code, "REMOTE_UNSUPPORTED");
        let local = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot::default(), PathBuf::new());
        assert!(!is_remote(&local));
    }

    #[test]
    fn remote_mode_factories_skips_restart_retry() {
        let slot = RemoteSlot { saved: Some(saved_with("/srv/efk", "ms-a2", "ms-a2:7643")), runner: None };
        let remote_ctx = test_ctx(Arc::new(FakeRunner::default()), slot, PathBuf::new());
        assert!(!should_retry_restarts(&remote_ctx));
        let local = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot::default(), PathBuf::new());
        assert!(should_retry_restarts(&local));
    }

    fn ok_out(stdout: &str) -> Result<CommandOutput, String> {
        Ok(CommandOutput { status: 0, stdout: stdout.to_string(), stderr: String::new() })
    }

    /// This computer's efk, as `check_installed_exists` would find it.
    fn fake_installed() -> Result<PathBuf, ApiError> {
        Ok(PathBuf::from("/bin/efk"))
    }

    #[test]
    fn local_mode_setup_probe_runs_on_this_computers_runner() {
        let dir = fs::canonicalize(scratch_dir("local-probe")).expect("canon");
        fs::create_dir_all(dir.join(".git")).expect("git");
        let fake = Arc::new(FakeRunner::default());
        let rows = json!({ "factories": [{ "id": "f1", "root": dir.display().to_string(), "valid": true, "missing": false }], "factories_path": "/p" });
        fake.push(ok_out(&rows.to_string()));
        let ctx = test_ctx(fake.clone(), RemoteSlot::default(), PathBuf::new());
        let v = setup_probe_with(&ctx, &dir.display().to_string(), fake_installed).expect("probe runs");
        assert_eq!(v["root"], json!(dir.display().to_string()));
        assert_eq!(v["git"], json!(true));
        assert_eq!(v["registered_id"], json!("f1"));
        let calls = fake.calls.lock().expect("calls");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].argv, ["/bin/efk", "factories", "--json"]);
        drop(calls);
        assert!(fake.envs.lock().expect("envs")[0].contains_key("PATH"), "the child gets the app's env");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_mode_setup_action_runs_on_this_computers_runner() {
        let dir = fs::canonicalize(scratch_dir("local-action")).expect("canon");
        let root = dir.display().to_string();
        let factory_dir = format!("{root}/.factory");
        // The folder as a picker may spell it: every command still gets the canonical path.
        let picked = format!("{root}/.");
        let fake = Arc::new(FakeRunner::default());
        fake.push(ok_out(r#"{"mode":"folder"}"#));
        fake.push(ok_out(r#"{"answered":"goals"}"#));
        let ctx = test_ctx(fake.clone(), RemoteSlot::default(), PathBuf::new());
        let init = setup_action_with(&ctx, &picked, &sv(&["init", "--mode", "folder"]), None, fake_installed).expect("init runs");
        assert_eq!(init, json!({ "mode": "folder" }));
        let answer = setup_action_with(&ctx, &picked, &sv(&["interview", "answer", "goals", "--stdin"]), Some("-- ship small PRs\n"), fake_installed).expect("answer runs");
        assert_eq!(answer, json!({ "answered": "goals" }));
        let calls = fake.calls.lock().expect("calls");
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].argv, ["/bin/efk", "init", "--mode", "folder", "--dir", factory_dir.as_str()]);
        assert_eq!(calls[0].cwd.as_deref(), Some(root.as_str()));
        assert_eq!(calls[0].stdin, None);
        assert_eq!(calls[1].argv, ["/bin/efk", "interview", "answer", "goals", "--stdin", "--dir", factory_dir.as_str()]);
        assert_eq!(calls[1].stdin.as_deref(), Some("-- ship small PRs\n"));
        drop(calls);
        let envs = fake.envs.lock().expect("envs");
        assert!(envs.len() == 2 && envs.iter().all(|e| e.contains_key("PATH")), "the child gets the app's env");
        drop(envs);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_mode_setup_errors_come_in_the_old_order() {
        let dir = fs::canonicalize(scratch_dir("local-order")).expect("canon");
        let root = dir.display().to_string();
        let fake = Arc::new(FakeRunner::default());
        let ctx = test_ctx(fake.clone(), RemoteSlot::default(), PathBuf::new());
        let not_installed = || Err(ApiError::new("NOT_INSTALLED", "EFK is not installed"));
        let rejected = sv(&["apply", "--confirm", "t"]);
        // Not installed comes first, then the folder, then the argv.
        assert_eq!(setup_probe_with(&ctx, "relative/dir", not_installed).expect_err("not installed").code, "NOT_INSTALLED");
        assert_eq!(setup_action_with(&ctx, "relative/dir", &rejected, None, not_installed).expect_err("not installed").code, "NOT_INSTALLED");
        assert_eq!(setup_probe_with(&ctx, "relative/dir", fake_installed).expect_err("bad folder").code, "SETUP_ROOT_INVALID");
        assert_eq!(setup_action_with(&ctx, "relative/dir", &rejected, None, fake_installed).expect_err("bad folder").code, "SETUP_ROOT_INVALID");
        assert_eq!(setup_action_with(&ctx, &root, &rejected, None, fake_installed).expect_err("rejected").code, "ACTION_REJECTED");
        assert!(fake.calls.lock().expect("calls").is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// The app connected to another computer. The saved connection loaded at launch has no runner
    /// yet (`None`, as `remote_mode_watch_unsupported` sets it up); the first command that uses it
    /// builds one (`Some`). `local` is this computer's runner.
    fn remote_mode_ctx(local: Arc<dyn CommandRunner>, remote_runner: Option<Arc<dyn CommandRunner>>) -> AppCtx {
        let slot = RemoteSlot { saved: Some(saved_with("/srv/efk", "ms-a2", "ms-a2:7643")), runner: remote_runner };
        let ctx = test_ctx(local, slot, PathBuf::new());
        assert!(is_remote(&ctx));
        ctx
    }

    fn never_looked_up() -> Result<PathBuf, ApiError> {
        panic!("remote mode refuses before it looks for the installed efk")
    }

    fn assert_remote_unsupported(err: &ApiError) {
        assert_eq!(err.code, "REMOTE_UNSUPPORTED");
        assert_eq!(err.message, "This action runs only on the computer that hosts the factory");
    }

    #[test]
    fn remote_mode_setup_probe_unsupported() {
        let dir = scratch_dir("remote-probe");
        let root = dir.display().to_string();
        for remote_runner_built in [false, true] {
            let (local, remote) = (Arc::new(FakeRunner::default()), Arc::new(FakeRunner::default()));
            // Either runner could answer, so a probe that ran on one of them would come back Ok.
            local.push(ok_out(r#"{"factories":[],"factories_path":"/p"}"#));
            remote.push(ok_out(r#"{"factories":[],"factories_path":"/p"}"#));
            let ctx = remote_mode_ctx(local.clone(), remote_runner_built.then(|| remote.clone() as Arc<dyn CommandRunner>));
            assert_remote_unsupported(&setup_probe_with(&ctx, &root, never_looked_up).expect_err("remote mode refuses"));
            // The folder is not looked at first: a bad one gets the same answer.
            assert_remote_unsupported(&setup_probe_with(&ctx, "relative/dir", never_looked_up).expect_err("bad folder"));
            assert!(local.calls.lock().expect("calls").is_empty(), "ran on this computer");
            assert!(remote.calls.lock().expect("calls").is_empty(), "ran on the remote computer");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_mode_setup_action_unsupported() {
        let dir = scratch_dir("remote-action");
        let root = dir.display().to_string();
        let verbs: [(&[&str], Option<&str>); 3] = [
            (&["init", "--mode", "folder"], None),
            (&["interview", "answer", "goals", "--stdin"], Some("-- ship small PRs\n")),
            (&["daemon", "install"], None),
        ];
        for remote_runner_built in [false, true] {
            let (local, remote) = (Arc::new(FakeRunner::default()), Arc::new(FakeRunner::default()));
            // Either runner could answer, so an action that ran on one of them would come back Ok.
            for _ in 0..verbs.len() {
                local.push(ok_out("{}"));
                remote.push(ok_out("{}"));
            }
            let ctx = remote_mode_ctx(local.clone(), remote_runner_built.then(|| remote.clone() as Arc<dyn CommandRunner>));
            for (argv, stdin) in verbs {
                assert_remote_unsupported(&setup_action_with(&ctx, &root, &sv(argv), stdin, never_looked_up).expect_err(&format!("{argv:?} refused")));
            }
            // Neither the folder nor the argv is looked at first: a bad one gets the same answer,
            // an approval verb included.
            assert_remote_unsupported(&setup_action_with(&ctx, "relative/dir", &sv(&["interview", "start"]), None, never_looked_up).expect_err("bad folder"));
            assert_remote_unsupported(&setup_action_with(&ctx, &root, &sv(&["apply", "--confirm", "t"]), None, never_looked_up).expect_err("bad argv"));
            assert!(local.calls.lock().expect("calls").is_empty(), "ran on this computer");
            assert!(remote.calls.lock().expect("calls").is_empty(), "ran on the remote computer");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn setup_commands_follow_connect_and_disconnect() {
        let file = remote_tmp("setup-follow");
        let dir = fs::canonicalize(scratch_dir("follow")).expect("canon");
        let root = dir.display().to_string();
        let local = Arc::new(FakeRunner::default());
        let ctx = test_ctx(local.clone(), RemoteSlot::default(), file.clone());
        let rows = r#"{"factories":[],"factories_path":"/p"}"#;
        local.push(ok_out(rows));
        setup_probe_with(&ctx, &root, fake_installed).expect("not connected: runs here");
        let id = r#"{"v":1,"efk_bin":"/srv/efk","version":"2.0.0","build":"def","hostname":"host-b"}"#.to_string();
        connect_with(&ctx, saved_with("/srv/efk", "host-b", "host-b:7643").conn, id_fake(Ok((200, id)))).expect("connect");
        assert_remote_unsupported(&setup_probe_with(&ctx, &root, never_looked_up).expect_err("connected: refuses"));
        assert_remote_unsupported(&setup_action_with(&ctx, &root, &sv(&["init", "--mode", "folder"]), None, never_looked_up).expect_err("connected: refuses"));
        disconnect_with(&ctx);
        local.push(ok_out(rows));
        setup_probe_with(&ctx, &root, fake_installed).expect("disconnected: runs here again");
        assert_eq!(local.calls.lock().expect("calls").len(), 2, "only the two runs while not connected");
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn remote_mode_setup_refuses_before_the_efk_sync_wait() {
        let ctx = remote_mode_ctx(Arc::new(FakeRunner::default()), None);
        // `base_env` locks the startup efk sync state first (it waits there, up to 60 s, until the
        // sync is done). Poison that lock: a command that reached `base_env` before refusing panics.
        let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _held = ctx.efk_sync.0.lock().expect("efk sync lock");
            panic!("poisoning the efk sync lock on purpose");
        }));
        assert!(poisoned.is_err());
        assert_remote_unsupported(&setup_probe_with(&ctx, "relative/dir", never_looked_up).expect_err("probe refuses"));
        assert_remote_unsupported(&setup_action_with(&ctx, "relative/dir", &sv(&["interview", "start"]), None, never_looked_up).expect_err("action refuses"));
    }

    struct IdFake {
        reply: Mutex<Option<Result<(u16, String), String>>>,
    }

    impl remote::Transport for IdFake {
        fn send(&self, _method: &str, _path: &str, _body: Option<&Value>) -> Result<(u16, String), String> {
            self.reply.lock().expect("reply").take().expect("one reply")
        }
        fn address(&self) -> String {
            "fake:7643".to_string()
        }
    }

    fn id_fake(reply: Result<(u16, String), String>) -> Arc<dyn remote::Transport> {
        Arc::new(IdFake { reply: Mutex::new(Some(reply)) })
    }

    fn remote_tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("efk-remote-{name}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).expect("time").as_nanos()));
        fs::create_dir_all(&dir).expect("dir");
        dir.join("remote.json")
    }

    #[test]
    fn connect_failure_keeps_previous() {
        let file = remote_tmp("keep");
        let a = saved_with("/srv/efk", "host-a", "host-a:7643");
        remote::save(&file, &a).expect("save a");
        let before = fs::read(&file).expect("read");
        let ctx = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot { saved: Some(a.clone()), runner: None }, file.clone());
        let mut b = saved_with("/srv/efk", "host-b", "host-b:7643").conn;
        b.token = "c".repeat(64);
        let body = "{\"error_code\":\"REMOTE_UNAUTHORIZED\",\"message\":\"m\",\"remediation\":\"r\"}\n".to_string();
        let err = connect_with(&ctx, b, id_fake(Ok((401, body)))).expect_err("401");
        assert_eq!(err.code, "REMOTE_UNAUTHORIZED");
        assert_eq!(ctx.remote.lock().expect("slot").saved, Some(a));
        assert_eq!(fs::read(&file).expect("read"), before);
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn connect_success_swaps() {
        let file = remote_tmp("swap");
        let ctx = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot::default(), file.clone());
        let b = saved_with("/srv/efk", "host-b", "host-b:7643").conn;
        let id = r#"{"v":1,"efk_bin":"/srv/efk","version":"2.0.0","build":"def","hostname":"host-b"}"#.to_string();
        let v = connect_with(&ctx, b.clone(), id_fake(Ok((200, id)))).expect("connect");
        assert_eq!(v["mode"], "remote");
        assert_eq!(v["hostname"], "host-b");
        assert!(!v.to_string().contains(&b.token));
        assert!(!v.to_string().contains(&b.fingerprint));
        let slot = ctx.remote.lock().expect("slot");
        assert_eq!(slot.saved.as_ref().map(|s| s.conn.clone()), Some(b.clone()));
        assert!(slot.runner.is_some());
        drop(slot);
        assert_eq!(remote::load(&file).map(|s| s.conn), Some(b));
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn disconnect_removes_file() {
        let file = remote_tmp("forget");
        let a = saved_with("/srv/efk", "host-a", "host-a:7643");
        remote::save(&file, &a).expect("save");
        let ctx = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot { saved: Some(a), runner: None }, file.clone());
        assert_eq!(disconnect_with(&ctx), json!({"mode":"local"}));
        assert!(!file.exists());
        let slot = ctx.remote.lock().expect("slot");
        assert!(slot.saved.is_none() && slot.runner.is_none());
        drop(slot);
        let _ = fs::remove_dir_all(file.parent().expect("dir"));
    }

    #[test]
    fn status_probe_unreachable() {
        let a = saved_with("/srv/efk", "host-a", "127.0.0.1:1");
        let ctx = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot { saved: Some(a), runner: None }, PathBuf::new());
        let v = status_with_probe(&ctx);
        assert_eq!(v["mode"], "remote");
        assert_eq!(v["reachable"], json!(false));
        assert_eq!(v["error"]["code"], "REMOTE_UNREACHABLE");
        assert!(!v.to_string().contains(&"b".repeat(64)));
        let local = test_ctx(Arc::new(FakeRunner::default()), RemoteSlot::default(), PathBuf::new());
        assert_eq!(status_with_probe(&local), json!({"mode":"local"}));
    }
}
