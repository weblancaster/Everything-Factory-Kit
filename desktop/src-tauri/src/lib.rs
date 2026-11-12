use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct FactoryRow {
    pub id: String,
    pub root: String,
    pub valid: bool,
    pub missing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Harness {
    Hermes,
    ClaudeCode,
    Generic,
}

impl Harness {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "hermes" => Ok(Self::Hermes),
            "claude-code" => Ok(Self::ClaudeCode),
            "generic" => Ok(Self::Generic),
            _ => Err("HARNESS_UNKNOWN".to_string()),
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandSpec {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
}

pub const ALLOW_LIST: [&str; 8] = [
    "install_self",
    "guide",
    "factories",
    "daemon_status",
    "daemon_install",
    "watch_start",
    "watch_stop",
    "reassign_port",
];

pub fn valid_factory<'a>(id: &str, rows: &'a [FactoryRow]) -> Result<&'a FactoryRow, String> {
    let found = rows.iter().find(|row| row.id == id).ok_or_else(|| "FACTORY_UNKNOWN".to_string())?;
    if !found.valid || found.missing {
        return Err("FACTORY_INVALID".to_string());
    }
    Ok(found)
}

pub fn build_install_self(sidecar: &Path) -> CommandSpec {
    CommandSpec {
        argv: vec![sidecar.display().to_string(), "install-self".to_string(), "--json".to_string()],
        cwd: None,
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
    }
}

pub fn build_factories(installed_efk: &Path) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "factories".to_string(), "--json".to_string()],
        cwd: None,
    }
}

pub fn build_daemon_status(installed_efk: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "daemon".to_string(), "status".to_string()],
        cwd: Some(root.to_string()),
    }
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
    }
}

pub fn build_watch_start(installed_efk: &Path, root: &str) -> CommandSpec {
    CommandSpec {
        argv: vec![installed_efk.display().to_string(), "watch".to_string()],
        cwd: Some(root.to_string()),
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
    }
}

pub fn build_watch_stop() -> CommandSpec {
    CommandSpec {
        argv: vec!["watch_stop".to_string()],
        cwd: None,
    }
}

pub fn installed_efk_path_for(platform: &str, home: &str, localappdata: Option<&str>) -> String {
    if platform == "windows" {
        let base = localappdata
            .map(|v| v.to_string())
            .unwrap_or_else(|| format!("{home}/AppData/Local"));
        return format!("{base}/efk/bin/efk.exe");
    }
    format!("{home}/.efk/bin/efk")
}

