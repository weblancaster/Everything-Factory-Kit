use crate::paths::installed_efk_path_for;
use crate::runner::{CommandOutput, CommandRunner, CommandSpec};
use crate::{ApiError, FactoryRow};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuildIdentity {
    pub build_num: i64,
    pub sha: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AvailableBuild {
    pub build_num: i64,
    pub sha: String,
    pub published_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateCheckResult {
    pub current: BuildIdentity,
    pub available: Option<AvailableBuild>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateWarning {
    pub step: u8,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateApplyResult {
    pub applied_build: i64,
    pub restarted: Vec<String>,
    pub deferred: Vec<String>,
    pub warnings: Vec<UpdateWarning>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LatestFeed {
    pub build_num: i64,
    pub sha: String,
    pub app_path: String,
    pub efk_sha256: String,
    pub published_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct FactoriesResponse {
    factories: Vec<FactoryRow>,
    factories_path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct DaemonStatus {
    running: bool,
    /// Absent on efk builds before the daemon heartbeat (`.factory/locks/daemon.tick`).
    #[serde(default)]
    last_tick_at: Option<String>,
    #[serde(default)]
    interval_sec: Option<i64>,
    #[serde(default)]
    in_flight: Option<InFlight>,
    #[serde(default)]
    service: Option<ServiceState>,
}

/// `in_flight` is an int (runs claimed on the board) on current efk, or the legacy `{produce, verify}` object.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
enum InFlight {
    Count(i64),
    Split {
        #[serde(default)]
        produce: i64,
        #[serde(default)]
        verify: i64,
    },
}

impl InFlight {
    fn total(&self) -> i64 {
        match self {
            Self::Count(n) => *n,
            Self::Split { produce, verify } => produce + verify,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct ServiceState {
    #[serde(default)]
    installed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Platform {
    Macos,
    Linux,
    Windows,
}

impl Platform {
    pub fn detect() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Linux
        }
    }

    pub fn key(&self) -> &'static str {
        match self {
            Self::Macos => "macos",
            Self::Linux => "linux",
            Self::Windows => "windows",
        }
    }
}

pub fn current_build() -> BuildIdentity {
    let build_num = option_env!("EFK_BUILD_NUM")
        .and_then(|raw| raw.parse::<i64>().ok())
        .unwrap_or(0);
    let sha = option_env!("EFK_BUILD_SHA").unwrap_or("").to_string();
    BuildIdentity { build_num, sha }
}

pub fn feed_dir_for(home: &str, env_feed: Option<String>) -> PathBuf {
    if let Some(raw) = env_feed {
        return PathBuf::from(raw);
    }
    PathBuf::from(home).join(".efk").join("updates")
}

pub fn check_for_update(current: BuildIdentity, home: &str, env_feed: Option<String>) -> Result<UpdateCheckResult, ApiError> {
    let feed = feed_dir_for(home, env_feed);
    let latest = read_latest_if_enabled(&feed)?;
    let available = latest.and_then(|row| {
        if row.build_num > current.build_num {
            Some(AvailableBuild {
                build_num: row.build_num,
                sha: row.sha,
                published_at: row.published_at,
            })
        } else {
            None
        }
    });

    Ok(UpdateCheckResult { current, available })
}

pub fn pending_restart_file(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("pending_restart.json")
}

pub fn load_pending_restart_ids(app_data_dir: &Path) -> Vec<String> {
    let path = pending_restart_file(app_data_dir);
    let body = match fs::read_to_string(&path) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str::<Vec<String>>(&body).unwrap_or_default()
}

pub fn save_pending_restart_ids(app_data_dir: &Path, ids: &[String]) {
    let path = pending_restart_file(app_data_dir);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = serde_json::to_string_pretty(ids).unwrap_or_else(|_| "[]".to_string());
    let _ = fs::write(path, payload);
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, ApiError> {
    let mut file = fs::File::open(path).map_err(|err| ApiError::new("UPDATE_CORRUPT", err.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 8192];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|err| ApiError::new("UPDATE_CORRUPT", err.to_string()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn read_latest_if_enabled(feed: &Path) -> Result<Option<LatestFeed>, ApiError> {
    if !feed.exists() {
        return Ok(None);
    }
    if !feed.join("enabled").exists() {
        return Ok(None);
    }
    let latest_path = feed.join("latest.json");
    if !latest_path.exists() {
        return Ok(None);
    }
    let body = fs::read_to_string(&latest_path).map_err(|err| ApiError::new("PARSE_FAILED", err.to_string()))?;
    serde_json::from_str::<LatestFeed>(&body)
        .map(Some)
        .map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse latest.json"))
}

fn run_json(runner: Arc<dyn CommandRunner>, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<Value, ApiError> {
    let out = runner
        .run(spec, env)
        .map_err(|err| ApiError::new("COMMAND_FAILED", err))?;
    if out.status != 0 {
        return Err(ApiError::new("COMMAND_FAILED", out.stderr));
    }
    serde_json::from_str::<Value>(&out.stdout).map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse JSON output"))
}

fn installed_path(platform: &Platform, home: &str) -> PathBuf {
    let local = std::env::var("LOCALAPPDATA").ok();
    PathBuf::from(installed_efk_path_for(platform.key(), home, local.as_deref()))
}

/// `Some(true)` when the last tick is older than 3 intervals, `None` when efk sent no usable tick.
fn stale(now_ms: i64, status: &DaemonStatus) -> Option<bool> {
    let interval = status.interval_sec.unwrap_or(30).max(1);
    let last_tick_ms = Date::parse_iso(status.last_tick_at.as_deref()?)?;
    Some(now_ms - last_tick_ms > 3 * interval * 1000)
}

/// Restart a stopped or idle daemon, or a hung one (work in flight, stale tick). Defer only a
/// daemon that is mid-task; an unknown tick never blocks a restart.
fn can_restart(status: &DaemonStatus, now_ms: i64) -> bool {
    let busy = status.in_flight.as_ref().map(InFlight::total).unwrap_or(0) > 0;
    !status.running || !busy || stale(now_ms, status) == Some(true)
}

struct Date;
impl Date {
    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    fn parse_iso(raw: &str) -> Option<i64> {
        if raw.trim().is_empty() {
            return None;
        }
        let t = time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339).ok()?;
        i64::try_from(t.unix_timestamp_nanos() / 1_000_000).ok()
    }
}

fn copy_dir_recursive(from: &Path, to: &Path) -> Result<(), ApiError> {
    if !from.is_dir() {
        return Err(ApiError::new("UPDATE_COPY_FAILED", format!("{} is not a directory", from.display())));
    }
    fs::create_dir_all(to).map_err(|err| ApiError::new("UPDATE_COPY_FAILED", err.to_string()))?;
    for entry in fs::read_dir(from).map_err(|err| ApiError::new("UPDATE_COPY_FAILED", err.to_string()))? {
        let entry = entry.map_err(|err| ApiError::new("UPDATE_COPY_FAILED", err.to_string()))?;
        let src_path = entry.path();
        let dst_path = to.join(entry.file_name());
        let file_type = entry
            .file_type()
            .map_err(|err| ApiError::new("UPDATE_COPY_FAILED", err.to_string()))?;
        if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            fs::copy(&src_path, &dst_path).map_err(|err| ApiError::new("UPDATE_COPY_FAILED", err.to_string()))?;
        }
    }
    Ok(())
}

fn ensure_parent_writable(parent: &Path) -> Result<(), ApiError> {
    let probe = parent.join(format!(".efk-write-{}", std::process::id()));
    fs::write(&probe, b"ok").map_err(|_| ApiError::new("UPDATE_NOT_WRITABLE", "App directory is not writable"))?;
    let _ = fs::remove_file(probe);
    Ok(())
}

fn cleanup_swap_leftovers(parent: &Path, app_name: &str) {
    let _ = fs::remove_dir_all(parent.join(format!(".{app_name}.new")));
    let _ = fs::remove_dir_all(parent.join(format!(".{app_name}.old")));
}

fn normalize_unique(ids: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
    out
}

fn parse_factories(value: Value) -> Result<Vec<FactoryRow>, ApiError> {
    let parsed: FactoriesResponse = serde_json::from_value(value).map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse factories JSON"))?;
    Ok(parsed.factories)
}

fn parse_daemon_status(value: Value) -> Result<DaemonStatus, ApiError> {
    serde_json::from_value(value).map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse daemon status JSON"))
}

fn build_factories(installed: &Path) -> CommandSpec {
    CommandSpec {
        argv: vec![installed.display().to_string(), "factories".to_string(), "--json".to_string()],
        cwd: None,
        stdin: None,
    }
}

fn build_daemon_status(installed: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed.display().to_string(), "daemon".to_string(), "status".to_string()],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

fn build_daemon_uninstall(installed: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed.display().to_string(), "daemon".to_string(), "uninstall".to_string()],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

fn build_daemon_install(installed: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![
            installed.display().to_string(),
            "daemon".to_string(),
            "install".to_string(),
            "--efk-bin".to_string(),
            installed.display().to_string(),
        ],
        cwd: Some(root.to_string()),
        stdin: None,
    }
}

fn run_spec(runner: Arc<dyn CommandRunner>, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<CommandOutput, ApiError> {
    let out = runner
        .run(spec, env)
        .map_err(|err| ApiError::new("COMMAND_FAILED", err))?;
    if out.status != 0 {
        return Err(ApiError::new("COMMAND_FAILED", out.stderr));
    }
    Ok(out)
}

pub fn retry_pending_restarts(
    runner: Arc<dyn CommandRunner>,
    env: HashMap<String, String>,
    app_data_dir: &Path,
    platform: Platform,
    home: &str,
    rows: &[FactoryRow],
) -> Result<Vec<String>, ApiError> {
    let pending = load_pending_restart_ids(app_data_dir);
    if pending.is_empty() {
        return Ok(Vec::new());
    }

    let pending_set: HashSet<String> = pending.iter().cloned().collect();
    let targets: Vec<FactoryRow> = rows.iter().filter(|row| pending_set.contains(&row.id)).cloned().collect();
    if targets.is_empty() {
        return Ok(Vec::new());
    }

    let installed = installed_path(&platform, home);
    let mut restarted = Vec::new();
    let mut still_pending = Vec::new();

    for row in targets {
        let status = parse_daemon_status(run_json(runner.clone(), &build_daemon_status(&installed, &row.root), &env)?)?;
        if can_restart(&status, Date::now_ms()) {
            run_spec(runner.clone(), &build_daemon_uninstall(&installed, &row.root), &env)?;
            run_spec(runner.clone(), &build_daemon_install(&installed, &row.root), &env)?;
            restarted.push(row.id);
        } else {
            still_pending.push(row.id);
        }
    }

    let restarted_set: HashSet<String> = restarted.iter().cloned().collect();
    for id in pending {
        if !restarted_set.contains(&id) && !still_pending.contains(&id) {
            still_pending.push(id);
        }
    }

    save_pending_restart_ids(app_data_dir, &normalize_unique(still_pending));
    Ok(restarted)
}

/// Daemons restarted, deferred (busy or failed) and per-factory warnings after the efk binary changed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct DaemonRestarts {
    pub restarted: Vec<String>,
    pub deferred: Vec<String>,
    pub warnings: Vec<UpdateWarning>,
    /// `{id, status, decision}` per factory: the `efk daemon status` JSON that drove each choice.
    pub decisions: Vec<Value>,
}

/// Reinstalls the daemon of every registered factory whose service is installed so it runs the new
/// `installed` efk. Busy daemons (work in flight, fresh tick) are deferred, never interrupted.
pub fn restart_factory_daemons(runner: Arc<dyn CommandRunner>, env: &HashMap<String, String>, installed: &Path, step: u8) -> DaemonRestarts {
    let mut restarted = Vec::new();
    let mut deferred = Vec::new();
    let mut warnings = Vec::new();
    let mut decisions = Vec::new();
    let factories_result = run_json(runner.clone(), &build_factories(&installed), env);
    if let Ok(factories_json) = factories_result {
        if let Ok(factories) = parse_factories(factories_json) {
            for row in factories {
                let status_json = match run_json(runner.clone(), &build_daemon_status(&installed, &row.root), env) {
                    Ok(v) => v,
                    Err(err) => {
                        warnings.push(UpdateWarning {
                            step,
                            code: err.code,
                            message: format!("{}: {}", row.id, err.message),
                        });
                        deferred.push(row.id);
                        continue;
                    }
                };
                let raw_status = status_json.clone();
                let status = match parse_daemon_status(status_json) {
                    Ok(v) => v,
                    Err(err) => {
                        warnings.push(UpdateWarning {
                            step,
                            code: err.code,
                            message: format!("{}: {}", row.id, err.message),
                        });
                        deferred.push(row.id);
                        continue;
                    }
                };

                if !status.service.as_ref().map(|s| s.installed).unwrap_or(false) {
                    decisions.push(json!({"id": row.id, "status": raw_status, "decision": "skipped"}));
                    continue;
                }

                let restart = can_restart(&status, Date::now_ms());
                decisions.push(json!({"id": row.id, "status": raw_status, "decision": if restart { "restart" } else { "defer" }}));
                if restart {
                    if let Err(err) = run_spec(runner.clone(), &build_daemon_uninstall(&installed, &row.root), env) {
                        warnings.push(UpdateWarning {
                            step,
                            code: err.code,
                            message: format!("{}: {}", row.id, err.message),
                        });
                        deferred.push(row.id);
                        continue;
                    }
                    if let Err(err) = run_spec(runner.clone(), &build_daemon_install(&installed, &row.root), env) {
                        warnings.push(UpdateWarning {
                            step,
                            code: err.code,
                            message: format!("{}: {}", row.id, err.message),
                        });
                        deferred.push(row.id);
                        continue;
                    }
                    restarted.push(row.id);
                } else {
                    deferred.push(row.id);
                }
            }
        }
    }

    DaemonRestarts { restarted, deferred, warnings, decisions }
}

pub fn apply_update(
    runner: Arc<dyn CommandRunner>,
    env: HashMap<String, String>,
    platform: Platform,
    home: &str,
    app_data_dir: &Path,
    current_exe: &Path,
) -> Result<UpdateApplyResult, ApiError> {
    if platform != Platform::Macos {
        return Err(ApiError::new("UNSUPPORTED_OS", "update_apply is supported on macOS only"));
    }

    let feed = feed_dir_for(home, std::env::var("EFK_UPDATE_FEED").ok());
    let latest = read_latest_if_enabled(&feed)?.ok_or_else(|| ApiError::new("UPDATE_NOT_AVAILABLE", "No update feed available"))?;

    let source_app = PathBuf::from(&latest.app_path);
    let source_efk = source_app.join("Contents").join("MacOS").join("efk");
    let got = sha256_file(&source_efk)?;
    if got != latest.efk_sha256 {
        return Err(ApiError::new("UPDATE_CORRUPT", "Update bundle failed integrity check"));
    }

    let current_bundle = current_exe
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or_else(|| ApiError::new("COMMAND_FAILED", "Could not resolve current app bundle"))?
        .to_path_buf();

    let parent = current_bundle
        .parent()
        .ok_or_else(|| ApiError::new("COMMAND_FAILED", "Could not resolve app parent directory"))?
        .to_path_buf();
    ensure_parent_writable(&parent)?;

    let app_name = current_bundle
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("EFK.app")
        .to_string();
    let new_path = parent.join(format!(".{app_name}.new"));
    let old_path = parent.join(format!(".{app_name}.old"));

    cleanup_swap_leftovers(&parent, &app_name);

    copy_dir_recursive(&source_app, &new_path)?;

    fs::rename(&current_bundle, &old_path).map_err(|err| ApiError::new("UPDATE_SWAP_FAILED", err.to_string()))?;

    if cfg!(test) && std::env::var("EFK_TEST_FAIL_SECOND_RENAME").ok().as_deref() == Some("1") {
        let _ = fs::rename(&old_path, &current_bundle);
        let _ = fs::remove_dir_all(&new_path);
        return Err(ApiError::new("UPDATE_SWAP_FAILED", "Injected second rename failure"));
    }

    if let Err(err) = fs::rename(&new_path, &current_bundle) {
        let _ = fs::rename(&old_path, &current_bundle);
        let _ = fs::remove_dir_all(&new_path);
        return Err(ApiError::new("UPDATE_SWAP_FAILED", err.to_string()));
    }

    let mut warnings = Vec::new();
    if cfg!(test) && std::env::var("EFK_TEST_FAIL_REMOVE_OLD").ok().as_deref() == Some("1") {
        warnings.push(UpdateWarning {
            step: 3,
            code: "CLEANUP_FAILED".to_string(),
            message: "Injected old bundle cleanup failure".to_string(),
        });
    } else if let Err(err) = fs::remove_dir_all(&old_path) {
        warnings.push(UpdateWarning {
            step: 3,
            code: "CLEANUP_FAILED".to_string(),
            message: err.to_string(),
        });
    }

    let mut deferred = Vec::new();
    let mut restarted = Vec::new();

    let new_bundle_efk = current_bundle.join("Contents").join("MacOS").join("efk");
    let install_spec = CommandSpec {
        argv: vec![
            new_bundle_efk.display().to_string(),
            "install-self".to_string(),
            "--json".to_string(),
            "--to".to_string(),
            installed_path(&platform, home)
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .display()
                .to_string(),
        ],
        cwd: None,
        stdin: None,
    };
    if let Err(err) = run_spec(runner.clone(), &install_spec, &env) {
        warnings.push(UpdateWarning {
            step: 4,
            code: err.code,
            message: err.message,
        });
    }

    let installed = installed_path(&platform, home);
    let restarts = restart_factory_daemons(runner.clone(), &env, &installed, 5);
    restarted.extend(restarts.restarted);
    deferred.extend(restarts.deferred);
    warnings.extend(restarts.warnings);

    deferred = normalize_unique(deferred);
    save_pending_restart_ids(app_data_dir, &deferred);

    Ok(UpdateApplyResult {
        applied_build: latest.build_num,
        restarted,
        deferred,
        warnings,
    })
}

pub fn check_value(current: BuildIdentity, home: &str, env_feed: Option<String>) -> Result<Value, ApiError> {
    let result = check_for_update(current, home, env_feed)?;
    serde_json::to_value(result).map_err(|err| ApiError::new("PARSE_FAILED", err.to_string()))
}

pub fn apply_value(
    runner: Arc<dyn CommandRunner>,
    env: HashMap<String, String>,
    platform: Platform,
    home: &str,
    app_data_dir: &Path,
    current_exe: &Path,
) -> Result<Value, ApiError> {
    let out = apply_update(runner, env, platform, home, app_data_dir, current_exe)?;
    serde_json::to_value(out).map_err(|err| ApiError::new("PARSE_FAILED", err.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::CommandRunner;
    use serde_json::json;
    use std::fs;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeRunner {
        calls: Mutex<Vec<CommandSpec>>,
        queue: Mutex<Vec<Result<CommandOutput, String>>>,
    }

    impl FakeRunner {
        fn push_ok_json(&self, value: Value) {
            self.queue.lock().expect("queue").push(Ok(CommandOutput {
                status: 0,
                stdout: value.to_string(),
                stderr: String::new(),
            }));
        }

    }

    impl CommandRunner for FakeRunner {
        fn run(&self, spec: &CommandSpec, _env: &HashMap<String, String>) -> Result<CommandOutput, String> {
            self.calls.lock().expect("calls").push(spec.clone());
            let mut queue = self.queue.lock().expect("queue");
            if queue.is_empty() {
                return Err("empty queue".to_string());
            }
            queue.remove(0)
        }
    }

    // Tests that set process-wide env vars (EFK_UPDATE_FEED, EFK_TEST_*) hold this lock.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn temp_dir(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("efk-update-{name}-{stamp}"));
        fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    fn write_latest(feed: &Path, build_num: i64, sha: &str, app_path: &Path, efk_sha256: &str) {
        fs::create_dir_all(feed).expect("feed dir");
        fs::write(feed.join("enabled"), "").expect("enabled");
        let payload = json!({
            "build_num": build_num,
            "sha": sha,
            "app_path": app_path.display().to_string(),
            "efk_sha256": efk_sha256,
            "published_at": "2025-01-01T00:00:00Z"
        });
        fs::write(feed.join("latest.json"), payload.to_string()).expect("latest");
    }

    fn make_app_bundle(root: &Path, name: &str, efk_bytes: &[u8]) -> PathBuf {
        let app = root.join(name);
        let bin = app.join("Contents").join("MacOS");
        fs::create_dir_all(&bin).expect("bin");
        fs::write(bin.join("efk"), efk_bytes).expect("efk");
        app
    }

    #[test]
    fn ac2_update_check_handles_missing_marker_equal_and_parse_failed() {
        let home = temp_dir("ac2-home");
        let current = BuildIdentity {
            build_num: 10,
            sha: "a".repeat(40),
        };

        let out_missing = check_for_update(current.clone(), &home.to_string_lossy(), None).expect("missing ok");
        assert_eq!(out_missing.available, None);

        let feed = home.join(".efk").join("updates");
        fs::create_dir_all(&feed).expect("feed");
        fs::write(feed.join("latest.json"), "{}").expect("latest");
        let out_no_enabled = check_for_update(current.clone(), &home.to_string_lossy(), None).expect("no enabled");
        assert_eq!(out_no_enabled.available, None);

        fs::write(feed.join("enabled"), "").expect("enabled");
        fs::write(feed.join("latest.json"), "{bad").expect("bad latest");
        let parse_err = check_for_update(current.clone(), &home.to_string_lossy(), None).unwrap_err();
        assert_eq!(parse_err.code, "PARSE_FAILED");

        let app = make_app_bundle(&home, "EFK.app", b"same");
        let sha = sha256_file(&app.join("Contents/MacOS/efk")).expect("sha");
        write_latest(&feed, 10, &"b".repeat(40), &app, &sha);
        let out_equal = check_for_update(current.clone(), &home.to_string_lossy(), None).expect("equal");
        assert_eq!(out_equal.available, None);

        write_latest(&feed, 11, &"c".repeat(40), &app, &sha);
        let out_higher = check_for_update(current.clone(), &home.to_string_lossy(), None).expect("higher");
        assert_eq!(out_higher.available.expect("available").build_num, 11);
    }

    #[test]
    fn ac3_update_apply_swap_and_integrity_and_rollback_and_cleanup_warning() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let home = temp_dir("ac3-home");
        let app_data = temp_dir("ac3-app-data");
        let feed = home.join(".efk").join("updates");

        let source = make_app_bundle(&home, "Source.app", b"new-binary");
        let source_sha = sha256_file(&source.join("Contents/MacOS/efk")).expect("source sha");
        write_latest(&feed, 42, &"d".repeat(40), &source, &source_sha);

        let parent = temp_dir("ac3-parent");
        let current = make_app_bundle(&parent, "EFK.app", b"old-binary");
        let current_exe = current.join("Contents/MacOS/efk");

        let runner = Arc::new(FakeRunner::default());
        runner.push_ok_json(json!({"ok":true})); // install-self
        runner.push_ok_json(json!({"factories":[],"factories_path":"/tmp/f.json"})); // factories

        let env = HashMap::new();

        std::env::set_var("EFK_UPDATE_FEED", feed.display().to_string());
        std::env::set_var("EFK_TEST_FAIL_REMOVE_OLD", "1");
        let out = apply_update(runner, env, Platform::Macos, &home.to_string_lossy(), &app_data, &current_exe).expect("apply");
        std::env::remove_var("EFK_TEST_FAIL_REMOVE_OLD");

        let now_bytes = fs::read(current.join("Contents/MacOS/efk")).expect("new bytes");
        assert_eq!(now_bytes, b"new-binary");
        assert!(out.warnings.iter().any(|w| w.step == 3 && w.code == "CLEANUP_FAILED"));
        assert!(!current.parent().expect("parent").join(".EFK.app.new").exists());

        // mismatch
        write_latest(&feed, 43, &"e".repeat(40), &source, &"0".repeat(64));
        let before = fs::read(current.join("Contents/MacOS/efk")).expect("before");
        let err = apply_update(Arc::new(FakeRunner::default()), HashMap::new(), Platform::Macos, &home.to_string_lossy(), &app_data, &current_exe).unwrap_err();
        assert_eq!(err.code, "UPDATE_CORRUPT");
        let after = fs::read(current.join("Contents/MacOS/efk")).expect("after");
        assert_eq!(before, after);

        // second rename rollback
        write_latest(&feed, 44, &"f".repeat(40), &source, &source_sha);
        std::env::set_var("EFK_TEST_FAIL_SECOND_RENAME", "1");
        let err2 = apply_update(Arc::new(FakeRunner::default()), HashMap::new(), Platform::Macos, &home.to_string_lossy(), &app_data, &current_exe).unwrap_err();
        std::env::remove_var("EFK_TEST_FAIL_SECOND_RENAME");
        assert_eq!(err2.code, "UPDATE_SWAP_FAILED");
        let still = fs::read(current.join("Contents/MacOS/efk")).expect("still");
        assert_eq!(still, before);
    }

    #[test]
    fn ac4_update_apply_runs_install_self_and_restarts_or_defers_factories() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let home = temp_dir("ac4-home");
        let app_data = temp_dir("ac4-data");
        let feed = home.join(".efk").join("updates");
        let source = make_app_bundle(&home, "Source.app", b"new");
        let source_sha = sha256_file(&source.join("Contents/MacOS/efk")).expect("sha");
        write_latest(&feed, 55, &"a".repeat(40), &source, &source_sha);

        let parent = temp_dir("ac4-parent");
        let current = make_app_bundle(&parent, "EFK.app", b"old");
        let current_exe = current.join("Contents/MacOS/efk");

        let runner = Arc::new(FakeRunner::default());
        runner.push_ok_json(json!({"ok":true})); // step4 install-self
        runner.push_ok_json(json!({
            "factories":[
                {"id":"r1","root":"/tmp/r1","valid":true,"missing":false,"name":"A","watch_port":1},
                {"id":"r2","root":"/tmp/r2","valid":true,"missing":false,"name":"B","watch_port":2},
                {"id":"r3","root":"/tmp/r3","valid":true,"missing":false,"name":"C","watch_port":3},
                {"id":"r4","root":"/tmp/r4","valid":true,"missing":false,"name":"D","watch_port":4}
            ],
            "factories_path":"/tmp/f"
        }));
        runner.push_ok_json(json!({"running":true,"last_tick_at":"2030-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":true}})); // r1 status
        runner.push_ok_json(json!({"ok":true})); // r1 uninstall
        runner.push_ok_json(json!({"ok":true})); // r1 install
        runner.push_ok_json(json!({"running":true,"last_tick_at":"2030-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":1,"verify":0},"service":{"installed":true}})); // r2 status defer
        runner.push_ok_json(json!({"running":false,"last_tick_at":"1900-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":true}})); // r3 status restart
        runner.push_ok_json(json!({"ok":true})); // r3 uninstall
        runner.push_ok_json(json!({"ok":true})); // r3 install
        runner.push_ok_json(json!({"running":true,"last_tick_at":"2030-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":false}})); // r4 skip

        std::env::set_var("EFK_UPDATE_FEED", feed.display().to_string());
        let out = apply_update(runner.clone(), HashMap::new(), Platform::Macos, &home.to_string_lossy(), &app_data, &current_exe).expect("apply");

        assert!(out.restarted.contains(&"r1".to_string()));
        assert!(out.restarted.contains(&"r3".to_string()));
        assert_eq!(out.deferred, vec!["r2".to_string()]);

        let calls = runner.calls.lock().expect("calls");
        let cmd0 = &calls[0].argv;
        let to = home.join(".efk").join("bin").display().to_string();
        assert_eq!(cmd0[1..], ["install-self", "--json", "--to", to.as_str()]);
        let mut saw_r1_uninstall_install = false;
        for window in calls.windows(2) {
            if window[0].cwd.as_deref() == Some("/tmp/r1")
                && window[0].argv.iter().any(|x| x == "uninstall")
                && window[1].cwd.as_deref() == Some("/tmp/r1")
                && window[1].argv.iter().any(|x| x == "install")
            {
                saw_r1_uninstall_install = true;
            }
        }
        assert!(saw_r1_uninstall_install);

        let pending = load_pending_restart_ids(&app_data);
        assert_eq!(pending, vec!["r2".to_string()]);
    }

    #[test]
    fn ac5_deferred_restart_retries_and_clears_pending_file() {
        let home = temp_dir("ac5-home");
        let app_data = temp_dir("ac5-data");
        save_pending_restart_ids(&app_data, &["r2".to_string()]);

        let rows = vec![FactoryRow {
            id: "r2".to_string(),
            root: "/tmp/r2".to_string(),
            valid: true,
            missing: false,
            name: "n".to_string(),
            watch_port: 2,
        }];

        let runner = Arc::new(FakeRunner::default());
        runner.push_ok_json(json!({"running":true,"last_tick_at":"2030-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":true}}));
        runner.push_ok_json(json!({"ok":true}));
        runner.push_ok_json(json!({"ok":true}));

        let restarted = retry_pending_restarts(
            runner,
            HashMap::new(),
            &app_data,
            Platform::Macos,
            &home.to_string_lossy(),
            &rows,
        )
        .expect("retry");

        assert_eq!(restarted, vec!["r2".to_string()]);
        assert_eq!(load_pending_restart_ids(&app_data), Vec::<String>::new());
    }

    fn st(v: Value) -> DaemonStatus {
        parse_daemon_status(v).expect("status")
    }

    #[test]
    fn can_restart_decides_from_the_shapes_efk_sends() {
        let now = Date::parse_iso("2026-11-20T12:00:00Z").unwrap();
        let fresh = "2026-11-20T11:59:50Z";
        let old = "2026-11-20T11:00:00Z";
        // old efk: no tick, no in_flight → idle, restart
        assert!(can_restart(&st(json!({"running":true,"installed":true,"legacy":[],"service":{"installed":true}})), now));
        // new efk, idle (int 0), no tick file yet
        assert!(can_restart(&st(json!({"running":true,"in_flight":0,"service":{"installed":true}})), now));
        // A2: busy with a fresh tick → defer
        assert!(!can_restart(&st(json!({"running":true,"in_flight":2,"last_tick_at":fresh,"interval_sec":30})), now));
        // busy without a tick → defer (cannot prove hung)
        assert!(!can_restart(&st(json!({"running":true,"in_flight":1})), now));
        // A3: busy with a tick older than 3 intervals → hung, restart
        assert!(can_restart(&st(json!({"running":true,"in_flight":2,"last_tick_at":old,"interval_sec":30})), now));
        // A4: legacy object still parses and counts
        assert!(!can_restart(&st(json!({"running":true,"in_flight":{"produce":1,"verify":1},"last_tick_at":fresh})), now));
        assert!(can_restart(&st(json!({"running":true,"in_flight":{"produce":0,"verify":0},"last_tick_at":fresh})), now));
        // stopped daemon always restarts
        assert!(can_restart(&st(json!({"running":false,"in_flight":3,"last_tick_at":fresh})), now));
        // unparsable tick is unknown, not stale
        assert_eq!(stale(now, &st(json!({"running":true,"last_tick_at":"nope"}))), None);
    }

    #[test]
    fn busy_daemon_is_deferred_with_real_int_shape() {
        let runner = Arc::new(FakeRunner::default());
        runner.push_ok_json(json!({"factories":[{"id":"f1","root":"/tmp/f1","valid":true,"missing":false,"name":"n","watch_port":1}],"factories_path":"/tmp/f"}));
        runner.push_ok_json(json!({"file":"/p","installed":true,"label":"l","legacy":[],"running":true,"service":{"installed":true},"in_flight":2,"last_tick_at":"2999-01-01T00:00:00Z"}));
        let out = restart_factory_daemons(runner.clone(), &HashMap::new(), Path::new("/x/efk"), 5);
        assert_eq!(out.restarted, Vec::<String>::new());
        assert_eq!(out.deferred, vec!["f1".to_string()]);
    }

    #[test]
    fn ac6_update_apply_rejects_non_macos() {
        let home = temp_dir("ac6-home");
        let app_data = temp_dir("ac6-data");
        let exe = home.join("EFK.app/Contents/MacOS/efk");
        let err_linux = apply_update(Arc::new(FakeRunner::default()), HashMap::new(), Platform::Linux, &home.to_string_lossy(), &app_data, &exe).unwrap_err();
        assert_eq!(err_linux.code, "UNSUPPORTED_OS");
        let err_windows = apply_update(Arc::new(FakeRunner::default()), HashMap::new(), Platform::Windows, &home.to_string_lossy(), &app_data, &exe).unwrap_err();
        assert_eq!(err_windows.code, "UNSUPPORTED_OS");
    }

    #[test]
    fn current_build_from_env() {
        let expected = option_env!("EFK_BUILD_NUM")
            .and_then(|raw| raw.parse::<i64>().ok())
            .unwrap_or(0);
        let current = current_build();
        println!("current build_num = {}", current.build_num);
        assert_eq!(current.build_num, expected);
        let expected_sha = option_env!("EFK_BUILD_SHA").unwrap_or("");
        assert_eq!(current.sha, expected_sha);
    }
}
