//go:build !windows

package serve

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func codeOf(t *testing.T, err error) string {
	t.Helper()
	var e *efkerr.Error
	if !errors.As(err, &e) {
		t.Fatalf("want *efkerr.Error, got %v", err)
	}
	return e.Code
}

func TestEnsureCertStates(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	c1, _, fp1, err := EnsureCert(dir, now)
	if err != nil {
		t.Fatal(err)
	}
	_, _, fp2, err := EnsureCert(dir, now)
	if err != nil {
		t.Fatal(err)
	}
	if fp1 != fp2 {
		t.Fatalf("fingerprint changed: %s vs %s", fp1, fp2)
	}
	b, _ := pem.Decode(c1)
	if b == nil || Fingerprint(b.Bytes) != fp1 {
		t.Fatalf("fp does not match cert DER")
	}
	cert, err := x509.ParseCertificate(b.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if cert.NotAfter.Year() != now.AddDate(10, 0, 0).Year() {
		t.Fatalf("NotAfter = %v", cert.NotAfter)
	}
	if err := os.Remove(filepath.Join(dir, keyFile)); err != nil {
		t.Fatal(err)
	}
	_, _, _, err = EnsureCert(dir, now)
	if got := codeOf(t, err); got != "SERVE_STATE_CORRUPT" {
		t.Fatalf("code = %s", got)
	}
	after, _ := os.ReadFile(filepath.Join(dir, certFile))
	if !bytes.Equal(after, c1) {
		t.Fatal("cert.pem changed")
	}
	if _, err := os.Stat(filepath.Join(dir, keyFile)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("key.pem was written")
	}
}

func TestAddClientStoresHashOnly(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "serve")
	if _, _, _, err := EnsureCert(dir, time.Now()); err != nil {
		t.Fatal(err)
	}
	tok, err := AddClient(dir, "laptop", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(tok) != 64 {
		t.Fatalf("token len %d", len(tok))
	}
	err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if strings.Contains(string(b), tok) {
			t.Errorf("%s contains the token", p)
		}
		if runtime.GOOS != "windows" {
			st, _ := os.Stat(p)
			if st.Mode().Perm() != 0o600 {
				t.Errorf("%s mode %o", p, st.Mode().Perm())
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	cj, _ := os.ReadFile(filepath.Join(dir, clientsFile))
	if !strings.Contains(string(cj), hashToken(tok)) {
		t.Fatal("clients.json lacks the token hash")
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(dir)
		if st.Mode().Perm() != 0o700 {
			t.Fatalf("dir mode %o", st.Mode().Perm())
		}
	}
}

func TestClientNames(t *testing.T) {
	dir := t.TempDir()
	if _, err := AddClient(dir, "laptop", time.Now()); err != nil {
		t.Fatal(err)
	}
	_, err := AddClient(dir, "laptop", time.Now())
	if got := codeOf(t, err); got != "SERVE_CLIENT_EXISTS" {
		t.Fatalf("code = %s", got)
	}
	if got := codeOf(t, RevokeClient(dir, "nope")); got != "SERVE_CLIENT_UNKNOWN" {
		t.Fatalf("code = %s", got)
	}
	if ValidName("a b") || ValidName(strings.Repeat("a", 65)) || ValidName("") || !ValidName("mac-1.local") {
		t.Fatal("ValidName wrong")
	}
}

func TestAuthorized(t *testing.T) {
	dir := t.TempDir()
	tok, err := AddClient(dir, "laptop", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if name, ok, err := Authorized(dir, tok); err != nil || !ok || name != "laptop" {
		t.Fatalf("got %q %v %v", name, ok, err)
	}
	if _, ok, err := Authorized(dir, tok[:63]); err != nil || ok {
		t.Fatalf("63-char: %v %v", ok, err)
	}
	if err := RevokeClient(dir, "laptop"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := Authorized(dir, tok); err != nil || ok {
		t.Fatalf("revoked: %v %v", ok, err)
	}
	if err := os.WriteFile(filepath.Join(dir, clientsFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err = Authorized(dir, tok)
	if got := codeOf(t, err); got != "SERVE_STATE_CORRUPT" {
		t.Fatalf("code = %s", got)
	}
}

func TestEnsureCertConcurrent(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "serve")
	var wg sync.WaitGroup
	fps := make([]string, 8)
	errs := make([]error, 8)
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, fps[i], errs[i] = EnsureCert(dir, time.Now())
		}()
	}
	wg.Wait()
	for i := range 8 {
		if errs[i] != nil {
			t.Fatal(errs[i])
		}
		if fps[i] != fps[0] {
			t.Fatalf("fingerprints differ: %v", fps)
		}
	}
	c, _ := os.ReadFile(filepath.Join(dir, certFile))
	k, _ := os.ReadFile(filepath.Join(dir, keyFile))
	if _, err := tls.X509KeyPair(c, k); err != nil {
		t.Fatal(err)
	}
}

func TestEnsureCertUnreadable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads mode 000 files")
	}
	dir := t.TempDir()
	if _, _, _, err := EnsureCert(dir, time.Now()); err != nil {
		t.Fatal(err)
	}
	kp := filepath.Join(dir, keyFile)
	key, _ := os.ReadFile(kp)
	if err := os.Chmod(filepath.Join(dir, certFile), 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(dir, certFile), 0o600) })
	_, _, _, err := EnsureCert(dir, time.Now())
	if got := codeOf(t, err); got != "SERVE_STATE_CORRUPT" {
		t.Fatalf("code = %s", got)
	}
	after, _ := os.ReadFile(kp)
	if !bytes.Equal(after, key) {
		t.Fatal("key.pem changed")
	}
}

func TestDirNoHome(t *testing.T) {
	t.Setenv("EFK_SERVE_DIR", "")
	t.Setenv("HOME", "")
	_, err := Dir()
	if got := codeOf(t, err); got != "SERVE_STATE_CORRUPT" {
		t.Fatalf("code = %s", got)
	}
}
