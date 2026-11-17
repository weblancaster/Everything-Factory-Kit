// Package discover recommends skills and MCP servers for a factory from its intent, using only
// official sources (skills.sh official owners, mcpservers.org's official list) plus the embedded
// kit catalogue. Matching is deterministic keyword matching; no model is called, nothing is
// installed, and nothing is written outside the factory dir's cache.
package discover

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Source is the injected HTTP getter. It returns the status and body; a non-nil error means the
// request itself failed (timeout, DNS, ...).
type Source interface {
	Get(ctx context.Context, url string) (status int, body []byte, err error)
}

// HTTPSource is the real network Source (10 s per call, redirects followed).
type HTTPSource struct{}

const (
	callTimeout = 10 * time.Second
	maxBody     = 8 << 20
	cacheTTL    = 24 * time.Hour
)

// Get fetches url. It panics under `go test` so an unmocked network call fails the test.
func (HTTPSource) Get(ctx context.Context, url string) (int, []byte, error) {
	if testing.Testing() {
		panic("discover: network call in a test without an injected Source: " + url)
	}
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("User-Agent", "efk-discover")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	return resp.StatusCode, b, err
}

// Env carries the injected dependencies. CacheDir "" disables the cache.
type Env struct {
	Src      Source
	CacheDir string
	Now      func() time.Time
	// LsRemote returns the `git ls-remote <url> HEAD` output; nil = run git. Archive opens a
	// tar.gz archive body (non-200 is an error); nil = HTTP GET. Real implementations panic
	// under `go test`.
	LsRemote func(ctx context.Context, url string) (string, error)
	Archive  func(ctx context.Context, url string) (io.ReadCloser, error)
}

func (e Env) lsRemote(ctx context.Context, url string) (string, error) {
	if e.LsRemote != nil {
		return e.LsRemote(ctx, url)
	}
	if testing.Testing() {
		panic("discover: git ls-remote in a test without an injected Env.LsRemote: " + url)
	}
	cmd := exec.CommandContext(ctx, "git", "ls-remote", "--", url, "HEAD")
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=", "GCM_INTERACTIVE=never")
	b, err := cmd.Output()
	return string(b), err
}

func (e Env) archive(ctx context.Context, url string) (io.ReadCloser, error) {
	if e.Archive != nil {
		return e.Archive(ctx, url)
	}
	if testing.Testing() {
		panic("discover: archive download in a test without an injected Env.Archive: " + url)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "efk-discover")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return resp.Body, nil
}

func (e Env) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

// fetch returns the body of a 200 response, else an error naming the cause.
func (e Env) fetch(ctx context.Context, url string) ([]byte, error) {
	st, b, err := e.Src.Get(ctx, url)
	if err != nil {
		return nil, err
	}
	if st != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", st)
	}
	return b, nil
}

// cached returns the cache file's body when it is younger than 24 h.
func (e Env) cached(name string) ([]byte, bool) {
	if e.CacheDir == "" {
		return nil, false
	}
	p := filepath.Join(e.CacheDir, name)
	fi, err := os.Stat(p)
	if err != nil || e.now().Sub(fi.ModTime()) >= cacheTTL || e.now().Before(fi.ModTime()) {
		return nil, false
	}
	b, err := os.ReadFile(p)
	return b, err == nil
}

// store writes the cache file; a failure only loses the cache.
func (e Env) store(name string, b []byte) {
	if e.CacheDir == "" {
		return
	}
	if os.MkdirAll(e.CacheDir, 0o755) != nil {
		return
	}
	p := filepath.Join(e.CacheDir, name)
	if os.WriteFile(p+".tmp", b, 0o644) == nil {
		_ = os.Rename(p+".tmp", p)
	}
}

// Skip names a network source that was not used and why.
type Skip struct {
	Source string `json:"source"`
	Reason string `json:"reason"`
}
