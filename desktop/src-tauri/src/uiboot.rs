//! Hot-loaded UI bundles: resolver, boot handshake and the `efkui://` file server.
//! Mirrors internal/uibundle (Go) and reads the same version vectors; mtimes are never used.
//! Nothing is written inside `ui/<ver>/`; state lives in the sibling `ui-state/` directory.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const MANIFEST: &str = "ui-manifest.json";
pub const DEADLINE: Duration = Duration::from_secs(10);

type Key = [u64; 4];

fn digits(s: &str) -> Option<u64> {
    let ok = !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0'));
    if ok { s.parse().ok() } else { None }
}

fn parse_triple(s: &str) -> Option<Key> {
    let mut it = s.split('.');
    let k = [digits(it.next()?)?, digits(it.next()?)?, digits(it.next()?)?, 0];
    if it.next().is_some() { None } else { Some(k) }
}

pub fn parse_shell(v: &str) -> Option<Key> {
    parse_triple(v)
}

pub fn parse_version(v: &str) -> Option<Key> {
    let (base, ts) = v.split_once("-ui.")?;
    let mut k = parse_triple(base)?;
    if ts.len() != 14 || !ts.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    k[3] = ts.parse().ok()?;
    Some(k)
}

/// minShell <= shell, both well formed.
pub fn compatible(min_shell: &str, shell: &str) -> bool {
    matches!((parse_shell(min_shell), parse_shell(shell)), (Some(m), Some(s)) if m <= s)
}

#[derive(Deserialize)]
struct Manifest {
    version: String,
    min_shell: String,
    sha256: String,
}

fn walk(dir: &Path, base: &Path, out: &mut BTreeMap<String, Vec<u8>>) -> std::io::Result<()> {
    for e in fs::read_dir(dir)? {
        let e = e?;
        let p = e.path();
        let ft = e.file_type()?;
        if ft.is_dir() {
            walk(&p, base, out)?;
        } else if ft.is_file() {
            let rel = p.strip_prefix(base).map_err(std::io::Error::other)?;
            let name = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
            if name != MANIFEST {
                out.insert(name, fs::read(&p)?);
            }
        } else {
            return Err(std::io::Error::other("non-regular entry"));
        }
    }
    Ok(())
}

/// Same algorithm as uibundle.TreeHash: sha256 over "<path>\0<hex sha256>\n" in sorted path order.
pub fn tree_hash(dir: &Path) -> std::io::Result<String> {
    let mut files = BTreeMap::new();
    walk(dir, dir, &mut files)?;
    let mut h = Sha256::new();
    for (n, b) in &files {
        h.update(format!("{n}\0{}\n", hex(&Sha256::digest(b))).as_bytes());
    }
    Ok(hex(&h.finalize()))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn state_dir(root: &Path) -> PathBuf {
    root.parent().unwrap_or_else(|| Path::new(".")).join("ui-state")
}

fn pending_path(state: &Path, ver: &str) -> PathBuf {
    state.join(format!("{ver}.pending"))
}
fn bad_path(state: &Path, ver: &str) -> PathBuf {
    state.join(format!("{ver}.bad"))
}

fn mark_bad(state: &Path, ver: &str) {
    let _ = fs::create_dir_all(state);
    let _ = fs::write(bad_path(state, ver), b"");
    let _ = fs::remove_file(pending_path(state, ver));
}

/// Installed versions that are marked bad (sorted, newest first).
pub fn bad_versions(state: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(state)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".bad")).map(str::to_string))
        .filter(|n| parse_version(n).is_some())
        .collect();
    v.sort_by_key(|n| std::cmp::Reverse(parse_version(n)));
    v
}

