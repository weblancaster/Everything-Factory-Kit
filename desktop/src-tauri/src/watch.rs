use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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

pub fn load_watchers(path: &Path) -> Vec<WatchRecord> {
    let body = fs::read_to_string(path).unwrap_or_else(|_| "[]".to_string());
    serde_json::from_str(&body).unwrap_or_default()
}

pub fn save_watchers(path: &Path, records: &[WatchRecord]) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = serde_json::to_string_pretty(records).unwrap_or_else(|_| "[]".to_string());
    let _ = fs::write(path, payload);
}

pub struct RealProcessTable;

impl ProcessTable for RealProcessTable {
    fn lookup(&self, pid: u32) -> Option<ProcessInfo> {
        #[cfg(target_os = "windows")]
        {
            let _ = pid;
            return None;
        }

        #[cfg(not(target_os = "windows"))]
        {
            let out = std::process::Command::new("ps")
                .args(["-o", "lstart=", "-p", &pid.to_string()])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if raw.is_empty() {
                return None;
            }
            // example: "Mon Jan  2 15:04:05 2006"
            let parsed = parse_ps_lstart_ms(&raw)?;
            Some(ProcessInfo { pid, started_at_ms: parsed })
        }
    }

    fn kill(&mut self, pid: u32) {
        #[cfg(target_os = "windows")]
        {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .output();
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .output();
        }
    }
}

fn parse_ps_lstart_ms(raw: &str) -> Option<u64> {
    // We only need stable identity values for "same PID, same start time" checks.
    // Hashing the ps lstart line is deterministic across calls for the same process.
    let mut hash: u64 = 1469598103934665603;
    for byte in raw.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(1099511628211);
    }
    Some(hash)
}

pub fn poll_identity(port: u16, expected_root: &Path, timeout: Duration, interval: Duration) -> Result<(), String> {
    let started = Instant::now();
    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse::<SocketAddr>()
        .map_err(|err| err.to_string())?;

    while started.elapsed() <= timeout {
        if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(100)) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
            let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
            let request = format!(
                "GET /api/identity HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(request.as_bytes());
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            let response = String::from_utf8_lossy(&buf).to_string();
            let mut parts = response.split("\r\n\r\n");
            let head = parts.next().unwrap_or_default();
            let body = parts.next().unwrap_or_default();
            if head.contains(" 403 ") {
                return Err("PORT_UNREACHABLE".to_string());
            }
            if !head.contains(" 200 ") {
                std::thread::sleep(interval);
                continue;
            }
            let parsed: Value = serde_json::from_str(body).map_err(|_| "PORT_UNREACHABLE".to_string())?;
            let root = parsed
                .get("root")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "PORT_UNREACHABLE".to_string())?;

            let expected = std::fs::canonicalize(expected_root).map_err(|_| "IDENTITY_MISMATCH".to_string())?;
            let got = std::fs::canonicalize(root).map_err(|_| "IDENTITY_MISMATCH".to_string())?;
            if expected == got {
                return Ok(());
            }
            return Err("IDENTITY_MISMATCH".to_string());
        }
        std::thread::sleep(interval);
    }

    Err("PORT_UNREACHABLE".to_string())
}
