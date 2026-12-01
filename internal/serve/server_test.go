//go:build !windows

package serve

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type fixture struct {
	dir   string
	tok   string
	now   *time.Time
	calls *atomic.Int32
	cfg   Config
	h     http.Handler
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	dir := t.TempDir()
	tok, err := AddClient(dir, "laptop", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	f := &fixture{dir: dir, tok: tok, now: &now, calls: &atomic.Int32{}}
	f.cfg = Config{
		Dir:      dir,
		Identity: Identity{V: 1, EfkBin: "/opt/efk", Version: "2.0.0-test", Build: "abc1234", Hostname: "ms-a2"},
		Roots:    func() ([]string, error) { return []string{"/r"}, nil },
		Exec: func(ctx context.Context, client string, req RunRequest) (RunResponse, error) {
			f.calls.Add(1)
			return RunResponse{Status: 0, Stdout: "{}\n", Stderr: ""}, nil
		},
		Now: func() time.Time { return *f.now },
	}
	f.h = Handler(f.cfg)
	return f
}

func (f *fixture) do(method, path, ip, auth, body string) *httptest.ResponseRecorder {
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
	}
	r.RemoteAddr = ip + ":5000"
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	return w
}

func expect(t *testing.T, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if w.Code != status {
		t.Fatalf("status %d, want %d (body %s)", w.Code, status, w.Body.String())
	}
	if code != "" && !strings.Contains(w.Body.String(), `"error_code":"`+code+`"`) {
		t.Fatalf("body %s lacks %s", w.Body.String(), code)
	}
}

func TestAuthRejects(t *testing.T) {
	f := newFixture(t)
	run := `{"argv":["/opt/efk","overview","--json"],"cwd":"/r"}`
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "", run), 401, "REMOTE_UNAUTHORIZED")
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+strings.Repeat("0", 64), run), 401, "REMOTE_UNAUTHORIZED")
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "Basic "+f.tok, run), 401, "REMOTE_UNAUTHORIZED")
	expect(t, f.do("GET", "/v1/identity", "10.0.0.1", "", ""), 401, "REMOTE_UNAUTHORIZED")
	if n := f.calls.Load(); n != 0 {
		t.Fatalf("Exec calls %d", n)
	}
}

func TestRateLimit(t *testing.T) {
	f := newFixture(t)
	bad := "Bearer " + strings.Repeat("0", 64)
	good := "Bearer " + f.tok
	for i := 0; i < 10; i++ {
		expect(t, f.do("GET", "/v1/identity", "10.0.0.1", bad, ""), 401, "REMOTE_UNAUTHORIZED")
	}
	expect(t, f.do("GET", "/v1/identity", "10.0.0.1", good, ""), 429, "REMOTE_RATE_LIMITED")
	expect(t, f.do("GET", "/v1/identity", "10.0.0.2", good, ""), 200, "")
	*f.now = f.now.Add(61 * time.Second)
	expect(t, f.do("GET", "/v1/identity", "10.0.0.1", good, ""), 200, "")
}

func TestRateLimitPrunes(t *testing.T) {
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	s := newServer(Config{Now: func() time.Time { return now }})
	for i := 0; i < 1000; i++ {
		s.recordFail(fmt.Sprintf("10.0.%d.%d", i/256, i%256), now)
	}
	if len(s.fails) != 1000 {
		t.Fatalf("fails = %d", len(s.fails))
	}
	s.recordFail("10.9.9.9", now.Add(61*time.Second))
	if len(s.fails) != 1 {
		t.Fatalf("after prune fails = %d, want 1", len(s.fails))
	}
}

func TestIdentity(t *testing.T) {
	f := newFixture(t)
	w := f.do("GET", "/v1/identity", "10.0.0.1", "Bearer "+f.tok, "")
	expect(t, w, 200, "")
	var got Identity
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got != f.cfg.Identity {
		t.Fatalf("identity %+v", got)
	}
	if !strings.Contains(w.Body.String(), `"v":1`) {
		t.Fatalf("body %s", w.Body.String())
	}
}