/// A bundle dir is usable when its manifest parses, matches the dir name and contract, is
/// compatible with the shell, and the tree hash matches.
fn usable(dir: &Path, ver: &str, shell: &str) -> bool {
    let Ok(raw) = fs::read(dir.join(MANIFEST)) else { return false };
    let Ok(m) = serde_json::from_slice::<Manifest>(&raw) else { return false };
    m.version == ver
        && parse_version(&m.version).is_some()
        && parse_shell(&m.min_shell).is_some()
        && compatible(&m.min_shell, shell)
        && dir.join("index.html").is_file()
        && tree_hash(dir).map(|h| h == m.sha256).unwrap_or(false)
}

/// Picks the highest usable bundle. A bundle with `.pending` left over (crash before ui_ready)
/// is marked `.bad`; `.bad` bundles are skipped.
pub fn resolve(root: &Path, shell: &str) -> Option<String> {
    let state = state_dir(root);
    let mut vs: Vec<String> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| parse_version(n).is_some())
        .collect();
    vs.sort_by_key(|n| std::cmp::Reverse(parse_version(n)));
    for v in vs {
        if bad_path(&state, &v).exists() {
            continue;
        }
        if pending_path(&state, &v).exists() {
            mark_bad(&state, &v);
            continue;
        }
        if usable(&root.join(&v), &v, shell) {
            return Some(v);
        }
    }
    None
}

#[derive(Debug, PartialEq, Eq)]
enum Phase {
    Waiting,
    Ready,
    Expired,
}

pub trait Clock: Send + Sync {
    fn sleep(&self, d: Duration);
}
pub struct RealClock;
impl Clock for RealClock {
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
}

pub trait Navigator: Send + Sync {
    fn to_embedded(&self);
}

/// Boot handshake for one selected bundle.
pub struct BootGuard {
    state: PathBuf,
    ver: String,
    phase: Mutex<Phase>,
}

impl BootGuard {
    /// Writes `<ver>.pending`; Err means the shell must not load the bundle.
    pub fn begin(state: &Path, ver: &str) -> std::io::Result<Self> {
        fs::create_dir_all(state)?;
        fs::write(pending_path(state, ver), b"")?;
        Ok(Self { state: state.to_path_buf(), ver: ver.to_string(), phase: Mutex::new(Phase::Waiting) })
    }

    /// ui_ready: deletes pending and cancels the deadline. After the deadline it is a no-op.
    pub fn ready(&self) {
        let mut p = self.phase.lock().expect("phase lock");
        if *p == Phase::Waiting {
            let _ = fs::remove_file(pending_path(&self.state, &self.ver));
            *p = Phase::Ready;
        }
    }

    /// Deadline hit: `.bad` written, pending deleted, window sent to the embedded UI.
    pub fn expire(&self, nav: &dyn Navigator) {
        let mut p = self.phase.lock().expect("phase lock");
        if *p == Phase::Waiting {
            mark_bad(&self.state, &self.ver);
            *p = Phase::Expired;
            nav.to_embedded();
        }
    }

    pub fn is_live(&self) -> bool {
        *self.phase.lock().expect("phase lock") != Phase::Expired
    }

    pub fn version(&self) -> &str {
        &self.ver
    }

