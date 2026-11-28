//! Remote mode: run efk commands on another computer's `efk serve` over pinned TLS.
use crate::runner::{CommandOutput, CommandRunner, CommandSpec};
use crate::ApiError;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

pub const FP_MISMATCH: &str = "REMOTE_FINGERPRINT_MISMATCH";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conn {
    pub address: String,
    pub fingerprint: String,
    pub token: String,
}

impl std::fmt::Debug for Conn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Conn").field("address", &self.address).field("fingerprint", &self.fingerprint).field("token", &"<redacted>").finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Identity {
    pub v: u32,
    pub efk_bin: String,
    pub version: String,
    pub build: String,
    pub hostname: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Saved {
    pub conn: Conn,
    pub identity: Identity,
}

fn hex64(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

pub fn parse_conn(raw: &str) -> Result<Conn, ApiError> {
    let bad = || ApiError::new("CONNECTION_INVALID", "Paste the whole line efk serve pair printed (efk://host:port?fp=…&token=…)");
    let url = tauri::Url::parse(raw.trim()).map_err(|_| bad())?;
    if url.scheme() != "efk" || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() || !(url.path().is_empty() || url.path() == "/") {
        return Err(bad());
    }
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(bad)?.to_string();
    let port = url.port().filter(|p| *p != 0).ok_or_else(bad)?;
    let (mut fp, mut token) = (None, None);
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "fp" if fp.is_none() => fp = Some(v.to_string()),
            "token" if token.is_none() => token = Some(v.to_string()),
            _ => return Err(bad()),
        }
    }
    let fingerprint = fp.filter(|s| hex64(s)).ok_or_else(bad)?;
    let token = token.filter(|s| hex64(s)).ok_or_else(bad)?;
    Ok(Conn { address: format!("{host}:{port}"), fingerprint, token })
}

pub fn fp_of(der: &[u8]) -> String {
    Sha256::digest(der).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug)]
struct Pinned {
    fp: String,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(&self, end_entity: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        if fp_of(end_entity.as_ref()) == self.fp {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(FP_MISMATCH.to_string()))
        }
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is not used".to_string()))
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// One HTTP exchange; tests swap in a fake.
pub trait Transport: Send + Sync {
    /// (status, body) or a transport error text (source chain joined with ": ").
    fn send(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(u16, String), String>;
    fn address(&self) -> String;
}

pub struct Https {
    client: reqwest::Client,
    conn: Conn,
}

/// Builds the pinned TLS 1.3 client (async reqwest; safe to create and drop on any thread).
pub fn https(conn: &Conn) -> Result<Https, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned { fp: conn.fingerprint.clone(), provider }))
        .with_no_client_auth();
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(cfg)
        .no_proxy() // a pinned LAN/VPN address must not route through HTTPS_PROXY
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(660))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(Https { client, conn: conn.clone() })
}

fn chain(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        s.push_str(": ");
        s.push_str(&c.to_string());
        cur = c.source();
    }
    s
}