func TestRunRoundTrip(t *testing.T) {
	f := newFixture(t)
	w := f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+f.tok, `{"argv":["/opt/efk","overview","--json"],"cwd":"/r"}`)
	expect(t, w, 200, "")
	if got := strings.TrimSpace(w.Body.String()); got != `{"status":0,"stdout":"{}\n","stderr":""}` {
		t.Fatalf("body %s", got)
	}
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+f.tok, `{"argv":[],"bogus":1}`), 400, "REMOTE_ARGV_REJECTED")
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+f.tok, `{"argv":["/opt/efk","serve"],"cwd":"/r"}`), 400, "REMOTE_ARGV_REJECTED")
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+f.tok, `{"argv":["/opt/efk","pending"],"cwd":"/r","stdin":"`+strings.Repeat("a", maxBody)+`"}`), 400, "REMOTE_ARGV_REJECTED")
	if n := f.calls.Load(); n != 1 {
		t.Fatalf("Exec calls %d, want 1", n)
	}
}

func TestRunExecAndRegistryErrors(t *testing.T) {
	f := newFixture(t)
	f.cfg.Exec = func(context.Context, string, RunRequest) (RunResponse, error) {
		return RunResponse{}, os.ErrNotExist
	}
	f.h = Handler(f.cfg)
	expect(t, f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+f.tok, `{"argv":["/opt/efk","overview"],"cwd":"/r"}`), 500, "REMOTE_EXEC_FAILED")
}

