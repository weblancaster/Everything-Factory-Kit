//! Picks which UI the native shell shows: the newest installed bundle under `<app data>/ui/<version>/`
//! (put there by `efk ui install`) when it is compatible, otherwise the bundled UI.
//!
//! A bundle is compatible when its `ui-manifest.json` has `min_shell` <= the running shell version
//! and its `sha256` matches the files on disk (same tree hash as `internal/uibundle`). A bundle that
//! is selected but never confirms it loaded (`ui_loaded`) is marked bad (`.bad` in its directory)
//! on the next start and skipped from then on. Reinstalling the version replaces the directory and
//! so clears the mark.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

pub const MANIFEST: &str = "ui-manifest.json";
const BAD_MARK: &str = ".bad";
const PENDING_FILE: &str = "ui-pending";

#[derive(Clone, Debug, Deserialize)]
struct Manifest {
    version: String,
    min_shell: String,
    sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Selection {
    pub version: String,
    /// "bundled" or "installed".
    pub source: &'static str,
    #[serde(skip)]
    pub dir: Option<PathBuf>,
}

impl Selection {
    pub fn bundled(shell_version: &str) -> Self {
        Self { version: shell_version.to_string(), source: "bundled", dir: None }
    }
}

/// Numeric dotted version ("1.2.3", "1.2.3-rc1" -> [1,2,3]). None when any part is not a number.
fn parse_version(v: &str) -> Option<Vec<u64>> {
    let core = v.split(['-', '+']).next()?;
    core.split('.').map(|p| p.parse::<u64>().ok()).collect()
}

fn version_le(a: &str, b: &str) -> bool {
    let (Some(mut a), Some(mut b)) = (parse_version(a), parse_version(b)) else {
        return false;
    };
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a <= b
}

fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) -> std::io::Result<()> {
    for e in fs::read_dir(dir)? {
        let e = e?;
        let p = e.path();
        if e.file_type()?.is_dir() {
            walk(&p, base, out)?;
        } else {
            let rel = p.strip_prefix(base).unwrap_or(&p);
            let name = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
            out.push((name, p));
        }
    }
    Ok(())
}

/// sha256 over sorted "<path>\0<hex sha256 of content>\n" records, excluding the manifest and the bad mark.
fn tree_hash(dir: &Path) -> std::io::Result<String> {
    let mut files = Vec::new();
    walk(dir, dir, &mut files)?;
    files.retain(|(n, _)| n != MANIFEST && n != BAD_MARK);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = Sha256::new();
    for (name, path) in files {
        let digest = Sha256::digest(fs::read(path)?);
        h.update(format!("{name}\0{}\n", hex(&digest)).as_bytes());
    }
    Ok(hex(&h.finalize()))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Why a candidate directory is unusable, or its manifest when it is fine.
fn check_bundle(dir: &Path, shell_version: &str) -> Result<Manifest, String> {
    if dir.join(BAD_MARK).exists() {
        return Err("marked bad after a failed load".to_string());
    }
    let raw = fs::read(dir.join(MANIFEST)).map_err(|e| format!("manifest unreadable: {e}"))?;
    let m: Manifest = serde_json::from_slice(&raw).map_err(|e| format!("manifest invalid: {e}"))?;
    if !version_le(&m.min_shell, shell_version) {
        return Err(format!("needs shell {} or newer", m.min_shell));
    }
    if !dir.join("index.html").is_file() {
        return Err("index.html missing".to_string());
    }
    let got = tree_hash(dir).map_err(|e| format!("hash failed: {e}"))?;
    if got != m.sha256 {
        return Err("sha256 mismatch".to_string());
    }
    Ok(m)
}

fn mtime(p: &Path) -> SystemTime {
    fs::metadata(p).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH)
}

/// Newest compatible installed bundle (most recently installed first), else the bundled UI.
pub fn select(ui_root: &Path, shell_version: &str) -> Selection {
    let mut dirs: Vec<(SystemTime, String, PathBuf)> = fs::read_dir(ui_root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| (mtime(&e.path()), e.file_name().to_string_lossy().into_owned(), e.path()))
        .collect();
    dirs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, dir) in dirs {
        if let Ok(m) = check_bundle(&dir, shell_version) {
            return Selection { version: m.version, source: "installed", dir: Some(dir) };
        }
    }
    Selection::bundled(shell_version)
}

/// Start-of-run step: a bundle still pending from the previous start never confirmed its load, so
/// mark it bad; then select; then record the new pick as pending until `confirm_loaded`.
pub fn select_for_start(ui_root: &Path, state_dir: &Path, shell_version: &str) -> Selection {
    let pending = state_dir.join(PENDING_FILE);
    if let Ok(dir) = fs::read_to_string(&pending) {
        let dir = PathBuf::from(dir.trim());
        if dir.starts_with(ui_root) && dir.is_dir() {
            let _ = fs::write(dir.join(BAD_MARK), "load did not complete");
        }
        let _ = fs::remove_file(&pending);
    }
    let sel = select(ui_root, shell_version);
    if let Some(dir) = &sel.dir {
        let _ = fs::create_dir_all(state_dir);
        let _ = fs::write(&pending, dir.display().to_string());
    }
    sel
}

/// The UI reports it rendered: the pending bundle is good.
pub fn confirm_loaded(state_dir: &Path) {
    let _ = fs::remove_file(state_dir.join(PENDING_FILE));
}

/// Resolves a request path inside a bundle dir; None for anything that escapes it.
pub fn resolve_asset(dir: &Path, request_path: &str) -> Option<PathBuf> {
    let rel = request_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    let mut out = dir.to_path_buf();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(p) => out.push(p),
            _ => return None,
        }
    }
    out.is_file().then_some(out)
}

