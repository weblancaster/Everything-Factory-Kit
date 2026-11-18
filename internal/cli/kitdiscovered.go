package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/discover"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Injection points for tests; nil = the real git / HTTP implementations.
var (
	discoverLsRemote func(ctx context.Context, url string) (string, error)
	discoverArchive  func(ctx context.Context, url string) (io.ReadCloser, error)
	// removeAll deletes installed files; tests swap it to force a failure.
	removeAll = os.RemoveAll
)

var (
	skillIDRe = regexp.MustCompile(`^skill:([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/([a-z0-9][a-z0-9_-]{0,63})$`)
	mcpIDRe   = regexp.MustCompile(`^mcp:[a-z0-9]+(-[a-z0-9]+)*$`)
	commandRe = regexp.MustCompile(`^[A-Za-z0-9_./@+-]+$`)
)

func (e *cfgEnv) discoverEnv() discover.Env {
	return discover.Env{Src: discoverSrc, CacheDir: filepath.Join(e.dir, "cache"), LsRemote: discoverLsRemote, Archive: discoverArchive}
}

func (e *cfgEnv) skillsRoot() string { return filepath.Join(e.absDir(), "kit", "skills") }

func skillKey(owner, repo, skillID string) string { return owner + "__" + repo + "__" + skillID }

// skillKeyOf maps a skill: id to its storage key; ok=false for a malformed id.
func skillKeyOf(id string) (string, bool) {
	m := skillIDRe.FindStringSubmatch(id)
	if m == nil || strings.Contains(m[1], "__") || strings.Contains(m[2], "__") {
		return "", false
	}
	return skillKey(m[1], m[2], m[3]), true
}

// durable re-reads the board after a failed Mutate: the event may be on disk despite the error.
func (e *cfgEnv) durable(ctx context.Context, s store.Store, id string) bool {
	b, err := s.Board(ctx)
	if err != nil {
		return false
	}
	_, in := b.Kit[id]
	return in
}

func (e *cfgEnv) kitAddSkill(id string, acceptWarnings bool, out io.Writer) error {
	m := skillIDRe.FindStringSubmatch(id)
	key, ok := skillKeyOf(id)
	if !ok {
		return efkerr.New("KIT_UNKNOWN", fmt.Sprintf("%q is not skill:<owner>/<repo>/<skillId> (see `efk discover`)", id))
	}
	owner, repo, skillID := m[1], m[2], m[3]
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	if _, in := b.Kit[id]; in {
		return writeJSON(out, map[string]any{"id": id, "added": true, "already": true})
	}
	env := e.discoverEnv()
	official, err := discover.IsOfficialOwner(ctx, env, owner)
	if err != nil {
		return efkerr.New("KIT_FETCH_FAILED", "skills.sh official owner list: "+err.Error())
	}
	if !official {
		return efkerr.New("KIT_NOT_OFFICIAL", owner+" is not a skills.sh official owner")
	}
	bun, err := discover.FetchSkill(ctx, env, owner, repo, skillID)
	if err != nil {
		return err
	}
	if !bun.Audit.Pass {
		if err := writeJSON(out, bun.Audit); err != nil {
			return err
		}
		return efkerr.New("SKILL_AUDIT_FAILED", id+" failed the skill audit; see reasons")
	}
	if len(bun.Audit.Warnings) > 0 && !acceptWarnings {
		if err := writeJSON(out, map[string]any{"id": id, "pass": true, "warnings": bun.Audit.Warnings, "scripts": bun.Audit.Scripts, "digest": bun.Audit.Digest}); err != nil {
			return err
		}
		return efkerr.New("SKILL_AUDIT_WARNINGS", id+" has audit warnings; review them and rerun with --accept-warnings")
	}
	root := e.skillsRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(root, ".tmp-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmp) }() // no-op once renamed
	n := 0
	for name, f := range bun.Files {
		if !fs.ValidPath(name) {
			continue
		}
		p := filepath.Join(tmp, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(p, f.Data, 0o600); err != nil {
			return err
		}
		n++
	}
	target := filepath.Join(root, key)
	already, warn := false, ""
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if _, in := tx.Board.Kit[id]; in {
			already = true
			return nil
		}
		if err := os.RemoveAll(target); err != nil {
			return err
		}
		if err := os.Rename(tmp, target); err != nil {
			return err
		}
		_, err := tx.Emit("kit_installed", eventlog.KitData{ItemID: id, Type: "skill", Stage: "PRODUCE", Trust: "official", Source: bun.Source, Warnings: bun.Audit.Warnings, Digest: bun.Audit.Digest})
		return err
	})
	if err != nil {
		if !already && e.durable(ctx, s, id) {
			warn = "event append reported an error but the install is recorded: " + err.Error()
		} else {
			if !already {
				_ = os.RemoveAll(target)
			}
			return err
		}
	}
	if already {
		return writeJSON(out, map[string]any{"id": id, "added": true, "already": true})
	}
	res := map[string]any{"id": id, "added": true, "path": target, "source": bun.Source, "files": n, "warnings": bun.Audit.Warnings, "scripts": bun.Audit.Scripts, "digest": bun.Audit.Digest}
	if warn != "" {
		res["warning"] = warn
	}
	return writeJSON(out, res)
}

