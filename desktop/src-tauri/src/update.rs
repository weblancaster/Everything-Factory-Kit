use crate::runner::{CommandRunner, CommandSpec};
use crate::{ApiError, FactoryRow};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CurrentBuild {
    pub build_num: u64,
    pub sha: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AvailableBuild {
    pub build_num: u64,
    pub sha: String,
    pub published_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateCheckResponse {
    pub current: CurrentBuild,
    pub available: Option<AvailableBuild>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateWarning {
    pub step: u8,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateApplyResponse {
    pub applied_build: u64,
    pub restarted: Vec<String>,
    pub deferred: Vec<String>,
    pub warnings: Vec<UpdateWarning>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct LatestJson {
    build_num: u64,
    sha: String,
    app_path: String,
    efk_sha256: String,
    published_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct InFlight {
    #[serde(default)]
    produce: u64,
    #[serde(default)]
    verify: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ServiceState {
    #[serde(default)]
    installed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct DaemonStatus {
    #[serde(default)]
    running: bool,
    #[serde(default)]
    last_tick_at: String,
    interval_sec: Option<u64>,
    in_flight: Option<InFlight>,
    service: Option<ServiceState>,
}

pub fn current_build_from_env() -> CurrentBuild {
    let build_num = option_env!("EFK_BUILD_NUM")
        .and_then(|x| x.parse::<u64>().ok())
        .unwrap_or(0);
    let sha = option_env!("EFK_BUILD_SHA").unwrap_or("").to_string();
    CurrentBuild { build_num, sha }
}

pub fn resolve_feed_dir(home: &str) -> PathBuf {
    if let Ok(v) = std::env::var("EFK_UPDATE_FEED") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    PathBuf::from(home).join(".efk").join("updates")
}

fn latest_path(feed: &Path) -> PathBuf {
    feed.join("latest.json")
}

fn read_latest(feed: &Path) -> Result<LatestJson, ApiError> {
    let body = fs::read_to_string(latest_path(feed))
        .map_err(|err| ApiError::new("COMMAND_FAILED", format!("Failed to read latest.json: {err}")))?;
    serde_json::from_str::<LatestJson>(&body).map_err(|_| ApiError::new("PARSE_FAILED", "Failed to parse latest.json"))
}

pub fn update_check(current: &CurrentBuild, feed: &Path) -> Result<UpdateCheckResponse, ApiError> {
    if !feed.exists() || !feed.join("enabled").exists() {
        return Ok(UpdateCheckResponse {
            current: current.clone(),
            available: None,
        });
    }
    let latest = read_latest(feed)?;
    let available = if latest.build_num > current.build_num {
        Some(AvailableBuild {
            build_num: latest.build_num,
            sha: latest.sha,
            published_at: latest.published_at,
        })
    } else {
        None
    };
    Ok(UpdateCheckResponse {
        current: current.clone(),
        available,
    })
}

fn sha256_file(path: &Path) -> Result<String, ApiError> {
    let bytes = fs::read(path).map_err(|err| ApiError::new("COMMAND_FAILED", format!("Failed to read {}: {err}", path.display())))?;
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    Ok(format!("{digest:x}"))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), ApiError> {
    if dst.exists() {
        let _ = fs::remove_dir_all(dst);
    }
    fs::create_dir_all(dst).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
    for entry in fs::read_dir(src).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))? {
        let entry = entry.map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let ty = entry.file_type().map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
        if ty.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
        }
    }
    Ok(())
}

fn is_fresh(now_ms: u64, status: &DaemonStatus) -> bool {
    if !status.running {
        return false;
    }
    let interval = status.interval_sec.unwrap_or(30);
    let parsed = chrono::DateTime::parse_from_rfc3339(&status.last_tick_at).ok();
    let Some(ts) = parsed else {
        return false;
    };
    let tick_ms = ts.timestamp_millis();
    (now_ms as i64 - tick_ms) <= (3 * interval as i64 * 1000)
}

fn in_flight_count(status: &DaemonStatus) -> u64 {
    status
        .in_flight
        .as_ref()
        .map(|x| x.produce + x.verify)
        .unwrap_or(0)
}

fn read_pending(path: &Path) -> Vec<String> {
    let Ok(body) = fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&body).unwrap_or_default()
}

fn write_pending(path: &Path, ids: &[String]) -> Result<(), ApiError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
    }
    let body = serde_json::to_string(ids).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
    fs::write(path, body).map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))
}

