// Package registry is the per-user list of factories the desktop app shows
// (~/.config/efk/factories.json). The file format, ids, path rules and lock protocol match the
// TypeScript efk byte for byte, so an old and a new binary can share one registry.
package registry

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// DefaultPort is the first watch port handed out.
const DefaultPort = 4747

// tsLayout is JavaScript's Date.toISOString(): UTC with milliseconds.
const tsLayout = "2006-01-02T15:04:05.000Z"

// Entry is one registered factory. Timestamps stay strings so existing values round-trip verbatim.
type Entry struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Root      string `json:"root"`
	WatchPort int    `json:"watch_port"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// File is the registry document.
type File struct {
	Version   int     `json:"version"`
	Factories []Entry `json:"factories"`
}

// Path resolves the registry: $EFK_FACTORIES, else next to $EFK_USER_CONFIG, else
// $XDG_CONFIG_HOME/efk, else $HOME/.config/efk.
func Path() string {
	if v := strings.TrimSpace(os.Getenv("EFK_FACTORIES")); v != "" {
		return abs(v)
	}
	if v := strings.TrimSpace(os.Getenv("EFK_USER_CONFIG")); v != "" {
		return filepath.Join(filepath.Dir(abs(v)), "factories.json")
	}
	if v := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); v != "" {
		return filepath.Join(abs(v), "efk", "factories.json")
	}
	home := strings.TrimSpace(os.Getenv("HOME"))
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	return filepath.Join(home, ".config", "efk", "factories.json")
}

func abs(p string) string {
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}

// IDFor is "efk-" + the first 8 hex chars of sha256(root).
func IDFor(root string) string {
	s := sha256.Sum256([]byte(root))
	return "efk-" + hex.EncodeToString(s[:])[:8]
}

func corrupt(path, what string) error {
	return efkerr.New("REGISTRY_CORRUPT", "factory registry "+path+" "+what)
}

// Read returns the registry, or an empty one when the file does not exist. It never writes.
func Read() (File, error) { return readPath(Path()) }

func readPath(path string) (File, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return File{Version: 1, Factories: []Entry{}}, nil
	}
	if err != nil {
		return File{}, err
	}
	var raw map[string]json.RawMessage
	if json.Unmarshal(b, &raw) != nil || raw == nil {
		return File{}, corrupt(path, "is not a JSON object")
	}
	if v, ok := raw["version"]; !ok || string(v) != "1" {
		return File{}, corrupt(path, "has unsupported version")
	}
	var rows []map[string]any
	if f, ok := raw["factories"]; !ok || json.Unmarshal(f, &rows) != nil || rows == nil {
		return File{}, corrupt(path, "has invalid factories list")
	}
	out := File{Version: 1, Factories: []Entry{}}
	seen := map[string]bool{}
	for _, r := range rows {
		str := func(k string) string { s, _ := r[k].(string); return s }
		e := Entry{ID: str("id"), Name: str("name"), Root: str("root"), CreatedAt: str("created_at"), UpdatedAt: str("updated_at")}
		port, ok := r["watch_port"].(float64)
		switch {
		case r == nil:
			return File{}, corrupt(path, "has an invalid entry")
		case strings.TrimSpace(e.ID) == "":
			return File{}, corrupt(path, "has an invalid id")
		case strings.TrimSpace(e.Name) == "":
			return File{}, corrupt(path, "has an invalid name")
		case strings.TrimSpace(e.Root) == "" || !filepath.IsAbs(e.Root):
			return File{}, corrupt(path, "has an invalid root")
		case !ok || port <= 0 || port != float64(int(port)):
			return File{}, corrupt(path, "has an invalid watch_port")
		case !validTime(e.CreatedAt):
			return File{}, corrupt(path, "has an invalid created_at")
		case !validTime(e.UpdatedAt):
			return File{}, corrupt(path, "has an invalid updated_at")
		case seen[e.Root]:
			return File{}, corrupt(path, "has duplicate roots")
		}
		seen[e.Root] = true
		e.WatchPort = int(port)
		out.Factories = append(out.Factories, e)
	}
	return out, nil
}

func validTime(s string) bool {
	if _, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return true
	}
	_, err := time.Parse(tsLayout, s)
	return err == nil
}

// Encode renders the file exactly as JSON.stringify(doc, null, 2) + "\n".
func Encode(f File) ([]byte, error) {
	if f.Factories == nil {
		f.Factories = []Entry{}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(f); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func now() string { return time.Now().UTC().Format(tsLayout) }

func canonical(root string) string {
	if r, err := filepath.EvalSymlinks(root); err == nil {
		return r
	}
	return abs(root)
}

// Upsert registers root (resolved to its real path), keeping created_at and watch_port.
func Upsert(root string) (Entry, error) {
	real, err := filepath.EvalSymlinks(abs(root))
	if err != nil {
		return Entry{}, err
	}
	var res Entry
	err = update(func(f *File) error {
		t := now()
		for i, e := range f.Factories {
			if canonical(e.Root) == real {
				e.ID, e.Name, e.Root, e.UpdatedAt = IDFor(real), filepath.Base(real), real, t
				f.Factories[i], res = e, e
				return nil
			}
		}
		port, err := pickPort(held(f, -1), 0)
		if err != nil {
			return err
		}
		res = Entry{ID: IDFor(real), Name: filepath.Base(real), Root: real, WatchPort: port, CreatedAt: t, UpdatedAt: t}
		f.Factories = append(f.Factories, res)
		return nil
	})
	return res, err
}

func unknown(id string) error {
	return efkerr.New("FACTORY_UNKNOWN", "factory "+id+" is not registered")
}

// Find returns the entry with id.
func Find(id string) (Entry, error) {
	f, err := Read()
	if err != nil {
		return Entry{}, err
	}
	for _, e := range f.Factories {
		if e.ID == id {
			return e, nil
		}
	}
	return Entry{}, unknown(id)
}

// Forget removes the entry with id.
func Forget(id string) (Entry, error) {
	var res Entry
	err := update(func(f *File) error {
		for i, e := range f.Factories {
			if e.ID == id {
				res = e
				f.Factories = append(f.Factories[:i], f.Factories[i+1:]...)
				return nil
			}
		}
		return unknown(id)
	})
	return res, err
}

// ReassignPort gives id a new free watch port, never its current one.
func ReassignPort(id string) (Entry, error) {
	var res Entry
	err := update(func(f *File) error {
		for i, e := range f.Factories {
			if e.ID == id {
				port, err := pickPort(held(f, i), e.WatchPort)
				if err != nil {
					return err
				}
				e.WatchPort, e.UpdatedAt = port, now()
				f.Factories[i], res = e, e
				return nil
			}
		}
		return unknown(id)
	})
	return res, err
}

func held(f *File, skip int) map[int]bool {
	h := map[int]bool{}
	for i, e := range f.Factories {
		if i != skip {
			h[e.WatchPort] = true
		}
	}
	return h
}

func pickPort(held map[int]bool, exclude int) (int, error) {
	for p := DefaultPort; p < 65535; p++ {
		if p == exclude || held[p] {
			continue
		}
		if l, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p)); err == nil {
			_ = l.Close()
			return p, nil
		}
	}
	return 0, efkerr.New("PORT_IN_USE", "no free watch port is available")
}

var lockWait = 30 * time.Second

// update runs fn on the registry under the TypeScript-compatible <path>.lock and writes it back
// atomically (0600, fsync, rename). fn errors abort without writing.
func update(fn func(*File) error) error {
	path := Path()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	release, err := acquire(path + ".lock")
	if err != nil {
		return err
	}
	defer release()
	f, err := readPath(path)
	if err != nil {
		return err
	}
	if err := fn(&f); err != nil {
		return err
	}
	b, err := Encode(f)
	if err != nil {
		return err
	}
	return writeAtomic(path, b)
}

func writeAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".factories.tmp.")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(b); err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Chmod(tmp.Name(), 0o600)
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

type lockMeta struct {
	PID       int     `json:"pid"`
	Host      *string `json:"host"`
	StartedAt string  `json:"started_at"`
}

// acquire takes the hard-link lock the TypeScript efk used: link a temp file holding
// {pid,host,started_at} to lockPath; a lock whose local pid is dead is broken.
func acquire(lockPath string) (func(), error) {
	host, _ := os.Hostname()
	deadline := time.Now().Add(lockWait)
	for {
		tmp := fmt.Sprintf("%s.tmp.%d.%d", lockPath, os.Getpid(), time.Now().UnixNano())
		meta, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "host": host, "started_at": now()})
		if err := os.WriteFile(tmp, meta, 0o600); err != nil {
			return nil, err
		}
		err := os.Link(tmp, lockPath)
		_ = os.Remove(tmp)
		if err == nil {
			return func() { _ = os.Remove(lockPath) }, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		var m lockMeta
		if b, rerr := os.ReadFile(lockPath); rerr == nil && json.Unmarshal(b, &m) == nil && m.PID > 0 &&
			(m.Host == nil || *m.Host == host) && !pidAlive(m.PID) {
			_ = os.Remove(lockPath)
			continue
		}
		if time.Now().After(deadline) {
			return nil, efkerr.New("BOARD_LOCKED", "factory registry lock "+lockPath+" is held by another process")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func pidAlive(pid int) bool {
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	err = p.Signal(syscall.Signal(0))
	return err == nil || errors.Is(err, syscall.EPERM)
}
