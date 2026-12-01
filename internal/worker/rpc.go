package worker

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// The worker-to-kernel RPC: `efk next` serves HTTP over a Unix domain socket so a worker whose
// .factory/ is read-only (credential masking) can still `efk submit` and, where the applied config
// allows it, self-approve with `efk approve --justify`. Exactly two endpoints, both POST, both
// authenticated by the run's worker token; the kernel (efk next, outside the mask) opens the board
// and writes the event log, never the worker. There is no TCP listener.

const (
	// RPCSubmitPath and RPCApprovePath are the only endpoints.
	RPCSubmitPath  = "/v1/submit"
	RPCApprovePath = "/v1/approve"

	// maxSockPath is the longest socket path accepted: sun_path holds 103 bytes on macOS (107 on
	// Linux), so a longer path would fail to bind, or bind somewhere else.
	maxSockPath = 100
	// rpcMaxBody bounds a request body; the largest is a --justify text.
	rpcMaxBody = 64 << 10
)

// rpcTempRoot is where the private socket directory is made; tests swap it. It is never under
// /run/user/<uid>, which the Linux mask replaces with an empty tmpfs.
var rpcTempRoot = "/tmp"

// RPCHandlers are the two verbs the kernel serves. Each returns the JSON the CLI prints, or an
// error (an *efkerr.Error keeps its code across the socket).
type RPCHandlers struct {
	Submit  func(ctx context.Context) (json.RawMessage, error)
	Approve func(ctx context.Context, effectID, justify string) (json.RawMessage, error)
}

// ApproveRequest is the body of POST /v1/approve. Effect is the `effect:<id>` argument.
type ApproveRequest struct {
	Effect  string `json:"effect"`
	Justify string `json:"justify"`
}

// RPCServer is a running worker RPC listener. Close stops it and removes its temp dir.
type RPCServer struct {
	Sock string // <tmpdir>/k.sock: what EFK_KERNEL_SOCK holds

	dir    string
	srv    *http.Server
	ln     net.Listener
	done   chan struct{}
	tokSHA string
	h      RPCHandlers
}

// StartRPC creates a private temp dir (mode 0700) under /tmp, listens on <dir>/k.sock (mode 0600)
// and serves h to callers that present the token whose sha256 is tokSHA. A socket path longer
// than 100 bytes fails closed with SOCK_PATH_TOO_LONG before anything is bound.
func StartRPC(tokSHA string, h RPCHandlers) (*RPCServer, error) {
	dir, err := os.MkdirTemp(rpcTempRoot, "efk-")
	if err != nil {
		return nil, fmt.Errorf("worker rpc: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("worker rpc: %w", err)
	}
	sock := filepath.Join(dir, "k.sock")
	if len(sock) > maxSockPath {
		_ = os.RemoveAll(dir)
		return nil, efkerr.New("SOCK_PATH_TOO_LONG", fmt.Sprintf("the worker RPC socket path %q is %d bytes; the limit is %d", sock, len(sock), maxSockPath))
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("worker rpc: listen %s: %w", sock, err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		_ = ln.Close()
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("worker rpc: %w", err)
	}
	s := &RPCServer{Sock: sock, dir: dir, ln: ln, done: make(chan struct{}), tokSHA: tokSHA, h: h}
	s.srv = &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second}
	go func() {
		defer close(s.done)
		_ = s.srv.Serve(ln)
	}()
	return s, nil
}

// Close stops serving and removes the temp dir (the socket with it). Safe to call twice.
func (s *RPCServer) Close() error {
	if s == nil {
		return nil
	}
	_ = s.srv.Close()
	<-s.done
	return os.RemoveAll(s.dir)
}

// Dir is the private temp dir that holds the socket.
func (s *RPCServer) Dir() string { return s.dir }

// ServeHTTP authenticates first (401 for a missing or wrong token on any path), then routes the
// two endpoints; anything else is 404 or 405.
func (s *RPCServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if r.URL.Path != RPCSubmitPath && r.URL.Path != RPCApprovePath {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, rpcMaxBody))
	if err != nil {
		http.Error(w, "request body too large or unreadable", http.StatusRequestEntityTooLarge)
		return
	}
	var res json.RawMessage
	switch r.URL.Path {
	case RPCSubmitPath:
		res, err = s.h.Submit(r.Context())
	case RPCApprovePath:
		var req ApproveRequest
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.DisallowUnknownFields()
		if derr := dec.Decode(&req); derr != nil {
			err = efkerr.New("USAGE", "approve request: "+derr.Error())
			break
		}
		res, err = s.h.Approve(r.Context(), req.Effect, req.Justify)
	}
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		var e *efkerr.Error
		if !errors.As(err, &e) {
			e = &efkerr.Error{Code: "INTERNAL", Message: err.Error(), Remediation: "Re-run with EFK_DEBUG=1 and file an issue."}
		}
		w.WriteHeader(http.StatusUnprocessableEntity)
		_ = json.NewEncoder(w).Encode(e)
		return
	}
	_, _ = w.Write(res)
}

// authorized compares the sha256 of the presented bearer token with the run's, in constant time.
func (s *RPCServer) authorized(r *http.Request) bool {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || tok == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(TokenSHA(tok)), []byte(s.tokSHA)) == 1
}

// RPCCall posts body (nil = empty object) to path on the kernel socket sock as the worker holding
// token, and returns the JSON the kernel answered. A kernel-side failure comes back as the same
// *efkerr.Error (code, message, remediation) the kernel produced.
func RPCCall(ctx context.Context, sock, token, path string, body any) ([]byte, error) {
	if body == nil {
		body = struct{}{}
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	client := &http.Client{
		Timeout: 5 * time.Minute,
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, "unix", sock)
		}, DisableKeepAlives: true},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://efk-kernel"+path, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("worker rpc: the kernel socket %s is not answering: %w", sock, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	switch {
	case resp.StatusCode == http.StatusOK:
		return raw, nil
	case resp.StatusCode == http.StatusUnprocessableEntity:
		var e efkerr.Error
		if json.Unmarshal(raw, &e) == nil && e.Code != "" {
			return nil, &e
		}
	}
	return nil, fmt.Errorf("worker rpc: %s %s: %s %s", http.MethodPost, path, resp.Status, strings.TrimSpace(string(raw)))
}