impl Transport for Https {
    /// Sync on purpose: callers are spawn_blocking threads (proven safe in Task 1) and tests.
    fn send(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(u16, String), String> {
        let url = format!("https://{}{}", self.conn.address, path);
        let mut rb = if method == "GET" { self.client.get(url) } else { self.client.post(url) };
        rb = rb.bearer_auth(&self.conn.token);
        if let Some(b) = body {
            rb = rb.json(b);
        }
        tauri::async_runtime::block_on(async move {
            let resp = rb.send().await.map_err(|e| chain(&e))?;
            let status = resp.status().as_u16();
            resp.text().await.map(|t| (status, t)).map_err(|e| chain(&e))
        })
    }
    fn address(&self) -> String {
        self.conn.address.clone()
    }
}

fn err_line(code: &str, message: &str, remediation: &str) -> String {
    json!({ "error_code": code, "message": message, "remediation": remediation }).to_string()
}

/// Transport failure as an efkerr stderr line, so run_with_mapping keeps its code.
pub fn transport_error_line(err: &str, address: &str) -> String {
    if err.contains(FP_MISMATCH) {
        err_line(FP_MISMATCH, &format!("The EFK server at {address} presented a different certificate"), "If you reset efk serve on purpose, pair this computer again; otherwise do not connect: someone may be intercepting the connection.")
    } else {
        err_line("REMOTE_UNREACHABLE", &format!("Cannot reach the EFK server at {address}: {err}"), "If you were changing something, it may have finished: refresh to check. Then check that efk serve runs on that computer and that this computer can reach its address (same network, or a VPN such as Tailscale).")
    }
}

#[derive(Deserialize)]
struct RunResponse {
    status: i32,
    stdout: String,
    stderr: String,
}

pub struct RemoteRunner {
    pub t: Arc<dyn Transport>,
}

impl CommandRunner for RemoteRunner {
    fn run(&self, spec: &CommandSpec, _env: &HashMap<String, String>) -> Result<CommandOutput, String> {
        let body = json!({ "argv": spec.argv, "cwd": spec.cwd, "stdin": spec.stdin });
        let fail = |stderr: String| CommandOutput { status: 1, stdout: String::new(), stderr };
        Ok(match self.t.send("POST", "/v1/run", Some(&body)) {
            Ok((200, text)) => match serde_json::from_str::<RunResponse>(&text) {
                Ok(v) => CommandOutput { status: v.status, stdout: v.stdout, stderr: v.stderr },
                Err(_) => fail(err_line("PARSE_FAILED", "The EFK server sent an unreadable reply", "")),
            },
            Ok((_, text)) => fail(text.trim().replace('\n', " ")),
            Err(e) => fail(transport_error_line(&e, &self.t.address())),
        })
    }
}

pub fn fetch_identity(t: &dyn Transport) -> Result<Identity, ApiError> {
    let to_err = |line: String| crate::parse_cli_error(&line).unwrap_or_else(|| ApiError::new("COMMAND_FAILED", line));
    match t.send("GET", "/v1/identity", None) {
        Ok((200, text)) => {
            let id: Identity = serde_json::from_str(&text).map_err(|_| ApiError::new("PARSE_FAILED", "The EFK server sent an unreadable identity"))?;
            if id.v != 1 {
                let mut e = ApiError::new("REMOTE_INCOMPATIBLE", format!("The EFK server speaks protocol v{}; this app needs v1", id.v));
                e.remediation = Some("Install the same EFK release on both computers.".to_string());
                return Err(e);
            }
            Ok(id)
        }
        Ok((_, text)) => Err(to_err(text.trim().to_string())),
        Err(e) => Err(to_err(transport_error_line(&e, &t.address()))),
    }
}

/// The view the UI may see: never the token or the full fingerprint.
pub fn status_value(saved: Option<&Saved>) -> Value {
    match saved {
        None => json!({ "mode": "local" }),
        Some(s) => json!({ "mode": "remote", "hostname": s.identity.hostname, "address": s.conn.address, "version": s.identity.version, "build": s.identity.build }),
    }
}

pub fn load(path: &Path) -> Option<Saved> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

pub fn save(path: &Path, saved: &Saved) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(saved).map_err(std::io::Error::other)?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    {
        use std::io::Write;
        let mut f = opts.open(&tmp)?;
        f.write_all(&body)?;
    }
    fs::rename(&tmp, path)
}