func TestCorruptClients(t *testing.T) {
	f := newFixture(t)
	if err := os.WriteFile(filepath.Join(f.dir, clientsFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		expect(t, f.do("GET", "/v1/identity", "10.0.0.1", "Bearer "+f.tok, ""), 500, "SERVE_STATE_CORRUPT")
	}
}

func TestRevokeTakesEffect(t *testing.T) {
	f := newFixture(t)
	expect(t, f.do("GET", "/v1/identity", "10.0.0.1", "Bearer "+f.tok, ""), 200, "")
	if err := RevokeClient(f.dir, "laptop"); err != nil {
		t.Fatal(err)
	}
	expect(t, f.do("GET", "/v1/identity", "10.0.0.1", "Bearer "+f.tok, ""), 401, "REMOTE_UNAUTHORIZED")
}

func TestLogLine(t *testing.T) {
	f := newFixture(t)
	var log bytes.Buffer
	f.cfg.Log = &log
	f.h = Handler(f.cfg)
	w := f.do("POST", "/v1/run", "10.0.0.1", "Bearer "+f.tok, `{"argv":["/opt/efk","ask","--file","-","--dir","/r/.factory"],"cwd":"/r","stdin":"SECRET-STDIN"}`)
	expect(t, w, 200, "")
	line := log.String()
	if strings.Count(line, "\n") != 1 {
		t.Fatalf("want one log line, got %q", line)
	}
	for _, want := range []string{`"client":"laptop"`, `"argv":["/opt/efk","ask","--file","-","--dir","/r/.factory"]`} {
		if !strings.Contains(line, want) {
			t.Errorf("log %s lacks %s", line, want)
		}
	}
	for _, bad := range []string{f.tok, "SECRET-STDIN"} {
		if strings.Contains(line, bad) {
			t.Errorf("log contains %q", bad)
		}
	}
}

func TestExecGetsBackgroundContext(t *testing.T) {
	f := newFixture(t)
	var sawErr error = context.Canceled
	f.cfg.Exec = func(ctx context.Context, client string, req RunRequest) (RunResponse, error) {
		sawErr = ctx.Err()
		if _, ok := ctx.Deadline(); !ok {
			t.Error("exec context has no deadline")
		}
		return RunResponse{}, nil
	}
	f.h = Handler(f.cfg)
	cctx, cancel := context.WithCancel(context.Background())
	r := httptest.NewRequest("POST", "/v1/run", strings.NewReader(`{"argv":["/opt/efk","overview"],"cwd":"/r"}`)).WithContext(cctx)
	r.RemoteAddr = "10.0.0.1:5000"
	r.Header.Set("Authorization", "Bearer "+f.tok)
	cancel()
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	expect(t, w, 200, "")
	if sawErr != nil {
		t.Fatalf("exec context was cancelled: %v", sawErr)
	}
}

func TestTLS(t *testing.T) {
	f := newFixture(t)
	certPEM, keyPEM, fp, err := EnsureCert(f.dir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{
		Handler:           f.h,
		ReadHeaderTimeout: 5 * time.Second,
		TLSConfig:         TLSConfig(pair), // the production config, so a downgrade there fails this test
	}
	done := make(chan struct{})
	go func() { _ = srv.ServeTLS(ln, "", ""); close(done) }()
	t.Cleanup(func() { _ = srv.Close(); <-done })
	addr := ln.Addr().String()

	if c, err := tls.Dial("tcp", addr, &tls.Config{MaxVersion: tls.VersionTLS12, InsecureSkipVerify: true}); err == nil {
		c.Close()
		t.Fatal("TLS 1.2 handshake succeeded")
	}
	c, err := tls.Dial("tcp", addr, &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	if got := Fingerprint(c.ConnectionState().PeerCertificates[0].Raw); got != fp {
		t.Fatalf("served fp %s, want %s", got, fp)
	}
	c.Close()
	resp, err := http.Get("http://" + addr + "/v1/identity")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Fatalf("plain http status %d", resp.StatusCode)
	}
}

func peerFixture(t *testing.T, allowPublic bool, own ...string) (*fixture, *bytes.Buffer) {
	t.Helper()
	f := newFixture(t)
	var ps []netip.Prefix
	for _, o := range own {
		ps = append(ps, netip.MustParsePrefix(o))
	}
	var log bytes.Buffer
	f.cfg.AllowPublic = allowPublic
	f.cfg.Interfaces = func() []netip.Prefix { return ps }
	f.cfg.Log = &log
	f.h = Handler(f.cfg)
	return f, &log
}

func TestPeerAllowlist(t *testing.T) {
	f, _ := peerFixture(t, false, "2001:db8:1::/64", "203.0.112.0/20")
	good := "Bearer " + f.tok
	for _, ip := range []string{"127.0.0.1", "[::1]", "10.0.0.5", "172.16.3.4", "192.168.1.9", "169.254.1.1", "[fe80::1]",
		"[fe80::1%en0]", "[fc00::1]", "[fd12::1]", "100.64.0.1", "100.127.255.254", "[fd7a:115c:a1e0::1]",
		"[::ffff:10.0.0.5]", "[2001:db8:1::77]"} {
		expect(t, f.do("GET", "/v1/identity", ip, good, ""), 200, "")
	}
	for _, ip := range []string{"8.8.8.8", "203.0.113.9", "203.0.112.7", "[2606:4700::1]", "[2001:db8:2::1]", "[::ffff:8.8.8.8]", "100.128.0.1", "172.32.0.1", "[fe00::1]"} {
		expect(t, f.do("GET", "/v1/identity", ip, good, ""), 403, "REMOTE_PEER_REFUSED")
	}
}

func TestPeerRefusedBeforeAuth(t *testing.T) {
	f, _ := peerFixture(t, false)
	run := `{"argv":["/opt/efk","overview"],"cwd":"/r"}`
	expect(t, f.do("POST", "/v1/run", "8.8.8.8", "", run), 403, "REMOTE_PEER_REFUSED")
	expect(t, f.do("POST", "/v1/run", "8.8.8.8", "Bearer "+f.tok, run), 403, "REMOTE_PEER_REFUSED")
	if n := f.calls.Load(); n != 0 {
		t.Fatalf("Exec calls %d", n)
	}
}

func TestPeerRefusedLogRateLimited(t *testing.T) {
	f, log := peerFixture(t, false)
	for i := 0; i < 50; i++ {
		expect(t, f.do("GET", "/v1/identity", "8.8.8.8", "", ""), 403, "REMOTE_PEER_REFUSED")
	}
	expect(t, f.do("GET", "/v1/identity", "8.8.4.4", "", ""), 403, "REMOTE_PEER_REFUSED")
	if n := strings.Count(log.String(), "REMOTE_PEER_REFUSED"); n != 2 {
		t.Fatalf("log lines %d, want 2 (one per IP):\n%s", n, log.String())
	}
	*f.now = f.now.Add(61 * time.Second)
	f.do("GET", "/v1/identity", "8.8.8.8", "", "")
	if n := strings.Count(log.String(), "REMOTE_PEER_REFUSED"); n != 3 {
		t.Fatalf("log lines %d after the window, want 3", n)
	}
}

func TestAllowPublicOverride(t *testing.T) {
	f, log := peerFixture(t, true)
	good := "Bearer " + f.tok
	expect(t, f.do("GET", "/v1/identity", "8.8.8.8", good, ""), 200, "")
	expect(t, f.do("GET", "/v1/identity", "[2606:4700::1]", good, ""), 200, "")
	expect(t, f.do("GET", "/v1/identity", "8.8.8.8", "", ""), 401, "REMOTE_UNAUTHORIZED")
	if strings.Contains(log.String(), "REMOTE_PEER_REFUSED") {
		t.Fatal("refusal logged with AllowPublic")
	}
}
