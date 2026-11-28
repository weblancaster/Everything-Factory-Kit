//go:build !windows

package serve

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Identity is GET /v1/identity.
type Identity struct {
	V        int    `json:"v"`
	EfkBin   string `json:"efk_bin"`
	Version  string `json:"version"`
	Build    string `json:"build"`
	Hostname string `json:"hostname"`
}

// Config wires the handler; tests swap Roots, Exec and Now.
type Config struct {
	Dir      string
	Identity Identity
	Roots    func() ([]string, error)
	Exec     func(ctx context.Context, client string, req RunRequest) (RunResponse, error)
	Now      func() time.Time
	Log      io.Writer
}

const (
	maxBody    = 256 << 10
	runTimeout = 10 * time.Minute
	failLimit  = 10
	failWindow = time.Minute
)

type window struct {
	start time.Time
	fails int
}

type server struct {
	c     Config
	mu    sync.Mutex // guards fails
	logMu sync.Mutex // serialises Log writes (handlers run concurrently)
	fails map[string]*window
}

type clientKey struct{}

func newServer(c Config) *server { return &server{c: c, fails: map[string]*window{}} }

// Handler serves /v1/identity and /v1/run behind bearer-token auth.
func Handler(c Config) http.Handler {
	s := newServer(c)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/identity", s.identity)
	mux.HandleFunc("POST /v1/run", s.run)
	return s.auth(mux)
}

func remoteIP(addr string) string {
	if h, _, err := net.SplitHostPort(addr); err == nil {
		return h
	}
	return addr
}

func (s *server) limited(ip string, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.fails[ip]
	if w == nil || now.Sub(w.start) >= failWindow {
		return false
	}
	return w.fails >= failLimit
}

func (s *server) recordFail(ip string, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, old := range s.fails { // prune: the map never outgrows one window of failing IPs
		if now.Sub(old.start) >= failWindow {
			delete(s.fails, k)
		}
	}
	w := s.fails[ip]
	if w == nil || now.Sub(w.start) >= failWindow {
		s.fails[ip] = &window{start: now, fails: 1}
		return
	}
	w.fails++
}

func (s *server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		now := s.c.Now()
		ip := remoteIP(r.RemoteAddr)
		if s.limited(ip, now) {
			s.reply(w, r, now, "", "", http.StatusTooManyRequests, efkerr.New("REMOTE_RATE_LIMITED", "too many failed sign-ins from "+ip))
			return
		}
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		name, authed := "", false
		if ok {
			var err error
			if name, authed, err = Authorized(s.c.Dir, tok); err != nil {
				s.reply(w, r, now, "", "", http.StatusInternalServerError, err)
				return
			}
		}
		if !authed {
			s.recordFail(ip, now)
			s.reply(w, r, now, "", "", http.StatusUnauthorized, efkerr.New("REMOTE_UNAUTHORIZED", "missing or unknown token"))
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), clientKey{}, name)))
	})
}

func clientOf(r *http.Request) string {
	n, _ := r.Context().Value(clientKey{}).(string)
	return n
}

func (s *server) identity(w http.ResponseWriter, r *http.Request) {
	s.reply(w, r, s.c.Now(), clientOf(r), "", http.StatusOK, s.c.Identity)
}

func (s *server) run(w http.ResponseWriter, r *http.Request) {
	start, client := s.c.Now(), clientOf(r)
	var req RunRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		s.reply(w, r, start, client, "", http.StatusBadRequest, efkerr.New("REMOTE_ARGV_REJECTED", "request body is not a run request"))
		return
	}
	verb := ""
	if len(req.Argv) > 1 {
		verb = req.Argv[1]
	}
	roots, err := s.c.Roots()
	if err != nil {
		s.reply(w, r, start, client, verb, http.StatusInternalServerError, err)
		return
	}
	clean, err := Validate(req, s.c.Identity.EfkBin, roots)
	if err != nil {
		s.reply(w, r, start, client, verb, http.StatusBadRequest, err)
		return
	}
	// Background, not r.Context(): the command finishes even if the client disconnects.
	ctx, cancel := context.WithTimeout(context.Background(), runTimeout)
	defer cancel()
	out, err := s.c.Exec(ctx, client, clean)
	if err != nil {
		s.reply(w, r, start, client, verb, http.StatusInternalServerError, efkerr.New("REMOTE_EXEC_FAILED", err.Error()))
		return
	}
	s.replyArgv(w, r, start, client, verb, clean.Argv, http.StatusOK, out)
}

// reply writes body as JSON (an error as the efkerr object) and one log line: device, argv (an
// audit trail of who approved what; argv carries no secrets: --confirm tokens are content hashes),
// never the bearer token or stdin.
func (s *server) reply(w http.ResponseWriter, r *http.Request, start time.Time, client, verb string, status int, body any) {
	s.replyArgv(w, r, start, client, verb, nil, status, body)
}

func (s *server) replyArgv(w http.ResponseWriter, r *http.Request, start time.Time, client, verb string, argv []string, status int, body any) {
	if err, ok := body.(error); ok {
		var ee *efkerr.Error
		if !errors.As(err, &ee) {
			ee = efkerr.New("REMOTE_EXEC_FAILED", err.Error())
		}
		body = ee
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
	if s.c.Log != nil {
		line, _ := json.Marshal(map[string]any{"ts": start.UTC().Format(time.RFC3339), "client": client, "ip": remoteIP(r.RemoteAddr), "method": r.Method, "path": r.URL.Path, "verb": verb, "argv": argv, "status": status, "ms": s.c.Now().Sub(start).Milliseconds()})
		s.logMu.Lock()
		_, _ = s.c.Log.Write(append(line, '\n'))
		s.logMu.Unlock()
	}
}