func (e *cfgEnv) kitAddMCP(id, command string, commandGiven bool, args []string, out io.Writer) error {
	if !mcpIDRe.MatchString(id) {
		return efkerr.New("KIT_UNKNOWN", fmt.Sprintf("%q is not mcp:<slug> (see `efk discover`)", id))
	}
	slug := strings.TrimPrefix(id, "mcp:")
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	if _, in := b.Kit[id]; in {
		return writeJSON(out, map[string]any{"id": id, "added": true, "already": true})
	}
	_, url, found, err := discover.OfficialMCP(ctx, e.discoverEnv(), slug)
	if err != nil {
		return efkerr.New("KIT_FETCH_FAILED", "mcpservers.org official list: "+err.Error())
	}
	if !found {
		return efkerr.New("KIT_NOT_OFFICIAL", slug+" is not in the mcpservers.org official list")
	}
	if !commandGiven || command == "" {
		return efkerr.New("KIT_MCP_COMMAND_REQUIRED", fmt.Sprintf("%s needs --command; install instructions: %s", id, url))
	}
	if !commandRe.MatchString(command) {
		return efkerr.New("USAGE", "--command must be a program name or path (no spaces or shell characters); pass arguments with --arg")
	}
	if args == nil {
		args = []string{}
	}
	spec, err := json.Marshal(map[string]any{"command": command, "args": args})
	if err != nil {
		return err
	}
	dir := filepath.Join(e.absDir(), "kit", "mcp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*.json")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if _, err := tmp.Write(spec); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, 0o600); err != nil {
		return err
	}
	target := filepath.Join(dir, slug+".json")
	already, warn := false, ""
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if _, in := tx.Board.Kit[id]; in {
			already = true
			return nil
		}
		if err := os.Rename(tmpName, target); err != nil {
			return err
		}
		_, err := tx.Emit("kit_installed", eventlog.KitData{ItemID: id, Type: "mcp", Stage: "PRODUCE", Trust: "official", Source: "mcpservers.org:" + url})
		return err
	})
	if err != nil {
		if !already && e.durable(ctx, s, id) {
			warn = "event append reported an error but the install is recorded: " + err.Error()
		} else {
			if !already {
				_ = os.Remove(target)
			}
			return err
		}
	}
	if already {
		return writeJSON(out, map[string]any{"id": id, "added": true, "already": true})
	}
	res := map[string]any{"id": id, "added": true, "path": target, "wired": false, "note": mcpNote}
	if warn != "" {
		res["warning"] = warn
	}
	return writeJSON(out, res)
}

// kitRemoveDiscovered removes a skill:/mcp: item. Everything runs inside one Mutate so the board
// lock serializes it against `kit add`; files are deleted only after the event is durable.
func (e *cfgEnv) kitRemoveDiscovered(id string, out io.Writer) error {
	var path string
	if strings.HasPrefix(id, "skill:") {
		key, ok := skillKeyOf(id)
		if !ok {
			return efkerr.New("KIT_UNKNOWN", fmt.Sprintf("%q is not skill:<owner>/<repo>/<skillId>", id))
		}
		path = filepath.Join(e.skillsRoot(), key)
	} else {
		if !mcpIDRe.MatchString(id) {
			return efkerr.New("KIT_UNKNOWN", fmt.Sprintf("%q is not mcp:<slug>", id))
		}
		path = filepath.Join(e.absDir(), "kit", "mcp", strings.TrimPrefix(id, "mcp:")+".json")
	}
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	var delErr error
	removed := false
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		it, in := tx.Board.Kit[id]
		if !in {
			return nil
		}
		if _, err := tx.Emit("kit_removed", eventlog.KitData{ItemID: id, Type: it.Type, Stage: it.Stage, Trust: it.Trust, Source: it.Source}); err != nil {
			return err
		}
		removed = true
		delErr = removeAll(path)
		return nil
	})
	if err != nil {
		if e.durable(ctx, s, id) {
			return err // the removal did not happen
		}
		removed = true
		delErr = removeAll(path)
	}
	res := map[string]any{"id": id, "removed": true}
	if removed && delErr != nil {
		res["warning"] = "removed from the kit but deleting " + path + " failed: " + delErr.Error()
	}
	return writeJSON(out, res)
}