pub fn child_path_for(platform: &str, shell: Option<&str>, process_path: &str, shell_path: Option<&str>) -> String {
    if platform == "windows" {
        return process_path.to_string();
    }
    let login_path = shell_path.unwrap_or(process_path);
    let mut parts: Vec<String> = login_path.split(':').map(|x| x.to_string()).collect();
    let shell_bin = shell.unwrap_or("/bin/sh");
    let _ = shell_bin;
    if !parts.iter().any(|p| p.ends_with("/.efk/bin")) {
        parts.insert(0, "$HOME/.efk/bin".to_string());
    }
    parts.join(":")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchRecord {
    pub id: String,
    pub pid: u32,
    pub started_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessInfo {
    pub pid: u32,
    pub started_at_ms: u64,
}

pub trait ProcessTable {
    fn lookup(&self, pid: u32) -> Option<ProcessInfo>;
    fn kill(&mut self, pid: u32);
}

pub fn reap_watchers(records: &[WatchRecord], table: &mut dyn ProcessTable) -> Vec<String> {
    let mut reaped = Vec::new();
    for row in records {
        if let Some(proc_info) = table.lookup(row.pid) {
            if proc_info.started_at_ms == row.started_at_ms {
                table.kill(row.pid);
                reaped.push(row.id.clone());
            }
        }
    }
    reaped
}

pub mod app_commands {
    use super::Harness;

    #[tauri::command]
    pub fn install_self() -> Result<String, String> {
        Ok("install_self".to_string())
    }

    #[tauri::command]
    pub fn guide(harness: String) -> Result<String, String> {
        let parsed = Harness::parse(&harness)?;
        Ok(parsed.as_str().to_string())
    }

    #[tauri::command]
    pub fn factories() -> Result<String, String> {
        Ok("factories".to_string())
    }

    #[tauri::command]
    pub fn daemon_status(id: String) -> Result<String, String> {
        if id.is_empty() {
            return Err("FACTORY_UNKNOWN".to_string());
        }
        Ok("daemon_status".to_string())
    }

    #[tauri::command]
    pub fn daemon_install(id: String) -> Result<String, String> {
        if id.is_empty() {
            return Err("FACTORY_UNKNOWN".to_string());
        }
        Ok("daemon_install".to_string())
    }

    #[tauri::command]
    pub fn watch_start(id: String) -> Result<String, String> {
        if id.is_empty() {
            return Err("FACTORY_UNKNOWN".to_string());
        }
        Ok("watch_start".to_string())
    }

    #[tauri::command]
    pub fn watch_stop(id: String) -> Result<String, String> {
        if id.is_empty() {
            return Err("FACTORY_UNKNOWN".to_string());
        }
        Ok("watch_stop".to_string())
    }

    #[tauri::command]
    pub fn reassign_port(id: String) -> Result<String, String> {
        if id.is_empty() {
            return Err("FACTORY_UNKNOWN".to_string());
        }
        Ok("reassign_port".to_string())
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
        .invoke_handler(tauri::generate_handler![
            app_commands::install_self,
            app_commands::guide,
            app_commands::factories,
            app_commands::daemon_status,
            app_commands::daemon_install,
            app_commands::watch_start,
            app_commands::watch_stop,
            app_commands::reassign_port
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;

    #[test]
    fn ac3_allow_list_has_exact_8_commands() {
        assert_eq!(ALLOW_LIST.len(), 8);
        assert_eq!(
            ALLOW_LIST,
            [
                "install_self",
                "guide",
                "factories",
                "daemon_status",
                "daemon_install",
                "watch_start",
                "watch_stop",
                "reassign_port",
            ]
        );
    }

    #[test]
    fn ac3_unknown_harness_and_invalid_factory_are_rejected() {
        assert_eq!(Harness::parse("unknown").unwrap_err(), "HARNESS_UNKNOWN");
        let rows = vec![FactoryRow {
            id: "efk-a".to_string(),
            root: "/tmp/a".to_string(),
            valid: false,
            missing: false,
        }];
        assert_eq!(valid_factory("efk-a", &rows).unwrap_err(), "FACTORY_INVALID");
        assert_eq!(valid_factory("nope", &rows).unwrap_err(), "FACTORY_UNKNOWN");
    }

    #[test]
    fn ac3_command_argv_is_fixed() {
        let efk = PathBuf::from("/installed/efk");
        let sidecar = PathBuf::from("/sidecar/efk");

        assert_eq!(
            build_install_self(&sidecar).argv,
            vec!["/sidecar/efk", "install-self", "--json"]
        );
        assert_eq!(
            build_guide(&efk, Harness::Hermes).argv,
            vec!["/installed/efk", "guide", "--harness", "hermes"]
        );
        assert_eq!(
            build_factories(&efk).argv,
            vec!["/installed/efk", "factories", "--json"]
        );
        assert_eq!(
            build_daemon_status(&efk, "/root").argv,
            vec!["/installed/efk", "daemon", "status"]
        );
        assert_eq!(
            build_daemon_install(&efk, "/root").argv,
            vec!["/installed/efk", "daemon", "install", "--efk-bin", "/installed/efk"]
        );
        assert_eq!(
            build_watch_start(&efk, "/root").argv,
            vec!["/installed/efk", "watch"]
        );
        assert_eq!(build_watch_stop().argv, vec!["watch_stop"]);
        assert_eq!(
            build_reassign_port(&efk, "efk-a").argv,
            vec!["/installed/efk", "factories", "reassign-port", "efk-a"]
        );
    }

    #[test]
    fn ac10_platform_paths_and_path_source() {
        assert_eq!(
            installed_efk_path_for("macos", "/Users/alice", None),
            "/Users/alice/.efk/bin/efk"
        );
        assert_eq!(
            installed_efk_path_for("linux", "/home/alice", None),
            "/home/alice/.efk/bin/efk"
        );
        assert_eq!(
            installed_efk_path_for("windows", "C:/Users/Alice", Some("C:/Users/Alice/AppData/Local")),
            "C:/Users/Alice/AppData/Local/efk/bin/efk.exe"
        );
        assert_eq!(
            installed_efk_path_for("windows", "C:/Users/Alice", None),
            "C:/Users/Alice/AppData/Local/efk/bin/efk.exe"
        );

        assert_eq!(
            child_path_for("windows", None, "C:/Windows/System32", None),
            "C:/Windows/System32"
        );
        assert_eq!(
            child_path_for("linux", Some("/bin/bash"), "/usr/bin", Some("/usr/local/bin:/usr/bin")),
            "$HOME/.efk/bin:/usr/local/bin:/usr/bin"
        );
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

    #[test]
    fn ac11_reaper_kills_only_matching_pid_and_start_time() {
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
}