    /// Blocks for DEADLINE on the clock, then expires if ui_ready has not arrived.
    pub fn run_deadline(&self, clock: &dyn Clock, nav: &dyn Navigator) {
        clock.sleep(DEADLINE);
        self.expire(nav);
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct UiStatus {
    pub shell_version: String,
    pub ui_version: Option<String>,
    pub source: &'static str,
    pub last_install_at: Option<String>,
    pub skipped_bad: Vec<String>,
}

pub fn status(root: &Path, shell: &str, active: Option<&BootGuard>) -> UiStatus {
    let state = state_dir(root);
    let live = active.filter(|g| g.is_live());
    let last = live.and_then(|g| {
        let raw = fs::read(state.join(format!("{}.install.json", g.version()))).ok()?;
        serde_json::from_slice::<serde_json::Value>(&raw).ok()?.get("installed_at")?.as_str().map(str::to_string)
    });
    UiStatus {
        shell_version: shell.to_string(),
        ui_version: live.map(|g| g.version().to_string()),
        source: if live.is_some() { "installed" } else { "bundled" },
        last_install_at: last,
        skipped_bad: bad_versions(&state),
    }
}

pub struct Served {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

fn miss(status: u16) -> Served {
    Served { status, content_type: "text/plain", body: Vec::new() }
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// Serves one request from `root` (= ui/<ver>/). GET/HEAD only; the path is decoded once,
/// must stay relative and under the canonical root, and only regular files are returned.
pub fn serve(root: &Path, method: &str, raw_path: &str) -> Served {
    if method != "GET" && method != "HEAD" {
        return miss(405);
    }
    let Some(decoded) = percent_decode(raw_path) else { return miss(404) };
    let rel = decoded.strip_prefix('/').unwrap_or(&decoded);
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') || rel.split('/').any(|s| s == "..") {
        return miss(404);
    }
    let Ok(canon_root) = root.canonicalize() else { return miss(404) };
    let joined = canon_root.join(rel);
    let Ok(meta) = fs::symlink_metadata(&joined) else { return miss(404) };
    if !meta.is_file() {
        return miss(404);
    }
    match joined.canonicalize() {
        Ok(c) if c.starts_with(&canon_root) => {}
        _ => return miss(404),
    }
    let Ok(body) = fs::read(&joined) else { return miss(404) };
    Served { status: 200, content_type: content_type(&joined), body: if method == "HEAD" { Vec::new() } else { body } }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn tmp(tag: &str) -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let p = std::env::temp_dir().join(format!("efk-uiboot-{}-{tag}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    /// Writes ui/<ver> with a valid manifest and returns the ui root.
    fn bundle(base: &Path, ver: &str, min_shell: &str) -> PathBuf {
        let root = base.join("ui");
        let d = root.join(ver);
        fs::create_dir_all(d.join("assets")).unwrap();
        fs::write(d.join("index.html"), format!("<html>{ver}</html>")).unwrap();
        fs::write(d.join("assets/app.js"), "console.log(1)").unwrap();
        fs::write(d.join("assets/app.css"), "a{}").unwrap();
        let sha = tree_hash(&d).unwrap();
        fs::write(d.join(MANIFEST), format!(r#"{{"version":"{ver}","min_shell":"{min_shell}","sha256":"{sha}"}}"#)).unwrap();
        root
    }

    const V1: &str = "0.1.0-ui.20261119000000";
    const V2: &str = "0.1.0-ui.20261119000001";

    #[test]
    fn ac11_shared_version_vectors() {
        let raw = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../internal/uibundle/testdata/versions.json")).unwrap();
        let fx: serde_json::Value = serde_json::from_str(&raw).unwrap();
        for p in fx["order"].as_array().unwrap() {
            let (a, b) = (p[0].as_str().unwrap(), p[1].as_str().unwrap());
            assert!(parse_version(a).unwrap() > parse_version(b).unwrap(), "{a} > {b}");
        }
        for v in fx["malformed"].as_array().unwrap() {
            assert!(parse_version(v.as_str().unwrap()).is_none(), "{v}");
        }
        for v in fx["bad_shells"].as_array().unwrap() {
            assert!(parse_shell(v.as_str().unwrap()).is_none(), "{v}");
        }
        for c in fx["compatible"].as_array().unwrap() {
            assert_eq!(compatible(c[0].as_str().unwrap(), c[1].as_str().unwrap()), c[2].as_bool().unwrap(), "{c}");
        }
    }

    #[test]
    fn ac4_picks_highest_compatible_skips_incompatible_and_bad_hash() {
        let b = tmp("pick");
        bundle(&b, V1, "0.1.0");
        let root = bundle(&b, V2, "0.1.0");
        assert_eq!(resolve(&root, "0.1.0").as_deref(), Some(V2));
        // newest needs a newer shell -> falls back to the older one
        let b2 = tmp("minshell");
        bundle(&b2, V1, "0.1.0");
        let root2 = bundle(&b2, V2, "0.2.0");
        assert_eq!(resolve(&root2, "0.1.0").as_deref(), Some(V1));
        // newest has a tampered file -> skipped
        fs::write(root2.join(V1).join("index.html"), "tampered").unwrap();
        assert_eq!(resolve(&root2, "0.1.0"), None);
        assert_eq!(resolve(&b.join("missing"), "0.1.0"), None);
    }

    #[test]
    fn ac11_resolver_skips_malformed_manifest() {
        let b = tmp("malformed");
        let root = bundle(&b, V2, "0.1");
        assert_eq!(resolve(&root, "0.1.0"), None);
        fs::write(root.join(V2).join(MANIFEST), "{").unwrap();
        assert_eq!(resolve(&root, "0.1.0"), None);
        fs::create_dir_all(root.join("0.1")).unwrap();
        assert_eq!(resolve(&root, "0.1.0"), None);
    }

    #[test]
    fn ac5_pending_without_ready_marks_bad_next_start_and_tree_hash_unchanged() {
        let b = tmp("crash");
        bundle(&b, V1, "0.1.0");
        let root = bundle(&b, V2, "0.1.0");
        let state = state_dir(&root);
        let before = tree_hash(&root.join(V2)).unwrap();
        let _g = BootGuard::begin(&state, V2).unwrap(); // crash: ready never arrives
        assert!(pending_path(&state, V2).exists());
        assert_eq!(resolve(&root, "0.1.0").as_deref(), Some(V1));
        assert!(bad_path(&state, V2).exists());
        assert!(!pending_path(&state, V2).exists());
        assert_eq!(resolve(&root, "0.1.0").as_deref(), Some(V1));
        assert_eq!(tree_hash(&root.join(V2)).unwrap(), before);
        assert_eq!(bad_versions(&state), vec![V2.to_string()]);
        assert_eq!(status(&root, "0.1.0", None).skipped_bad, vec![V2.to_string()]);
    }

    #[test]
    fn ac5_ready_deletes_pending_and_leaves_tree_untouched() {
        let b = tmp("ready");
        let root = bundle(&b, V2, "0.1.0");
        let state = state_dir(&root);
        let before = tree_hash(&root.join(V2)).unwrap();
        let g = BootGuard::begin(&state, V2).unwrap();
        g.ready();
        g.ready();
        assert!(!pending_path(&state, V2).exists());
        assert_eq!(tree_hash(&root.join(V2)).unwrap(), before);
        assert_eq!(resolve(&root, "0.1.0").as_deref(), Some(V2));
    }

    struct FakeNav(AtomicUsize);
    impl Navigator for FakeNav {
        fn to_embedded(&self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
    /// Fake clock: records the requested sleep and runs `during` instead of waiting.
    struct FakeClock {
        slept: Mutex<Vec<Duration>>,
        during: Box<dyn Fn() + Send + Sync>,
    }
    impl Clock for FakeClock {
        fn sleep(&self, d: Duration) {
            self.slept.lock().unwrap().push(d);
            (self.during)();
        }
    }

    #[test]
    fn ac9_deadline_without_ready_marks_bad_and_navigates_embedded() {
        let b = tmp("deadline");
        let root = bundle(&b, V2, "0.1.0");
        let state = state_dir(&root);
        let g = BootGuard::begin(&state, V2).unwrap();
        let (clock, nav) = (FakeClock { slept: Mutex::new(vec![]), during: Box::new(|| {}) }, FakeNav(AtomicUsize::new(0)));
        g.run_deadline(&clock, &nav);
        assert_eq!(*clock.slept.lock().unwrap(), vec![Duration::from_secs(10)]);
        assert!(bad_path(&state, V2).exists());
        assert!(!pending_path(&state, V2).exists());
        assert_eq!(nav.0.load(Ordering::SeqCst), 1);
        // late ui_ready: no-op, .bad survives
        g.ready();
        assert!(bad_path(&state, V2).exists());
        let s = status(&root, "0.1.0", Some(&g));
        assert_eq!((s.source, s.ui_version), ("bundled", None));
    }

    #[test]
    fn ac9_ready_before_deadline_cancels_timer() {
        let b = tmp("cancel");
        let root = bundle(&b, V2, "0.1.0");
        let state = state_dir(&root);
        let g = Arc::new(BootGuard::begin(&state, V2).unwrap());
        let g2 = g.clone();
        let clock = FakeClock { slept: Mutex::new(vec![]), during: Box::new(move || g2.ready()) };
        let nav = FakeNav(AtomicUsize::new(0));
        g.run_deadline(&clock, &nav);
        assert_eq!(nav.0.load(Ordering::SeqCst), 0);
        assert!(!bad_path(&state, V2).exists());
        assert!(!pending_path(&state, V2).exists());
        assert_eq!(status(&root, "0.1.0", Some(&g)).source, "installed");
    }

    #[test]
    fn status_reads_install_time() {
        let b = tmp("status");
        let root = bundle(&b, V2, "0.1.0");
        let state = state_dir(&root);
        fs::create_dir_all(&state).unwrap();
        fs::write(state.join(format!("{V2}.install.json")), r#"{"installed_at":"2026-11-19T10:00:00Z"}"#).unwrap();
        let g = BootGuard::begin(&state, V2).unwrap();
        let s = status(&root, "0.1.0", Some(&g));
        assert_eq!(s.last_install_at.as_deref(), Some("2026-11-19T10:00:00Z"));
        assert_eq!((s.source, s.ui_version.as_deref(), s.shell_version.as_str()), ("installed", Some(V2), "0.1.0"));
        let none = status(&root, "0.1.0", None);
        assert_eq!((none.source, none.last_install_at), ("bundled", None));
    }

    #[test]
    fn ac4_ac8_protocol_serves_bundle_and_rejects_escapes() {
        let b = tmp("serve");
        let root = bundle(&b, V2, "0.1.0");
        let d = root.join(V2);
        fs::write(b.join("secret.txt"), "secret").unwrap();
        fs::create_dir_all(d.join("sub")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(b.join("secret.txt"), d.join("link.txt")).unwrap();
            std::os::unix::fs::symlink(d.join("index.html"), d.join("inner-link.html")).unwrap();
        }
        let ok = serve(&d, "GET", "/index.html");
        assert_eq!((ok.status, ok.content_type), (200, "text/html"));
        assert_eq!(ok.body, fs::read(d.join("index.html")).unwrap());
        assert_eq!(serve(&d, "GET", "/").body, ok.body);
        let js = serve(&d, "GET", "/assets/app.js");
        assert_eq!((js.status, js.content_type), (200, "text/javascript"));
        let css = serve(&d, "GET", "/assets/app.css");
        assert_eq!((css.status, css.content_type), (200, "text/css"));
        let head = serve(&d, "HEAD", "/index.html");
        assert_eq!((head.status, head.body.len()), (200, 0));
        for p in [
            "/../x", "/%2e%2e/x", "/%2E%2E%2Fx", "//etc/passwd", "/etc/passwd", "/assets/../../secret.txt", "/link.txt",
            "/inner-link.html", "/sub", "/assets", "/nope.js", "/a%5Cb", "/a%00b", "/%zz", "/%2",
        ] {
            assert_eq!(serve(&d, "GET", p).status, 404, "{p}");
        }
        assert_eq!(serve(&d, "POST", "/index.html").status, 405);
        assert_eq!(serve(&d, "PUT", "/index.html").status, 405);
        assert_eq!(content_type(Path::new("a.woff2")), "font/woff2");
        assert_eq!(content_type(Path::new("a.svg")), "image/svg+xml");
        assert_eq!(content_type(Path::new("a.png")), "image/png");
        assert_eq!(content_type(Path::new("a.mjs")), "text/javascript");
        assert_eq!(content_type(Path::new("a.json")), "application/json");
        assert_eq!(content_type(Path::new("a.bin")), "application/octet-stream");
    }
}
