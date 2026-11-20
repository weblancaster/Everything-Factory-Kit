//! Keeps the installed efk (`~/.efk/bin/efk`) in step with the efk this app build ships.
//! The in-app updater already does this; an app replaced any other way (copied over
//! /Applications/EFK.app) would otherwise keep running an older installed efk.

use crate::runner::{CommandRunner, CommandSpec};
use crate::update::{load_pending_restart_ids, restart_factory_daemons, save_pending_restart_ids, sha256_file, DaemonRestarts};
use crate::{build_install_self, run_with_mapping, ApiError};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// Startup sync outcome, shown to the UI by `efk_sync_status`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SyncOutcome {
    /// Not finished yet.
    #[default]
    Pending,
    /// No shipped efk next to the app (dev build): nothing to do.
    NoSidecar,
    /// Shipped and installed efk are byte-identical.
    InSync,
    /// The shipped efk was installed; daemons were restarted or deferred.
    Synced { restarted: Vec<String>, deferred: Vec<String>, warnings: Vec<String> },
    /// The install failed; the app keeps running on the old efk.
    Failed { code: String, message: String },
}

/// True when `sidecar` exists and `installed` is missing or has different bytes.
pub fn needs_sync(sidecar: &Path, installed: &Path) -> Result<bool, ApiError> {
    if !sidecar.is_file() {
        return Ok(false);
    }
    if !installed.is_file() {
        return Ok(true);
    }
    let a = std::fs::metadata(sidecar).map(|m| m.len()).ok();
    let b = std::fs::metadata(installed).map(|m| m.len()).ok();
    if a != b {
        return Ok(true);
    }
    Ok(sha256_file(sidecar)? != sha256_file(installed)?)
}

/// Installs the shipped efk with `install-self` (same spec as the `install_self` command), then
/// reinstalls running factory daemons the way the updater does. Idempotent: a second run is `InSync`.
/// Deferred (busy) factories are added to `pending_restart.json` so the retry path restarts them on
/// a later launch, and one JSON line per run is appended to `<app_data_dir>/logs/efk-sync.log`.
pub fn sync_installed_efk(runner: Arc<dyn CommandRunner>, env: &HashMap<String, String>, sidecar: &Path, installed: &Path, app_data_dir: &Path) -> SyncOutcome {
    let (outcome, decisions) = sync_inner(runner, env, sidecar, installed);
    if let SyncOutcome::Synced { deferred, .. } = &outcome {
        if !deferred.is_empty() {
            let mut pending = load_pending_restart_ids(app_data_dir);
            for id in deferred {
                if !pending.contains(id) {
                    pending.push(id.clone());
                }
            }
            save_pending_restart_ids(app_data_dir, &pending);
        }
    }
    append_sync_log(app_data_dir, &outcome, decisions);
    outcome
}

/// Path of the append-only startup sync log.
pub fn sync_log_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("logs").join("efk-sync.log")
}

