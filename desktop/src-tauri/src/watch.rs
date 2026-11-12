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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time ok")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("efk-watch-{name}-{stamp}"));
        fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    fn spawn_identity_server(root: &str) -> (u16, mpsc::Receiver<String>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let port = listener.local_addr().expect("local addr").port();
        let (tx, rx) = mpsc::channel();
        let root_text = root.to_string();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
            let mut req = [0_u8; 2048];
            let n = stream.read(&mut req).unwrap_or(0);
            let request = String::from_utf8_lossy(&req[..n]).to_string();
            let _ = tx.send(request);

            let body = format!("{{\"root\":\"{}\"}}", root_text.replace('\\', "\\\\"));
            let response = format!(
                "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
        });
        (port, rx, handle)
    }

    #[test]
    fn ac4_poll_identity_sends_host_header_and_accepts_matching_root() {
        let root = temp_dir("host-ok");
        let root_str = root.to_string_lossy().to_string();
        let (port, rx, handle) = spawn_identity_server(&root_str);

        let result = poll_identity(port, &root, Duration::from_secs(1), Duration::from_millis(25));
        assert_eq!(result, Ok(()));

        let request = rx.recv_timeout(Duration::from_secs(1)).expect("request captured");
        assert!(request.contains(&format!("Host: 127.0.0.1:{port}")));
        handle.join().expect("server joined");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ac4_poll_identity_returns_identity_mismatch_for_different_root() {
        let expected = temp_dir("expected");
        let served = temp_dir("served");
        let served_str = served.to_string_lossy().to_string();
        let (port, _rx, handle) = spawn_identity_server(&served_str);

        let result = poll_identity(port, &expected, Duration::from_secs(1), Duration::from_millis(25));
        assert_eq!(result, Err("IDENTITY_MISMATCH".to_string()));
        handle.join().expect("server joined");

        let _ = fs::remove_dir_all(expected);
        let _ = fs::remove_dir_all(served);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn ac4_poll_identity_accepts_symlinked_expected_root() {
        let real_root = temp_dir("real-root");
        let parent = temp_dir("symlink-parent");
        let expected = parent.join("root-link");
        std::os::unix::fs::symlink(&real_root, &expected).expect("create symlink");

        let real_root_str = real_root.to_string_lossy().to_string();
        let (port, _rx, handle) = spawn_identity_server(&real_root_str);
        let result = poll_identity(port, &expected, Duration::from_secs(1), Duration::from_millis(25));

        assert_eq!(result, Ok(()));
        handle.join().expect("server joined");

        let _ = fs::remove_dir_all(real_root);
        let _ = fs::remove_dir_all(parent);
    }

    #[test]
    fn ac4_poll_identity_times_out_as_port_unreachable() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);

        let root = temp_dir("timeout-root");
        let result = poll_identity(port, &root, Duration::from_millis(200), Duration::from_millis(25));
        assert_eq!(result, Err("PORT_UNREACHABLE".to_string()));

        let _ = fs::remove_dir_all(root);
    }
}
