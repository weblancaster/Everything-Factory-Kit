package uibundle

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func mkBundle(t *testing.T, dir, ver, sha string, files map[string]string) string {
	t.Helper()
	bs := map[string][]byte{}
	for k, v := range files {
		bs[k] = []byte(v)
	}
	if sha == "" {
		sha = TreeHash(bs)
	}
	mj, _ := json.Marshal(Manifest{Version: ver, MinShell: "0.1.0", SHA256: sha})
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	add := func(n string, b []byte) {
		_ = tw.WriteHeader(&tar.Header{Name: n, Mode: 0o644, Size: int64(len(b)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(b)
	}
	add(ManifestName, mj)
	for k, v := range bs {
		add(k, v)
	}
	_ = tw.Close()
	p := filepath.Join(dir, "ui-"+ver+".tar")
	if err := os.WriteFile(p, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

var site = map[string]string{"index.html": "<html></html>", "assets/app.js": "x()"}

func TestInstallExtractsAndVerifies(t *testing.T) {
	d, root := t.TempDir(), filepath.Join(t.TempDir(), "ui")
	m, dst, err := Install(mkBundle(t, d, "0.1.0-ui.20261119000000", "", site), root)
	if err != nil || m.Version != "0.1.0-ui.20261119000000" || dst != filepath.Join(root, V0) {
		t.Fatal(m, dst, err)
	}
	for _, f := range []string{"index.html", "assets/app.js", ManifestName} {
		if _, err := os.Stat(filepath.Join(dst, f)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInstallRejectsBadHashWritesNothing(t *testing.T) {
	d, root := t.TempDir(), filepath.Join(t.TempDir(), "ui")
	_, _, err := Install(mkBundle(t, d, "0.1.0-ui.20261119000000", strings.Repeat("0", 64), site), root)
	if err == nil || !strings.Contains(err.Error(), "UI_BUNDLE_INVALID") {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, V0)); err == nil {
		t.Fatal("extracted despite bad hash")
	}
}

const V0 = "0.1.0-ui.20261119000000"

func TestInstallKeepsHighestThreeBySemverNotMtime(t *testing.T) {
	d := t.TempDir()
	base := t.TempDir()
	root := filepath.Join(base, "ui")
	vs := []string{"0.1.0-ui.20261119000001", "0.1.0-ui.20261119000002", "0.2.0-ui.20250101000000", "0.1.0-ui.20261119000003", "0.1.0-ui.20261119000000"}
	for i, v := range vs {
		if _, _, err := Install(mkBundle(t, d, v, "", site), root); err != nil {
			t.Fatal(err)
		}
		// reversed mtimes: later installs get older mtimes
		ts := time.Now().Add(time.Duration(-i) * time.Hour)
		_ = os.Chtimes(filepath.Join(root, v), ts, ts)
	}
	ents, _ := os.ReadDir(root)
	var got []string
	for _, e := range ents {
		got = append(got, e.Name())
	}
	if strings.Join(got, ",") != "0.1.0-ui.20261119000002,0.1.0-ui.20261119000003,0.2.0-ui.20250101000000" {
		t.Fatal(got)
	}
	st, _ := os.ReadDir(StateDir(root))
	var sg []string
	for _, e := range st {
		sg = append(sg, e.Name())
	}
	if strings.Join(sg, ",") != "0.1.0-ui.20261119000002.install.json,0.1.0-ui.20261119000003.install.json,0.2.0-ui.20250101000000.install.json" {
		t.Fatal(sg)
	}
}

func TestInstallWritesInstallJSON(t *testing.T) {
	d, root := t.TempDir(), filepath.Join(t.TempDir(), "ui")
	if _, _, err := Install(mkBundle(t, d, V0, "", site), root); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(StateDir(root), V0+".install.json"))
	if err != nil {
		t.Fatal(err)
	}
	var st struct {
		InstalledAt string `json:"installed_at"`
	}
	if json.Unmarshal(b, &st) != nil {
		t.Fatal(string(b))
	}
	if _, err := time.Parse(time.RFC3339, st.InstalledAt); err != nil {
		t.Fatal(err)
	}
}

// Shared vectors internal/uibundle/testdata/versions.json (the Rust resolver reads the same file).
func TestVersionVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata/versions.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Order      [][2]string `json:"order"`
		Malformed  []string    `json:"malformed"`
		BadShells  []string    `json:"bad_shells"`
		Compatible [][3]any    `json:"compatible"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	for _, p := range fx.Order {
		if c, ok := CompareVersions(p[0], p[1]); !ok || c <= 0 {
			t.Errorf("%s should be > %s", p[0], p[1])
		}
	}
	for _, v := range fx.Malformed {
		if ValidVersion(v) {
			t.Errorf("accepted malformed version %q", v)
		}
	}
	for _, v := range fx.BadShells {
		if ValidShell(v) {
			t.Errorf("accepted malformed shell %q", v)
		}
	}
	for _, c := range fx.Compatible {
		if got := Compatible(c[0].(string), c[1].(string)); got != c[2].(bool) {
			t.Errorf("Compatible(%v,%v)=%v", c[0], c[1], got)
		}
	}
}

func TestInstallRejectsMalformedVersionWritesNothing(t *testing.T) {
	for _, v := range []string{"0.1", "v0.1.0", "0.1.0-ui.123", "01.0.0", "1.0.0"} {
		d, base := t.TempDir(), t.TempDir()
		root := filepath.Join(base, "ui")
		_, _, err := Install(mkBundle(t, d, v, "", site), root)
		if err == nil || !strings.Contains(err.Error(), "UI_BUNDLE_INVALID") {
			t.Errorf("%s: %v", v, err)
		}
		if ents, _ := os.ReadDir(base); len(ents) != 0 {
			t.Errorf("%s wrote %d entries", v, len(ents))
		}
	}
}

func TestReadRejectsUnsafePath(t *testing.T) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	_ = tw.WriteHeader(&tar.Header{Name: "../evil", Mode: 0o644, Size: 1, Typeflag: tar.TypeReg})
	_, _ = tw.Write([]byte("x"))
	_ = tw.Close()
	if _, _, err := Read(&buf); err == nil {
		t.Fatal("accepted ../")
	}
}

// Shared fixture internal/uibundle/testdata/treehash.json: desktop/scripts/build-ui-bundle.test.ts
// reads the same file, so the two hashers must agree.
func TestTreeHashSharedFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/treehash.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Files  map[string]string `json:"files"`
		SHA256 string            `json:"sha256"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	bs := map[string][]byte{}
	for k, v := range fx.Files {
		bs[k] = []byte(v)
	}
	if got := TreeHash(bs); got != fx.SHA256 {
		t.Fatal(got)
	}
}