#[derive(Clone, Debug, Default)]
pub struct ApplyHooks {
    pub current_bundle_override: Option<PathBuf>,
    pub fail_second_rename: bool,
    pub now_ms: Option<u64>,
    pub platform_override: Option<String>,
}

pub fn retry_pending_restarts(
    runner: Arc<dyn CommandRunner>,
    installed_efk: &Path,
    env: &HashMap<String, String>,
    factories: &[FactoryRow],
    pending_path: &Path,
) {
    let pending = read_pending(pending_path);
    if pending.is_empty() {
        return;
    }
    let mut next = Vec::new();
    for id in pending {
        let Some(row) = factories.iter().find(|x| x.id == id) else {
            continue;
        };
        let status_spec = CommandSpec {
            argv: vec![installed_efk.display().to_string(), "daemon".to_string(), "status".to_string()],
            cwd: Some(row.root.clone()),
        };
        let Ok(out) = runner.run(&status_spec, env) else {
            next.push(id);
            continue;
        };
        if out.status != 0 {
            next.push(id);
            continue;
        }
        let Ok(status) = serde_json::from_str::<DaemonStatus>(&out.stdout) else {
            next.push(id);
            continue;
        };
        let busy = in_flight_count(&status) > 0 || (status.running && !is_fresh(now_ms(), &status));
        if busy {
            next.push(id);
            continue;
        }
        let _ = runner.run(
            &CommandSpec {
                argv: vec![installed_efk.display().to_string(), "daemon".to_string(), "uninstall".to_string()],
                cwd: Some(row.root.clone()),
            },
            env,
        );
        let _ = runner.run(
            &CommandSpec {
                argv: vec![
                    installed_efk.display().to_string(),
                    "daemon".to_string(),
                    "install".to_string(),
                    "--efk-bin".to_string(),
                    installed_efk.display().to_string(),
                ],
                cwd: Some(row.root.clone()),
            },
            env,
        );
    }
    let _ = write_pending(pending_path, &next);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::from_secs(0))
        .as_millis() as u64
}

fn current_bundle_path(override_path: &Option<PathBuf>) -> Result<PathBuf, ApiError> {
    if let Some(p) = override_path {
        return Ok(p.clone());
    }
    let exe = std::env::current_exe().map_err(|err| ApiError::new("COMMAND_FAILED", err.to_string()))?;
    exe.parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(Path::to_path_buf)
        .ok_or_else(|| ApiError::new("COMMAND_FAILED", "Failed to resolve current bundle"))
}

fn ensure_writable(parent: &Path) -> Result<(), ApiError> {
    let probe = parent.join(".efk-write-test");
    let mut f = fs::File::create(&probe).map_err(|_| ApiError::new("UPDATE_NOT_WRITABLE", "App directory is not writable"))?;
    let _ = f.write_all(b"ok");
    let _ = fs::remove_file(&probe);
    Ok(())
}

