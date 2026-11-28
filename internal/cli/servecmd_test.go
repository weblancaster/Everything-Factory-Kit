//go:build !windows

package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func serveCode(t *testing.T, err error) string {
	t.Helper()
	var e *efkerr.Error
	if !errors.As(err, &e) {
		t.Fatalf("want *efkerr.Error, got %v", err)
	}
	return e.Code
}

func TestPairPrintsConnection(t *testing.T) {
	t.Setenv("EFK_SERVE_DIR", t.TempDir())
	var out, errb bytes.Buffer
	if err := Serve([]string{"pair", "--name", "laptop", "--address", "host.lan:7643"}, &out, &errb); err != nil {
		t.Fatal(err)
	}
	var got map[string]string
	if err := json.Unmarshal(out.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(`^efk://host\.lan:7643\?fp=[0-9a-f]{64}&token=[0-9a-f]{64}$`)
	if !re.MatchString(got["connection"]) {
		t.Fatalf("connection %q", got["connection"])
	}
	if got["name"] != "laptop" || !strings.Contains(got["connection"], "fp="+got["fingerprint"]+"&") || got["note"] == "" {
		t.Fatalf("got %v", got)
	}
}

func TestServeWorkerForbidden(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "serve")
	t.Setenv("EFK_SERVE_DIR", dir)
	t.Setenv("EFK_WORKER_TOKEN", "x")
	for _, args := range [][]string{{}, {"pair", "--name", "a"}, {"clients"}, {"revoke", "a"}} {
		var out, errb bytes.Buffer
		if got := serveCode(t, Serve(args, &out, &errb)); got != "WORKER_FORBIDDEN" {
			t.Errorf("%q: code %s", args, got)
		}
	}
	if _, err := os.Stat(dir); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("serve dir exists: %v", err)
	}
}

func TestServeClientsAndRevoke(t *testing.T) {
	t.Setenv("EFK_SERVE_DIR", t.TempDir())
	var out, errb bytes.Buffer
	if err := Serve([]string{"pair", "--name", "a"}, &out, &errb); err != nil {
		t.Fatal(err)
	}
	clients := func() []map[string]any {
		t.Helper()
		var o, e bytes.Buffer
		if err := Serve([]string{"clients"}, &o, &e); err != nil {
			t.Fatal(err)
		}
		var v struct {
			Clients []map[string]any `json:"clients"`
		}
		if err := json.Unmarshal(o.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(o.String(), "sha256") {
			t.Fatalf("clients output has sha256: %s", o.String())
		}
		return v.Clients
	}
	cs := clients()
	if len(cs) != 1 || cs[0]["name"] != "a" || cs[0]["created_at"] == "" {
		t.Fatalf("clients %v", cs)
	}
	out.Reset()
	if err := Serve([]string{"revoke", "a"}, &out, &errb); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != `{"ok":true}` && !strings.Contains(out.String(), `"ok": true`) {
		t.Fatalf("revoke out %q", out.String())
	}
	if cs := clients(); len(cs) != 0 {
		t.Fatalf("after revoke %v", cs)
	}
	if got := serveCode(t, Serve([]string{"revoke", "a"}, &out, &errb)); got != "SERVE_CLIENT_UNKNOWN" {
		t.Fatalf("code %s", got)
	}
	if got := serveCode(t, Serve([]string{"clients", "x"}, &out, &errb)); got != "USAGE" {
		t.Fatalf("code %s", got)
	}
}

func TestServeListenFailed(t *testing.T) {
	t.Setenv("EFK_SERVE_DIR", t.TempDir())
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	var out, errb bytes.Buffer
	if got := serveCode(t, Serve([]string{"--listen", ln.Addr().String()}, &out, &errb)); got != "SERVE_LISTEN_FAILED" {
		t.Fatalf("code %s", got)
	}
}

func TestServeNoSelfPath(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "serve")
	t.Setenv("EFK_SERVE_DIR", dir)
	old := efkThisPath
	t.Cleanup(func() { efkThisPath = old })
	efkThisPath = func() string { return "" }
	var out, errb bytes.Buffer
	if got := serveCode(t, Serve([]string{"--listen", "127.0.0.1:0"}, &out, &errb)); got != "SERVE_STATE_CORRUPT" {
		t.Fatalf("code %s", got)
	}
	if _, err := os.Stat(dir); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("serve dir exists: %v", err)
	}
}

func TestPairAddressValidation(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("EFK_SERVE_DIR", dir)
	for _, a := range []string{":7643", "h:abc", "h:0", "h:70000", "h", "hôst.lan:7643", "-h:7643", "h_x:7643", "a..b:7643"} {
		var out, errb bytes.Buffer
		if got := serveCode(t, Serve([]string{"pair", "--name", "x", "--address", a}, &out, &errb)); got != "USAGE" {
			t.Errorf("%q: code %s", a, got)
		}
	}
	for _, n := range []string{"", "a b", strings.Repeat("a", 65)} {
		var out, errb bytes.Buffer
		if got := serveCode(t, Serve([]string{"pair", "--name", n}, &out, &errb)); got != "USAGE" {
			t.Errorf("name %q: code %s", n, got)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "clients.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("clients.json created")
	}
	for i, a := range []string{"ms-a2:7643", "100.64.0.7:7643", "[fd7a:115c::1]:7643", "MS-A2.tail1234.ts.net:7643"} {
		var out, errb bytes.Buffer
		if err := Serve([]string{"pair", "--name", "ok" + string(rune('a'+i)), "--address", a}, &out, &errb); err != nil {
			t.Errorf("%q: %v", a, err)
		}
	}
}

func TestExposureWarning(t *testing.T) {
	for _, c := range []struct {
		addr string
		warn bool
	}{{"127.0.0.1:7643", false}, {"[::1]:7643", false}, {"0.0.0.0:7643", true}, {"[::]:7643", true}, {"192.168.1.5:7643", true}} {
		a, err := net.ResolveTCPAddr("tcp", c.addr)
		if err != nil {
			t.Fatal(err)
		}
		got := exposureWarning(a, "alice")
		if (got != "") != c.warn {
			t.Errorf("%s: warning %q", c.addr, got)
		}
		if c.warn && !strings.Contains(got, "can run any command as alice") {
			t.Errorf("%s: wording %q", c.addr, got)
		}
	}
}