pub fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    fn temp(name: &str) -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).expect("time").as_nanos();
        let d = std::env::temp_dir().join(format!("efk-uiload-{name}-{n}"));
        fs::create_dir_all(&d).expect("mkdir");
        d
    }

    /// Writes a valid bundle `root/<version>` and returns its dir.
    fn bundle(root: &Path, version: &str, min_shell: &str) -> PathBuf {
        let dir = root.join(version);
        fs::create_dir_all(dir.join("assets")).expect("mkdir");
        fs::write(dir.join("index.html"), format!("<html>{version}</html>")).expect("index");
        fs::write(dir.join("assets/app.js"), "console.log(1)").expect("js");
        let sha = tree_hash(&dir).expect("hash");
        let m = serde_json::json!({"version": version, "min_shell": min_shell, "sha256": sha});
        fs::write(dir.join(MANIFEST), m.to_string()).expect("manifest");
        dir
    }

    fn age(dir: &Path, secs_ago: u64) {
        let t = SystemTime::now() - Duration::from_secs(secs_ago);
        fs::File::open(dir).expect("open").set_modified(t).expect("set mtime");
    }

    #[test]
    fn ac5_tree_hash_matches_go_format() {
        // Same vector as internal/uibundle: sha256("a\0" + sha256("x") + "\n").
        let d = temp("hash");
        fs::write(d.join("a"), "x").expect("a");
        let inner = hex(&Sha256::digest(b"x"));
        let want = hex(&Sha256::digest(format!("a\0{inner}\n").as_bytes()));
        assert_eq!(tree_hash(&d).expect("hash"), want);
    }

    #[test]
    fn ac5_picks_newest_compatible_installed_bundle() {
        let root = temp("newest");
        let old = bundle(&root, "0.1.1", "0.1.0");
        let new = bundle(&root, "0.1.2", "0.1.0");
        age(&old, 100);
        age(&new, 10);
        let sel = select(&root, "0.1.0");
        assert_eq!((sel.version.as_str(), sel.source), ("0.1.2", "installed"));
        assert_eq!(sel.dir, Some(new));
    }

    #[test]
    fn ac5_min_shell_too_high_falls_to_older_then_bundled() {
        let root = temp("minshell");
        let ok = bundle(&root, "0.1.1", "0.1.0");
        let high = bundle(&root, "0.2.0", "0.2.0");
        age(&ok, 100);
        age(&high, 10);
        assert_eq!(select(&root, "0.1.0").version, "0.1.1");
        fs::remove_dir_all(&ok).expect("rm");
        assert_eq!(select(&root, "0.1.0"), Selection::bundled("0.1.0"));
        // a shell upgrade makes the newer bundle usable
        assert_eq!(select(&root, "0.2.0").version, "0.2.0");
        assert!(version_le("0.9", "0.10") && !version_le("0.10", "0.9") && version_le("1", "1.0.0"));
        assert!(!version_le("junk", "1.0.0"));
    }

    #[test]
    fn ac5_bad_hash_or_manifest_uses_bundled() {
        let root = temp("badhash");
        let dir = bundle(&root, "0.1.1", "0.1.0");
        fs::write(dir.join("assets/app.js"), "tampered").expect("tamper");
        assert_eq!(select(&root, "0.1.0").source, "bundled");

        let root2 = temp("nomanifest");
        let dir2 = bundle(&root2, "0.1.1", "0.1.0");
        fs::remove_file(dir2.join(MANIFEST)).expect("rm");
        assert_eq!(select(&root2, "0.1.0").source, "bundled");
        assert_eq!(select(&root2.join("absent"), "0.1.0").source, "bundled");
    }

    #[test]
    fn ac6_unconfirmed_bundle_is_marked_bad_and_skipped_next_start() {
        let root = temp("failload");
        let state = temp("failload-state");
        let old = bundle(&root, "0.1.1", "0.1.0");
        let new = bundle(&root, "0.1.2", "0.1.0");
        age(&old, 100);
        age(&new, 10);

        // Start 1 picks 0.1.2 and never confirms.
        assert_eq!(select_for_start(&root, &state, "0.1.0").version, "0.1.2");
        // Start 2: 0.1.2 is marked bad, 0.1.1 is used.
        let second = select_for_start(&root, &state, "0.1.0");
        assert_eq!(second.version, "0.1.1");
        assert!(new.join(BAD_MARK).exists());
        // Start 3 after 0.1.1 confirmed: still 0.1.1, nothing else marked.
        confirm_loaded(&state);
        assert_eq!(select_for_start(&root, &state, "0.1.0").version, "0.1.1");
        assert!(!old.join(BAD_MARK).exists());
        // Marked bundle's hash is unaffected by the mark, but it stays skipped until reinstalled.
        assert_eq!(select(&root, "0.1.0").version, "0.1.1");
    }

    #[test]
    fn asset_paths_cannot_escape_the_bundle() {
        let root = temp("assets");
        let dir = bundle(&root, "0.1.1", "0.1.0");
        assert_eq!(resolve_asset(&dir, "/"), Some(dir.join("index.html")));
        assert_eq!(resolve_asset(&dir, "/assets/app.js"), Some(dir.join("assets/app.js")));
        assert_eq!(resolve_asset(&dir, "/../secret"), None);
        assert_eq!(resolve_asset(&dir, "/assets/../../x"), None);
        assert_eq!(resolve_asset(&dir, "/nope.js"), None);
        assert_eq!(mime_for(Path::new("a.js")), "text/javascript");
    }
}