pub fn forget(path: &Path) {
    let _ = fs::remove_file(path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn a64() -> String {
        "a".repeat(64)
    }
    fn b64() -> String {
        "b".repeat(64)
    }

    #[test]
    fn parse_conn_accepts() {
        let c = parse_conn(&format!("efk://ms-a2:7643?fp={}&token={}", a64(), b64())).expect("ok");
        assert_eq!(c, Conn { address: "ms-a2:7643".to_string(), fingerprint: a64(), token: b64() });
        let c6 = parse_conn(&format!("efk://[::1]:7643?fp={}&token={}", a64(), b64())).expect("ipv6");
        assert_eq!(c6.address, "[::1]:7643");
    }

    #[test]
    fn parse_conn_rejects() {
        let (a, b) = (a64(), b64());
        let bad = [
            format!("efk://ms-a2?fp={a}&token={b}"),
            format!("efk://ms-a2:0?fp={a}&token={b}"),
            format!("efk://ms-a2:7643/x?fp={a}&token={b}"),
            format!("https://ms-a2:7643?fp={a}&token={b}"),
            format!("efk://ms-a2:7643?fp={}&token={b}", "A".repeat(64)),
            format!("efk://ms-a2:7643?fp={}&token={b}", "a".repeat(63)),
            format!("efk://ms-a2:7643?fp={a}"),
            format!("efk://ms-a2:7643?fp={a}&token={b}&x=1"),
        ];
        for raw in bad {
            let err = parse_conn(&raw).expect_err(&raw);
            assert_eq!(err.code, "CONNECTION_INVALID", "{raw}");
        }
        let good = parse_conn(&format!("efk://ms-a2:7643?fp={a}&token={b}")).expect("ok");
        assert!(!format!("{:?}", good).contains(&b));
    }

    struct Fake {
        reply: Mutex<Option<Result<(u16, String), String>>>,
        seen: Mutex<Vec<Value>>,
    }

    impl Fake {
        fn new(reply: Result<(u16, String), String>) -> Self {
            Fake { reply: Mutex::new(Some(reply)), seen: Mutex::new(vec![]) }
        }
    }

    impl Transport for Fake {
        fn send(&self, _method: &str, _path: &str, body: Option<&Value>) -> Result<(u16, String), String> {
            if let Some(b) = body {
                self.seen.lock().unwrap().push(b.clone());
            }
            self.reply.lock().unwrap().take().expect("one reply")
        }
        fn address(&self) -> String {
            "fake-host:7643".to_string()
        }
    }

    fn spec() -> CommandSpec {
        CommandSpec { argv: vec!["/opt/efk".to_string(), "pending".to_string()], cwd: Some("/r".to_string()), stdin: None }
    }

    #[test]
    fn runner_maps_200_body_and_sends_spec() {
        let fake = Arc::new(Fake::new(Ok((200, r#"{"status":3,"stdout":"o","stderr":"e"}"#.to_string()))));
        let runner = RemoteRunner { t: fake.clone() };
        let out = runner.run(&spec(), &HashMap::new()).expect("ok");
        assert_eq!(out, CommandOutput { status: 3, stdout: "o".to_string(), stderr: "e".to_string() });
        assert_eq!(fake.seen.lock().unwrap()[0], json!({"argv":["/opt/efk","pending"],"cwd":"/r","stdin":null}));
    }

    #[test]
    fn runner_maps_401_to_cli_error() {
        let body = "{\"error_code\":\"REMOTE_UNAUTHORIZED\",\"message\":\"m\",\"remediation\":\"r\"}\n".to_string();
        let runner = RemoteRunner { t: Arc::new(Fake::new(Ok((401, body)))) };
        let err = crate::run_with_mapping(Arc::new(runner), &spec(), &HashMap::new()).expect_err("401");
        assert_eq!(err.code, "REMOTE_UNAUTHORIZED");
        assert_eq!(err.remediation.as_deref(), Some("r"));
    }

    #[test]
    fn runner_maps_transport_errors() {
        let runner = RemoteRunner { t: Arc::new(Fake::new(Err("tls: invalid peer certificate: Other(REMOTE_FINGERPRINT_MISMATCH)".to_string()))) };
        let err = crate::run_with_mapping(Arc::new(runner), &spec(), &HashMap::new()).expect_err("fp");
        assert_eq!(err.code, "REMOTE_FINGERPRINT_MISMATCH");

        let runner = RemoteRunner { t: Arc::new(Fake::new(Err("connection refused".to_string()))) };
        let err = crate::run_with_mapping(Arc::new(runner), &spec(), &HashMap::new()).expect_err("down");
        assert_eq!(err.code, "REMOTE_UNREACHABLE");
        assert!(err.message.contains("fake-host:7643"), "{}", err.message);
        assert!(err.remediation.is_some());
    }

    #[test]
    fn runner_malformed_200_is_parse_failed() {
        let runner = RemoteRunner { t: Arc::new(Fake::new(Ok((200, r#"{"status":"x"}"#.to_string())))) };
        let out = runner.run(&spec(), &HashMap::new()).expect("ok");
        assert_eq!(out.status, 1);
        assert!(out.stderr.contains("PARSE_FAILED"), "{}", out.stderr);
    }

    #[test]
    fn fetch_identity_incompatible() {
        let f = Fake::new(Ok((200, r#"{"v":2,"efk_bin":"/e","version":"1","build":"b","hostname":"h"}"#.to_string())));
        let err = fetch_identity(&f).expect_err("v2");
        assert_eq!(err.code, "REMOTE_INCOMPATIBLE");
        assert!(err.message.contains("v2"));
        assert_eq!(err.remediation.as_deref(), Some("Install the same EFK release on both computers."));
    }

    #[test]
    fn fetch_identity_bad_json_and_unauthorized() {
        let err = fetch_identity(&Fake::new(Ok((200, "not json".to_string())))).expect_err("json");
        assert_eq!(err.code, "PARSE_FAILED");
        let body = "{\"error_code\":\"REMOTE_UNAUTHORIZED\",\"message\":\"m\",\"remediation\":\"r\"}\n".to_string();
        let err = fetch_identity(&Fake::new(Ok((401, body)))).expect_err("401");
        assert_eq!(err.code, "REMOTE_UNAUTHORIZED");
        let ok = fetch_identity(&Fake::new(Ok((200, r#"{"v":1,"efk_bin":"/e","version":"1","build":"b","hostname":"h"}"#.to_string())))).expect("ok");
        assert_eq!(ok.hostname, "h");
    }

    fn sample() -> Saved {
        Saved {
            conn: Conn { address: "ms-a2:7643".to_string(), fingerprint: a64(), token: b64() },
            identity: Identity { v: 1, efk_bin: "/srv/efk".to_string(), version: "1.2.3".to_string(), build: "abc".to_string(), hostname: "ms-a2".to_string() },
        }
    }

    #[test]
    fn save_mode_and_status_redaction() {
        let dir = std::env::temp_dir().join(format!("efk-remote-test-{}", std::process::id()));
        let path = dir.join("remote.json");
        let s = sample();
        save(&path, &s).expect("save");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(load(&path), Some(s.clone()));
        let status = status_value(Some(&s)).to_string();
        assert!(!status.contains(&s.conn.token));
        assert!(!status.contains(&s.conn.fingerprint));
        assert!(status.contains("ms-a2"));
        assert_eq!(status_value(None), json!({"mode":"local"}));
        forget(&path);
        assert_eq!(load(&path), None);
        let _ = fs::remove_dir_all(&dir);
    }

    /// AC-15: needs a live `efk serve`; EFK_REMOTE_E2E is the connection string `efk serve pair` printed.
    #[test]
    #[ignore]
    fn live_tls_e2e() {
        let raw = std::env::var("EFK_REMOTE_E2E").expect("set EFK_REMOTE_E2E to a connection string");
        let conn = parse_conn(&raw).expect("connection string");
        let id = fetch_identity(&https(&conn).expect("client")).expect("identity");
        assert!(!id.hostname.is_empty());

        let mut flipped = conn.clone();
        let last = flipped.fingerprint.pop().expect("fp");
        flipped.fingerprint.push(match last {
            'a' => 'b',
            'b' => 'a',
            _ => '0',
        });
        if flipped.fingerprint == conn.fingerprint {
            flipped.fingerprint.pop();
            flipped.fingerprint.push('1');
        }
        let err = fetch_identity(&https(&flipped).expect("client")).expect_err("mismatch");
        assert_eq!(err.code, FP_MISMATCH, "{err:?}");

        let mut bad_token = conn.clone();
        bad_token.token = "0".repeat(64);
        let err = fetch_identity(&https(&bad_token).expect("client")).expect_err("token");
        assert_eq!(err.code, "REMOTE_UNAUTHORIZED", "{err:?}");

        let mut down = conn.clone();
        down.address = "127.0.0.1:1".to_string();
        let err = fetch_identity(&https(&down).expect("client")).expect_err("down");
        assert_eq!(err.code, "REMOTE_UNREACHABLE", "{err:?}");
    }

    /// AC-21 (pre-merge): the app's Rust remote path (RemoteRunner + the real command builders)
    /// against a live `efk serve`. EFK_REMOTE_E2E is the connection string `efk serve pair` printed.
    #[test]
    #[ignore]
    fn live_remote_factories_e2e() {
        let raw = std::env::var("EFK_REMOTE_E2E").expect("set EFK_REMOTE_E2E to a connection string");
        let conn = parse_conn(&raw).expect("connection string");
        let t = Arc::new(https(&conn).expect("client"));
        let identity = fetch_identity(t.as_ref()).expect("identity");
        let runner: Arc<dyn CommandRunner> = Arc::new(RemoteRunner { t });
        let bin = std::path::PathBuf::from(&identity.efk_bin);
        let out = crate::run_with_mapping(runner.clone(), &crate::build_factories(&bin), &HashMap::new()).expect("factories");
        let factories: Value = serde_json::from_str(&out.stdout).expect("factories json");
        println!("factories: {}", serde_json::to_string_pretty(&factories).expect("json"));
        let first = factories["factories"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["valid"] == json!(true) && r["missing"] == json!(false)))
            .cloned();
        if let Some(row) = first {
            let root = row["root"].as_str().expect("root");
            let out = crate::run_with_mapping(runner, &crate::build_overview(&bin, root), &HashMap::new()).expect("overview");
            let overview: Value = serde_json::from_str(&out.stdout).expect("overview json");
            println!("overview {} stages: {}", row["id"], overview["stages"]);
        } else {
            println!("no valid factory registered on the server");
        }
    }
}
