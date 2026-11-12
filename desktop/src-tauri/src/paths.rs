use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

pub fn installed_efk_path_for(platform: &str, home: &str, localappdata: Option<&str>) -> String {
    if platform == "windows" {
        let base = localappdata
            .map(|v| v.to_string())
            .unwrap_or_else(|| format!("{home}/AppData/Local"));
        return format!("{base}/efk/bin/efk.exe");
    }
    format!("{home}/.efk/bin/efk")
}

pub fn sidecar_path_from_current_exe(platform: &str, current_exe: &Path) -> PathBuf {
    let dir = current_exe.parent().unwrap_or_else(|| Path::new("."));
    let bin = if platform == "windows" { "efk.exe" } else { "efk" };
    dir.join(bin)
}

pub fn child_path_for(platform: &str, home: &str, process_path: &str, shell_path: Option<&str>) -> String {
    if platform == "windows" {
        return process_path.to_string();
    }
    let login_path = shell_path.unwrap_or(process_path);
    let mut parts: Vec<String> = login_path
        .split(':')
        .filter(|part| !part.is_empty())
        .map(|part| part.to_string())
        .collect();

    let efk_bin = format!("{home}/.efk/bin");
    if !parts.iter().any(|part| part == &efk_bin) {
        parts.insert(0, efk_bin);
    }
    parts.join(":")
}

pub fn capture_login_shell_path(shell: Option<&str>, process_path: &str, timeout: Duration) -> Option<String> {
    let shell = shell?;
    let mut child = std::process::Command::new(shell)
        .arg("-lc")
        .arg("printf %s \"$PATH\"")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let output = child.wait_with_output().ok()?;
                let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if value.is_empty() {
                    return Some(process_path.to_string());
                }
                return Some(value);
            }
            Ok(None) => {
                if start.elapsed() > timeout {
                    let _ = child.kill();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    }
}