pub fn append_sync_log(app_data_dir: &Path, outcome: &SyncOutcome, decisions: Vec<Value>) {
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let line = json!({"at_unix": at, "outcome": outcome, "factories": decisions});
    let path = sync_log_path(app_data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
}

fn sync_inner(runner: Arc<dyn CommandRunner>, env: &HashMap<String, String>, sidecar: &Path, installed: &Path) -> (SyncOutcome, Vec<Value>) {
    if !sidecar.is_file() {
        return (SyncOutcome::NoSidecar, vec![]);
    }
    match needs_sync(sidecar, installed) {
        Ok(false) => return (SyncOutcome::InSync, vec![]),
        Ok(true) => {}
        Err(err) => return (SyncOutcome::Failed { code: err.code, message: err.message }, vec![]),
    }
    let spec: CommandSpec = build_install_self(sidecar, installed);
    if let Err(err) = run_with_mapping(runner.clone(), &spec, env) {
        return (SyncOutcome::Failed { code: err.code, message: err.message }, vec![]);
    }
    let DaemonRestarts { restarted, deferred, warnings, decisions } = restart_factory_daemons(runner, env, installed, 5);
    (SyncOutcome::Synced { restarted, deferred, warnings: warnings.into_iter().map(|w| w.message).collect() }, decisions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::CommandOutput;
    use serde_json::{json, Value};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[derive(Default)]
    struct FakeRunner {
        calls: Mutex<Vec<CommandSpec>>,
        queue: Mutex<Vec<Result<CommandOutput, String>>>,
    }

    impl FakeRunner {
        fn ok(&self, value: Value) {
            self.queue.lock().unwrap().push(Ok(CommandOutput { status: 0, stdout: value.to_string(), stderr: String::new() }));
        }
        fn fail(&self, stderr: &str) {
            self.queue.lock().unwrap().push(Ok(CommandOutput { status: 1, stdout: String::new(), stderr: stderr.to_string() }));
        }
        fn argvs(&self) -> Vec<Vec<String>> {
            self.calls.lock().unwrap().iter().map(|c| c.argv[1..].to_vec()).collect()
        }
    }

    impl CommandRunner for FakeRunner {
        fn run(&self, spec: &CommandSpec, _env: &HashMap<String, String>) -> Result<CommandOutput, String> {
            self.calls.lock().unwrap().push(spec.clone());
            let mut q = self.queue.lock().unwrap();
            if q.is_empty() {
                return Err("empty queue".to_string());
            }
            q.remove(0)
        }
    }

    fn dirs(name: &str, shipped: Option<&[u8]>, installed: Option<&[u8]>) -> (PathBuf, PathBuf) {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("efk-sync-{name}-{stamp}"));
        fs::create_dir_all(root.join("app")).unwrap();
        fs::create_dir_all(root.join("bin")).unwrap();
        let (s, i) = (root.join("app/efk"), root.join("bin/efk"));
        if let Some(b) = shipped { fs::write(&s, b).unwrap(); }
        if let Some(b) = installed { fs::write(&i, b).unwrap(); }
        (s, i)
    }

    /// app data dir next to the temp sidecar
    fn data(sidecar: &Path) -> PathBuf {
        sidecar.parent().unwrap().parent().unwrap().join("data")
    }

    #[test]
    fn deferred_ids_persist_and_survive_an_in_sync_launch() {
        let (s, i) = dirs("persist", Some(b"efk-v2-longer"), Some(b"efk-v1"));
        let r = Arc::new(FakeRunner::default());
        r.ok(json!({"ok":true}));
        r.ok(json!({"factories":[{"id":"busy","root":"/tmp/b","valid":true,"missing":false}],"factories_path":"/tmp/f"}));
        r.ok(json!({"running":true,"in_flight":1,"last_tick_at":"2999-01-01T00:00:00Z","service":{"installed":true}}));
        let d = data(&s);
        save_pending_restart_ids(&d, &["older".to_string()]);
        let out = sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &d);
        assert_eq!(out, SyncOutcome::Synced { restarted: vec![], deferred: vec!["busy".into()], warnings: vec![] });
        assert_eq!(load_pending_restart_ids(&d), vec!["older".to_string(), "busy".to_string()]);
        fs::copy(&s, &i).unwrap();
        assert_eq!(sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &d), SyncOutcome::InSync);
        assert_eq!(load_pending_restart_ids(&d), vec!["older".to_string(), "busy".to_string()]);
        // one log line per launch; the first carries the status that drove the decision
        let log = fs::read_to_string(sync_log_path(&d)).unwrap();
        let lines: Vec<Value> = log.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["outcome"]["state"], "synced");
        assert_eq!(lines[0]["factories"][0]["id"], "busy");
        assert_eq!(lines[0]["factories"][0]["decision"], "defer");
        assert_eq!(lines[0]["factories"][0]["status"]["in_flight"], 1);
        assert_eq!(lines[1]["outcome"]["state"], "in_sync");
    }

    fn status(running: bool, inflight: i64, installed: bool) -> Value {
        json!({"running":running,"last_tick_at":"2030-01-01T00:00:00Z","interval_sec":30,"in_flight":{"produce":inflight,"verify":0},"service":{"installed":installed}})
    }

    #[test]
    fn real_status_shape_restarts_idle_daemon() {
        let (s, i) = dirs("realshape", Some(b"efk-v2-longer"), Some(b"efk-v1"));
        let r = Arc::new(FakeRunner::default());
        r.ok(json!({"ok":true}));
        r.ok(json!({"factories":[{"id":"efk-99870ef6","root":"/tmp/x","valid":true,"missing":false,"running":true}],"factories_path":"/tmp/f"}));
        // verbatim `efk daemon status` from efk a028a44 (no last_tick_at, no in_flight)
        r.ok(json!({"file":"/Users/x/Library/LaunchAgents/dev.efk.daemon.everything-factory-kit-99870ef6.plist","installed":true,"label":"dev.efk.daemon.everything-factory-kit-99870ef6","legacy":[],"running":true,"service":{"installed":true}}));
        r.ok(json!({"ok":true}));
        r.ok(json!({"ok":true}));
        let out = sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s));
        assert_eq!(out, SyncOutcome::Synced { restarted: vec!["efk-99870ef6".into()], deferred: vec![], warnings: vec![] });
    }

    #[test]
    fn same_binary_is_a_noop() {
        let (s, i) = dirs("same", Some(b"efk-v2"), Some(b"efk-v2"));
        let r = Arc::new(FakeRunner::default());
        assert_eq!(sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s)), SyncOutcome::InSync);
        assert!(r.argvs().is_empty());
    }

    #[test]
    fn same_size_different_bytes_still_syncs() {
        let (s, i) = dirs("samesize", Some(b"efk-v2"), Some(b"efk-v1"));
        assert!(needs_sync(&s, &i).unwrap());
    }

    #[test]
    fn missing_sidecar_is_a_noop() {
        let (s, i) = dirs("nosidecar", None, Some(b"efk-v1"));
        let r = Arc::new(FakeRunner::default());
        assert_eq!(sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s)), SyncOutcome::NoSidecar);
        assert!(r.argvs().is_empty());
    }

    #[test]
    fn different_binary_installs_then_restarts_running_factories() {
        let (s, i) = dirs("diff", Some(b"efk-v2-longer"), Some(b"efk-v1"));
        let r = Arc::new(FakeRunner::default());
        r.ok(json!({"ok":true})); // install-self
        r.ok(json!({"factories":[
            {"id":"a","root":"/tmp/a","valid":true,"missing":false},
            {"id":"b","root":"/tmp/b","valid":true,"missing":false},
            {"id":"c","root":"/tmp/c","valid":true,"missing":false}
        ],"factories_path":"/tmp/f"}));
        r.ok(status(true, 0, true)); // a: idle → restart
        r.ok(json!({"ok":true}));
        r.ok(json!({"ok":true}));
        r.ok(status(false, 0, false)); // b: daemon not installed → skipped
        r.ok(status(true, 2, true)); // c: busy → deferred
        let out = sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s));
        assert_eq!(out, SyncOutcome::Synced { restarted: vec!["a".into()], deferred: vec!["c".into()], warnings: vec![] });
        let calls = r.argvs();
        let to = i.parent().unwrap().display().to_string();
        assert_eq!(calls[0], vec!["install-self", "--json", "--to", to.as_str()]);
        assert_eq!(r.calls.lock().unwrap()[0].argv[0], s.display().to_string());
        assert!(calls.iter().any(|c| c.contains(&"uninstall".to_string())));
        assert_eq!(calls.iter().filter(|c| c.contains(&"uninstall".to_string())).count(), 1);
        // every daemon call runs the installed efk, not the sidecar
        for c in r.calls.lock().unwrap().iter().skip(1) {
            assert_eq!(c.argv[0], i.display().to_string());
        }
    }

    #[test]
    fn missing_installed_efk_installs() {
        let (s, i) = dirs("noinstalled", Some(b"efk-v2"), None);
        let r = Arc::new(FakeRunner::default());
        r.ok(json!({"ok":true}));
        r.ok(json!({"factories":[],"factories_path":"/tmp/f"}));
        assert_eq!(sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s)), SyncOutcome::Synced { restarted: vec![], deferred: vec![], warnings: vec![] });
    }

    #[test]
    fn install_failure_is_surfaced_and_no_daemon_is_touched() {
        let (s, i) = dirs("fail", Some(b"efk-v2"), Some(b"efk-v1-x"));
        let r = Arc::new(FakeRunner::default());
        r.fail("permission denied");
        match sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s)) {
            SyncOutcome::Failed { code, message } => {
                assert_eq!(code, "COMMAND_FAILED");
                assert!(message.contains("permission denied"), "{message}");
            }
            other => panic!("expected Failed, got {other:?}"),
        }
        assert_eq!(r.argvs().len(), 1);
        let r2 = Arc::new(FakeRunner::default()); // runner error (spawn failure), not a panic
        assert!(matches!(sync_installed_efk(r2, &HashMap::new(), &s, &i, &data(&s)), SyncOutcome::Failed { .. }));
    }

    #[test]
    fn repeated_launch_after_install_is_a_noop() {
        let (s, i) = dirs("repeat", Some(b"efk-v2"), Some(b"efk-v1"));
        let r = Arc::new(FakeRunner::default());
        r.ok(json!({"ok":true}));
        r.ok(json!({"factories":[],"factories_path":"/tmp/f"}));
        assert!(matches!(sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s)), SyncOutcome::Synced { .. }));
        fs::copy(&s, &i).unwrap(); // what install-self does
        assert_eq!(sync_installed_efk(r.clone(), &HashMap::new(), &s, &i, &data(&s)), SyncOutcome::InSync);
        assert_eq!(r.argvs().len(), 2);
    }
}
