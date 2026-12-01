package worker

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// startTestRPC serves handlers that count their calls; it returns the server, the token and the
// submit and approve call counters.
func startTestRPC(t *testing.T) (*RPCServer, string, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	tok, sha, err := MintToken()
	if err != nil {
		t.Fatal(err)
	}
	var submits, approves atomic.Int32
	s, err := StartRPC(sha, RPCHandlers{
		Submit: func(context.Context) (json.RawMessage, error) {
			submits.Add(1)
			return json.RawMessage(`{"status":"submitted"}`), nil
		},
		Approve: func(_ context.Context, effect, justify string) (json.RawMessage, error) {
			approves.Add(1)
			if justify == "refuse" {
				return nil, efkerr.New("SELF_APPROVE_DISABLED", "no")
			}
			b, _ := json.Marshal(map[string]string{"approved": effect, "justify": justify})
			return b, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s, tok, &submits, &approves
}

// rawPost sends a request to the socket with an arbitrary Authorization header.
func rawPost(t *testing.T, sock, method, path, auth string) int {
	t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	req, err := http.NewRequest(method, "http://efk-kernel"+path, strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}

func TestWorkerRPCRejectsBadOrMissingToken(t *testing.T) {
	s, tok, submits, approves := startTestRPC(t)
	for _, path := range []string{RPCSubmitPath, RPCApprovePath, "/v1/other"} {
		for name, auth := range map[string]string{"missing": "", "wrong": "Bearer " + strings.Repeat("0", 64), "empty": "Bearer ", "scheme": "Basic " + tok, "bare": tok} {
			if got := rawPost(t, s.Sock, http.MethodPost, path, auth); got != http.StatusUnauthorized {
				t.Errorf("%s token on %s: status %d, want 401", name, path, got)
			}
		}
	}
	if submits.Load() != 0 || approves.Load() != 0 {
		t.Fatalf("a handler ran without a valid token: submit=%d approve=%d", submits.Load(), approves.Load())
	}
	if _, err := RPCCall(context.Background(), s.Sock, strings.Repeat("0", 64), RPCSubmitPath, nil); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("RPCCall with a wrong token: %v", err)
	}
}

func TestWorkerRPCServesExactlyTwoEndpoints(t *testing.T) {
	s, tok, submits, approves := startTestRPC(t)
	auth := "Bearer " + tok
	for _, path := range []string{"/", "/v1", "/v1/submit/", "/v1/verify", "/v1/board", "/v1/approve/x"} {
		if got := rawPost(t, s.Sock, http.MethodPost, path, auth); got != http.StatusNotFound {
			t.Errorf("POST %s: %d, want 404", path, got)
		}
	}
	for _, m := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		for _, path := range []string{RPCSubmitPath, RPCApprovePath} {
			if got := rawPost(t, s.Sock, m, path, auth); got != http.StatusMethodNotAllowed {
				t.Errorf("%s %s: %d, want 405", m, path, got)
			}
		}
	}
	if submits.Load()+approves.Load() != 0 {
		t.Fatal("a refused request reached a handler")
	}
	if _, ok := any(s.ln).(*net.UnixListener); !ok {
		t.Fatalf("listener is %T, want a Unix listener only", s.ln)
	}
}

func TestWorkerRPCSubmitAndApprove(t *testing.T) {
	s, tok, submits, approves := startTestRPC(t)
	ctx := context.Background()
	raw, err := RPCCall(ctx, s.Sock, tok, RPCSubmitPath, nil)
	if err != nil || string(raw) != `{"status":"submitted"}` || submits.Load() != 1 {
		t.Fatalf("submit: %q %v (calls %d)", raw, err, submits.Load())
	}
	raw, err = RPCCall(ctx, s.Sock, tok, RPCApprovePath, ApproveRequest{Effect: "effect:e1", Justify: "needed and safe"})
	if err != nil || approves.Load() != 1 {
		t.Fatalf("approve: %q %v", raw, err)
	}
	var got map[string]string
	if err := json.Unmarshal(raw, &got); err != nil || got["approved"] != "effect:e1" || got["justify"] != "needed and safe" {
		t.Fatalf("approve answer %q (%v)", raw, err)
	}
	// A kernel-side efkerr keeps its code, message and remediation across the socket.
	_, err = RPCCall(ctx, s.Sock, tok, RPCApprovePath, ApproveRequest{Effect: "effect:e1", Justify: "refuse"})
	var ee *efkerr.Error
	if !errors.As(err, &ee) || ee.Code != "SELF_APPROVE_DISABLED" || ee.Message != "no" || ee.Remediation == "" {
		t.Fatalf("approve refusal: %#v", err)
	}
	// An unknown field is refused, not ignored.
	if _, err := RPCCall(ctx, s.Sock, tok, RPCApprovePath, map[string]string{"effect": "effect:e1", "justify": "x", "role": "root"}); err == nil {
		t.Fatal("an unknown request field was accepted")
	}
}

func TestWorkerRPCSocketAndDirModes(t *testing.T) {
	s, _, _, _ := startTestRPC(t)
	d, err := os.Stat(s.Dir())
	if err != nil || d.Mode().Perm() != 0o700 {
		t.Fatalf("dir: %v %v", d, err)
	}
	k, err := os.Stat(s.Sock)
	if err != nil || k.Mode().Perm() != 0o600 || k.Mode()&os.ModeSocket == 0 {
		t.Fatalf("sock: %v %v", k, err)
	}
	if filepath.Dir(s.Dir()) != "/tmp" || !strings.HasPrefix(filepath.Base(s.Dir()), "efk-") || filepath.Base(s.Sock) != "k.sock" {
		t.Fatalf("sock path %s", s.Sock)
	}
	if len(s.Sock) > maxSockPath {
		t.Fatalf("sock path is %d bytes", len(s.Sock))
	}
}

func TestWorkerRPCTempDirRemovedOnClose(t *testing.T) {
	s, tok, _, _ := startTestRPC(t)
	dir := s.Dir()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("temp dir %s still exists after Close: %v", dir, err)
	}
	if _, err := RPCCall(context.Background(), s.Sock, tok, RPCSubmitPath, nil); err == nil {
		t.Fatal("the socket still answers after Close")
	}
	if err := s.Close(); err != nil { // closing twice is harmless
		t.Fatal(err)
	}
}

func TestWorkerRPCSockPathTooLongFailsClosed(t *testing.T) {
	long := filepath.Join(t.TempDir(), strings.Repeat("d", 90))
	if err := os.MkdirAll(long, 0o700); err != nil {
		t.Fatal(err)
	}
	old := rpcTempRoot
	rpcTempRoot = long
	t.Cleanup(func() { rpcTempRoot = old })
	s, err := StartRPC("sha", RPCHandlers{})
	var ee *efkerr.Error
	if s != nil || !errors.As(err, &ee) || ee.Code != "SOCK_PATH_TOO_LONG" || ee.Remediation == "" {
		t.Fatalf("StartRPC: %v %v", s, err)
	}
	left, _ := filepath.Glob(filepath.Join(long, "efk-*"))
	if len(left) != 0 {
		t.Fatalf("a temp dir was left behind: %v", left)
	}
}

// The path /tmp/efk-<n>/k.sock does not depend on the run dir, so a run_dir over 120 bytes (a
// deep checkout) cannot lengthen it.
func TestWorkerRPCSockPathIndependentOfRunDir(t *testing.T) {
	runDir := filepath.Join(t.TempDir(), strings.Repeat("deep", 40), "runs", "r-20261201T053123-7329a379")
	if len(runDir) <= 120 {
		t.Fatalf("run dir is %d bytes", len(runDir))
	}
	s, tok, _, _ := startTestRPC(t)
	if strings.Contains(s.Sock, runDir) || len(s.Sock) > maxSockPath {
		t.Fatalf("sock %s", s.Sock)
	}
	if _, err := RPCCall(context.Background(), s.Sock, tok, RPCSubmitPath, nil); err != nil {
		t.Fatal(err)
	}
}

// Linux bwrap: .factory is bound read-only and the run's own dirs are bound read-write after it.
func TestWorkerRPCBwrapArgsOrder(t *testing.T) {
	all := func(string) (bool, bool) { return true, true }
	cp := ControlPaths{FactoryDir: "/r/.factory", RunDir: "/r/.factory/runs/x", ArtifactsDir: "/r/.factory/artifacts/x"}
	got := maskArgs("/h", 1000, envOf(nil), all, cp)
	i := slices.Index(got, "/r/.factory")
	if i < 1 || got[i-1] != "--ro-bind" || got[i+1] != "/r/.factory" {
		t.Fatalf("no --ro-bind of the factory dir in %v", got)
	}
	tail := got[i-1:]
	want := []string{"--ro-bind", "/r/.factory", "/r/.factory", "--bind", "/r/.factory/runs/x", "/r/.factory/runs/x", "--bind", "/r/.factory/artifacts/x", "/r/.factory/artifacts/x", "--unsetenv"}
	if len(tail) < len(want) || !slices.Equal(tail[:len(want)], want) {
		t.Fatalf("factory binds:\n%v\nwant prefix\n%v", tail, want)
	}
	if none := maskArgs("/h", 1000, envOf(nil), all, ControlPaths{}); slices.Contains(none, "/r/.factory") {
		t.Fatal("no FactoryDir must bind nothing")
	}
	// An absent factory dir is skipped, as every absent path is.
	gone := maskArgs("/h", 1000, envOf(nil), func(p string) (bool, bool) { return true, !strings.HasPrefix(p, "/r/") }, cp)
	if slices.Contains(gone, "/r/.factory") {
		t.Fatalf("absent factory dir bound: %v", gone)
	}
}

// Seatbelt: the .factory deny comes before the run-dir allows (the last matching rule wins).
func TestWorkerRPCSeatbeltProfileOrder(t *testing.T) {
	in := seatbeltInput{FactoryDir: "/r/.factory", WritableDirs: []string{"/r/.factory/runs/x", "/r/.factory/artifacts/x"}}
	got, err := seatbeltProfile(in, identity)
	if err != nil {
		t.Fatal(err)
	}
	want := "(version 1)\n(allow default)\n" +
		"(deny file-write* (subpath \"/r/.factory\"))\n" +
		"(allow file-write* (subpath \"/r/.factory/runs/x\"))\n" +
		"(allow file-write* (subpath \"/r/.factory/artifacts/x\"))\n"
	if got != want {
		t.Fatalf("profile:\n%s\nwant:\n%s", got, want)
	}
	none, _ := seatbeltProfile(seatbeltInput{WritableDirs: []string{"/x"}}, identity)
	if strings.Contains(none, "allow file-write*") {
		t.Fatalf("writable dirs without a factory dir must emit nothing:\n%s", none)
	}
}