pub fn update_apply(
    runner: Arc<dyn CommandRunner>,
    current: &CurrentBuild,
    home: &str,
    env: &HashMap<String, String>,
    factories: &[FactoryRow],
    pending_path: &Path,
    hooks: &ApplyHooks,
) -> Result<UpdateApplyResponse, ApiError> {
    let platform = hooks
        .platform_override
        .clone()
        .unwrap_or_else(|| std::env::consts::OS.to_string());
    if platform != "macos" {
        return Err(ApiError::new("UNSUPPORTED_OS", "Update apply is only supported on macOS"));
    }

    let feed = resolve_feed_dir(home);
    let latest = read_latest(&feed)?;

    let built_efk = PathBuf::from(&latest.app_path).join("Contents").join("MacOS").join("efk");
    let actual = sha256_file(&built_efk)?;
    if actual != latest.efk_sha256 {
        return Err(ApiError::new("UPDATE_CORRUPT", "Update bundle failed integrity check"));
    }

    let current_bundle = current_bundle_path(&hooks.current_bundle_override)?;
    let Some(parent) = current_bundle.parent() else {
        return Err(ApiError::new("COMMAND_FAILED", "Current bundle has no parent"));
    };
    ensure_writable(parent)?;

    let new_path = parent.join(".EFK.app.new");
    let old_path = parent.join(".EFK.app.old");
    let _ = fs::remove_dir_all(&new_path);
    let _ = fs::remove_dir_all(&old_path);

    copy_dir_recursive(Path::new(&latest.app_path), &new_path)?;
    fs::rename(&current_bundle, &old_path).map_err(|err| ApiError::new("COMMAND_FAILED", format!("swap rename old failed: {err}")))?;
    if hooks.fail_second_rename {
        let _ = fs::rename(&old_path, &current_bundle);
        return Err(ApiError::new("COMMAND_FAILED", "swap rename new failed"));
    }
    if let Err(err) = fs::rename(&new_path, &current_bundle) {
        let _ = fs::rename(&old_path, &current_bundle);
        return Err(ApiError::new("COMMAND_FAILED", format!("swap rename new failed: {err}")));
    }
    let _ = fs::remove_dir_all(&old_path);

    let mut warnings = Vec::new();
    let installed = PathBuf::from(home).join(".efk").join("bin").join("efk");
    let install_self = CommandSpec {
        argv: vec![
            current_bundle.join("Contents").join("MacOS").join("efk").display().to_string(),
            "install-self".to_string(),
            "--json".to_string(),
        ],
        cwd: None,
    };
    let install_ok = match runner.run(&install_self, env) {
        Ok(out) if out.status == 0 => true,
        Ok(out) => {
            warnings.push(UpdateWarning {
                step: 4,
                code: "INSTALL_SELF_FAILED".to_string(),
                message: out.stderr,
            });
            false
        }
        Err(err) => {
            warnings.push(UpdateWarning {
                step: 4,
                code: "INSTALL_SELF_FAILED".to_string(),
                message: err,
            });
            false
        }
    };

    let mut restarted = Vec::new();
    let mut deferred = Vec::new();
    let now = hooks.now_ms.unwrap_or_else(now_ms);

    for row in factories {
        let status = runner.run(
            &CommandSpec {
                argv: vec![installed.display().to_string(), "daemon".to_string(), "status".to_string()],
                cwd: Some(row.root.clone()),
            },
            env,
        );
        let Ok(status_out) = status else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<DaemonStatus>(&status_out.stdout) else {
            continue;
        };
        let service_installed = parsed.service.as_ref().map(|s| s.installed).unwrap_or(false);
        if !service_installed {
            continue;
        }

        if !install_ok {
            deferred.push(row.id.clone());
            continue;
        }

        let busy = in_flight_count(&parsed) > 0 || (parsed.running && !is_fresh(now, &parsed));
        if busy {
            deferred.push(row.id.clone());
            continue;
        }

        let _ = runner.run(
            &CommandSpec {
                argv: vec![installed.display().to_string(), "daemon".to_string(), "uninstall".to_string()],
                cwd: Some(row.root.clone()),
            },
            env,
        );
        let _ = runner.run(
            &CommandSpec {
                argv: vec![
                    installed.display().to_string(),
                    "daemon".to_string(),
                    "install".to_string(),
                    "--efk-bin".to_string(),
                    installed.display().to_string(),
                ],
                cwd: Some(row.root.clone()),
            },
            env,
        );
        restarted.push(row.id.clone());
    }

    let existing = read_pending(pending_path);
    let mut merged: HashSet<String> = existing.into_iter().collect();
    for id in &deferred {
        merged.insert(id.clone());
    }
    let merged_vec: Vec<String> = merged.into_iter().collect();
    write_pending(pending_path, &merged_vec)?;

    let _ = current;
    Ok(UpdateApplyResponse {
        applied_build: latest.build_num,
        restarted,
        deferred,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::{CommandOutput, CommandRunner};
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeRunner {
        queue: Mutex<Vec<Result<CommandOutput, String>>>,
        calls: Mutex<Vec<CommandSpec>>,
    }

    impl FakeRunner {
        fn push(&self, out: Result<CommandOutput, String>) {
            self.queue.lock().expect("queue").push(out);
        }
    }

    impl CommandRunner for FakeRunner {
        fn run(&self, spec: &CommandSpec, _env: &HashMap<String, String>) -> Result<CommandOutput, String> {
            self.calls.lock().expect("calls").push(spec.clone());
            self.queue.lock().expect("queue").remove(0)
        }
    }

    fn temp_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).expect("time").as_nanos();
        let dir = std::env::temp_dir().join(format!("efk-update-{label}-{stamp}"));
        fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn ac_2_update_check_cases_and_parse_failed() {
        let current = CurrentBuild { build_num: 10, sha: "a".repeat(40) };
        let missing = temp_dir("missing").join("nope");
        let out = update_check(&current, &missing).expect("ok");
        assert_eq!(out.available, None);

        let feed = temp_dir("feed");
        fs::write(feed.join("latest.json"), "{}").expect("write");
        let out2 = update_check(&current, &feed).expect("ok");
        assert_eq!(out2.available, None);

        fs::write(feed.join("enabled"), "").expect("enabled");
        fs::write(
            feed.join("latest.json"),
            r#"{"build_num":9,"sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","app_path":"/x","efk_sha256":"c","published_at":"2025-01-01T00:00:00Z"}"#,
        )
        .expect("latest");
        let out3 = update_check(&current, &feed).expect("ok");
        assert_eq!(out3.available, None);

        fs::write(
            feed.join("latest.json"),
            r#"{"build_num":12,"sha":"cccccccccccccccccccccccccccccccccccccccc","app_path":"/x","efk_sha256":"c","published_at":"2025-01-01T00:00:00Z"}"#,
        )
        .expect("latest2");
        let out4 = update_check(&current, &feed).expect("ok");
        assert_eq!(out4.available.expect("avail").build_num, 12);

        fs::write(feed.join("latest.json"), "not-json").expect("bad");
        let err = update_check(&current, &feed).expect_err("err");
        assert_eq!(err.code, "PARSE_FAILED");
    }

    #[test]
    fn current_build_from_env_prints() {
        let now = super::current_build_from_env();
        println!("current build_num = {}", now.build_num);
        if let Some(raw) = option_env!("EFK_BUILD_NUM") {
            if let Ok(expected) = raw.parse::<u64>() {
                assert_eq!(now.build_num, expected);
            }
        }
    }

    #[test]
    fn ac_6_update_apply_unsupported_os() {
        let runner = Arc::new(FakeRunner::default());
        let err = update_apply(
            runner,
            &CurrentBuild { build_num: 1, sha: String::new() },
            "/tmp",
            &HashMap::new(),
            &[],
            Path::new("/tmp/pending.json"),
            &ApplyHooks {
                platform_override: Some("linux".to_string()),
                ..Default::default()
            },
        )
        .expect_err("unsupported");
        assert_eq!(err.code, "UNSUPPORTED_OS");
    }

    #[test]
    fn ac_3_swap_and_cleanup_and_corrupt_and_rename_revert() {
        let root = temp_dir("swap");
        let home = root.join("home");
        let feed = home.join(".efk/updates");
        fs::create_dir_all(&feed).expect("feed");
        fs::write(feed.join("enabled"), "").expect("enabled");

        let new_app = root.join("new/EFK.app");
        fs::create_dir_all(new_app.join("Contents/MacOS")).expect("new app");
        fs::write(new_app.join("Contents/MacOS/efk"), b"new-efk").expect("new efk");

        let efk_hash = sha256_file(&new_app.join("Contents/MacOS/efk")).expect("hash");
        fs::write(
            feed.join("latest.json"),
            format!(
                "{{\"build_num\":2,\"sha\":\"{}\",\"app_path\":\"{}\",\"efk_sha256\":\"{}\",\"published_at\":\"2025-01-01T00:00:00Z\"}}",
                "b".repeat(40),
                new_app.display(),
                efk_hash
            ),
        )
        .expect("latest");

        std::env::set_var("EFK_UPDATE_FEED", feed.display().to_string());

        let current_app = root.join("Applications/EFK.app");
        fs::create_dir_all(current_app.join("Contents/MacOS")).expect("current app");
        fs::write(current_app.join("Contents/MacOS/efk"), b"old-efk").expect("old efk");

        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));

        let res = update_apply(
            runner.clone(),
            &CurrentBuild { build_num: 1, sha: String::new() },
            &home.display().to_string(),
            &HashMap::new(),
            &[],
            &root.join("pending.json"),
            &ApplyHooks {
                current_bundle_override: Some(current_app.clone()),
                platform_override: Some("macos".to_string()),
                ..Default::default()
            },
        )
        .expect("applied");
        assert_eq!(res.applied_build, 2);
        assert!(current_app.join("Contents/MacOS/efk").exists());
        assert!(!current_app.parent().expect("parent").join(".EFK.app.old").exists());
        assert!(!current_app.parent().expect("parent").join(".EFK.app.new").exists());

        fs::write(
            feed.join("latest.json"),
            format!(
                "{{\"build_num\":3,\"sha\":\"{}\",\"app_path\":\"{}\",\"efk_sha256\":\"deadbeef\",\"published_at\":\"2025-01-01T00:00:00Z\"}}",
                "c".repeat(40),
                new_app.display(),
            ),
        )
        .expect("latest bad");
        let err = update_apply(
            runner.clone(),
            &CurrentBuild { build_num: 2, sha: String::new() },
            &home.display().to_string(),
            &HashMap::new(),
            &[],
            &root.join("pending.json"),
            &ApplyHooks {
                current_bundle_override: Some(current_app.clone()),
                platform_override: Some("macos".to_string()),
                ..Default::default()
            },
        )
        .expect_err("corrupt");
        assert_eq!(err.code, "UPDATE_CORRUPT");

        fs::write(
            feed.join("latest.json"),
            format!(
                "{{\"build_num\":4,\"sha\":\"{}\",\"app_path\":\"{}\",\"efk_sha256\":\"{}\",\"published_at\":\"2025-01-01T00:00:00Z\"}}",
                "d".repeat(40),
                new_app.display(),
                efk_hash
            ),
        )
        .expect("latest restore");
        let before = fs::read(current_app.join("Contents/MacOS/efk")).expect("before");
        let err2 = update_apply(
            runner,
            &CurrentBuild { build_num: 2, sha: String::new() },
            &home.display().to_string(),
            &HashMap::new(),
            &[],
            &root.join("pending.json"),
            &ApplyHooks {
                current_bundle_override: Some(current_app.clone()),
                platform_override: Some("macos".to_string()),
                fail_second_rename: true,
                ..Default::default()
            },
        )
        .expect_err("rename fail");
        assert_eq!(err2.code, "COMMAND_FAILED");
        let after = fs::read(current_app.join("Contents/MacOS/efk")).expect("after");
        assert_eq!(before, after);
    }

    #[test]
    fn ac_4_runner_calls_and_deferred_pending_and_retry() {
        let root = temp_dir("runner");
        let home = root.join("home");
        let feed = home.join(".efk/updates");
        fs::create_dir_all(&feed).expect("feed");
        fs::write(feed.join("enabled"), "").expect("enabled");

        let new_app = root.join("new/EFK.app");
        fs::create_dir_all(new_app.join("Contents/MacOS")).expect("new app");
        fs::write(new_app.join("Contents/MacOS/efk"), b"new").expect("new efk");
        let efk_hash = sha256_file(&new_app.join("Contents/MacOS/efk")).expect("hash");
        fs::write(
            feed.join("latest.json"),
            format!(
                "{{\"build_num\":2,\"sha\":\"{}\",\"app_path\":\"{}\",\"efk_sha256\":\"{}\",\"published_at\":\"2025-01-01T00:00:00Z\"}}",
                "e".repeat(40),
                new_app.display(),
                efk_hash
            ),
        )
        .expect("latest");
        std::env::set_var("EFK_UPDATE_FEED", feed.display().to_string());

        let current_app = root.join("Applications/EFK.app");
        fs::create_dir_all(current_app.join("Contents/MacOS")).expect("cur");
        fs::write(current_app.join("Contents/MacOS/efk"), b"old").expect("old");

        let factories = vec![
            FactoryRow { id: "a".to_string(), name: "A".to_string(), root: "/r/a".to_string(), watch_port: 1, missing: false, valid: true },
            FactoryRow { id: "b".to_string(), name: "B".to_string(), root: "/r/b".to_string(), watch_port: 1, missing: false, valid: true },
            FactoryRow { id: "c".to_string(), name: "C".to_string(), root: "/r/c".to_string(), watch_port: 1, missing: false, valid: true },
            FactoryRow { id: "d".to_string(), name: "D".to_string(), root: "/r/d".to_string(), watch_port: 1, missing: false, valid: true },
        ];

        let runner = Arc::new(FakeRunner::default());
        runner.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));
        // a: service installed, in_flight 0 fresh => restart
        runner.push(Ok(CommandOutput { status: 0, stdout: r#"{"running":true,"last_tick_at":"2099-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":true}}"#.to_string(), stderr: String::new() }));
        runner.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));
        runner.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));
        // b: in flight > 0 => deferred
        runner.push(Ok(CommandOutput { status: 0, stdout: r#"{"running":true,"last_tick_at":"2099-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":1,"verify":0},"service":{"installed":true}}"#.to_string(), stderr: String::new() }));
        // c: service not installed
        runner.push(Ok(CommandOutput { status: 0, stdout: r#"{"running":true,"last_tick_at":"2099-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":false}}"#.to_string(), stderr: String::new() }));
        // d: running false + service installed => restart
        runner.push(Ok(CommandOutput { status: 0, stdout: r#"{"running":false,"last_tick_at":"2001-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":true}}"#.to_string(), stderr: String::new() }));
        runner.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));
        runner.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));

        let pending = root.join("pending_restart.json");
        let res = update_apply(
            runner.clone(),
            &CurrentBuild { build_num: 1, sha: "x".to_string() },
            &home.display().to_string(),
            &HashMap::new(),
            &factories,
            &pending,
            &ApplyHooks {
                current_bundle_override: Some(current_app),
                platform_override: Some("macos".to_string()),
                now_ms: Some(0),
                ..Default::default()
            },
        )
        .expect("apply");
        assert_eq!(res.restarted, vec!["a".to_string(), "d".to_string()]);
        assert_eq!(res.deferred, vec!["b".to_string()]);

        // retry later: b now idle fresh => restarted and removed
        let runner2 = Arc::new(FakeRunner::default());
        runner2.push(Ok(CommandOutput { status: 0, stdout: r#"{"running":true,"last_tick_at":"2099-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":0,"verify":0},"service":{"installed":true}}"#.to_string(), stderr: String::new() }));
        runner2.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));
        runner2.push(Ok(CommandOutput { status: 0, stdout: "{}".to_string(), stderr: String::new() }));

        retry_pending_restarts(runner2, Path::new("/home/x/.efk/bin/efk"), &HashMap::new(), &factories, &pending);
        let pending_now = read_pending(&pending);
        assert!(pending_now.is_empty());
    }
}
