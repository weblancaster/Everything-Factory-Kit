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
	m, dst, err := Install(mkBundle(t, d, "1.0.0", "", site), root)
	if err != nil || m.Version != "1.0.0" || dst != filepath.Join(root, "1.0.0") {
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
	_, _, err := Install(mkBundle(t, d, "1.0.0", strings.Repeat("0", 64), site), root)
	if err == nil || !strings.Contains(err.Error(), "UI_BUNDLE_INVALID") {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "1.0.0")); err == nil {
		t.Fatal("extracted despite bad hash")
	}
}

func TestInstallKeepsLastThree(t *testing.T) {
	d, root := t.TempDir(), filepath.Join(t.TempDir(), "ui")
	for i, v := range []string{"1.0.0", "1.0.1", "1.0.2", "1.0.3", "1.0.4"} {
		if _, _, err := Install(mkBundle(t, d, v, "", site), root); err != nil {
			t.Fatal(err)
		}
		// older installs are strictly older than the next one, regardless of clock granularity
		ts := time.Now().Add(time.Duration(i-10) * time.Minute)
		_ = os.Chtimes(filepath.Join(root, v), ts, ts)
	}
	ents, _ := os.ReadDir(root)
	var got []string
	for _, e := range ents {
		got = append(got, e.Name())
	}
	if strings.Join(got, ",") != "1.0.2,1.0.3,1.0.4" {
		t.Fatal(got)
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
