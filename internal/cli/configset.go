package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
)

// configStdin feeds `config set --yaml -`. Tests swap it.
var configStdin io.Reader = os.Stdin

// beforeConfigRename runs between the under-lock sha re-check and the rename. Tests use it to
// inject a concurrent edit.
var beforeConfigRename = func() {}

// maxConfigBytes bounds `config set --yaml -`.
const maxConfigBytes = 1 << 20

func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// looseConfig decodes config bytes without validation (for listing concrete roles/values of a
// file that does not validate yet). Never fails: garbage yields an empty config.
func looseConfig(b []byte) *config.Config {
	var c config.Config
	_ = yaml.Unmarshal(b, &c)
	return &c
}

// schemaKeyOut is a schema key plus the file's current value (absent when unset in the file).
type schemaKeyOut struct {
	config.SchemaKey
	Value any `json:"value,omitempty"`
}

// configSchema implements `efk config schema --json`: every key the form can show, with its
// class resolved for this file's roles, plus file_sha256 (the load-time sha `set --expect-sha` wants).
func configSchema(e *cfgEnv, args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("config schema", flag.ContinueOnError)
	fs.SetOutput(errw)
	fs.StringVar(&e.dir, "dir", e.dir, "factory state dir")
	_ = fs.Bool("json", true, "print JSON (the only format)")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk config schema --json [--dir D]")
	}
	b, err := os.ReadFile(e.file())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return efkerr.New("CONFIG_NOT_FOUND", e.file()+" does not exist")
		}
		return err
	}
	c, perr := config.Parse("efk.yaml", b, e.opts())
	valid := perr == nil
	if !valid {
		c = looseConfig(b)
	}
	flat := config.Flatten(c)
	keys := []schemaKeyOut{}
	for _, k := range config.SchemaKeys(c) {
		keys = append(keys, schemaKeyOut{SchemaKey: k, Value: flat[k.Key]})
	}
	res := map[string]any{"file": e.file(), "file_sha256": sha256Hex(b), "yaml": string(b), "valid": valid, "keys": keys}
	if perr != nil {
		res["error"] = perr.Error()
	}
	return writeJSON(out, res)
}

// setChange is one key the save changes, classed on the new config.
type setChange struct {
	Key   string `json:"key"`
	From  any    `json:"from"`
	To    any    `json:"to"`
	Class string `json:"class"`
}

// fileChanges diffs two file configs leaf by leaf. Classes use the checkers of old, new and the
// applied baseline, so dropping `checks:` cannot downgrade a checker's model.
func fileChanges(old, nw, applied *config.Config) []setChange {
	a, b := config.Flatten(old), config.Flatten(nw)
	cls := &config.Config{Roles: map[string]config.Role{}}
	for _, c := range []*config.Config{old, nw, applied} {
		if c == nil {
			continue
		}
		for id, r := range c.Roles {
			if r.Checks != "" {
				cls.Roles[id] = config.Role{Checks: r.Checks}
			}
		}
	}
	seen := map[string]bool{}
	var out []setChange
	for _, m := range []map[string]any{a, b} {
		for k := range m {
			if seen[k] {
				continue
			}
			seen[k] = true
			if !reflect.DeepEqual(a[k], b[k]) {
				out = append(out, setChange{Key: k, From: a[k], To: b[k], Class: config.Class(k, cls)})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

// configSet implements `efk config set [--expect-sha S] [--dry-run] (<key> <value>… | --yaml -)`.
// It writes only <dir>/efk.yaml, never the applied baseline or any user config.
func configSet(e *cfgEnv, args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk config set [--dir D] [--expect-sha <sha256>] [--dry-run] (<key> <value> ... | --yaml -)")
	fs := flag.NewFlagSet("config set", flag.ContinueOnError)
	fs.SetOutput(errw)
	fs.StringVar(&e.dir, "dir", e.dir, "factory state dir")
	expect := fs.String("expect-sha", "", "sha256 of efk.yaml when it was loaded (CONFIG_CONFLICT if it changed)")
	dry := fs.Bool("dry-run", false, "validate and print the diff; write nothing")
	raw := fs.String("yaml", "", "replace the whole file with YAML from stdin (-)")
	if err := fs.Parse(args); err != nil {
		return usage // includes --config and --set: never accepted here
	}
	pos := fs.Args()
	if *raw != "" && (*raw != "-" || len(pos) > 0) || *raw == "" && (len(pos) == 0 || len(pos)%2 != 0) {
		return usage
	}
	var edits []config.Edit
	for i := 0; i < len(pos); i += 2 {
		ed, err := config.Coerce(pos[i], pos[i+1])
		if err != nil {
			return err
		}
		edits = append(edits, ed)
	}
	var stdin []byte
	if *raw == "-" {
		b, err := io.ReadAll(io.LimitReader(configStdin, maxConfigBytes+1))
		if err != nil {
			return err
		}
		if len(b) > maxConfigBytes {
			return efkerr.New("CONFIG_INVALID", "--yaml input is larger than 1 MB")
		}
		stdin = b
	}
	path := e.file()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	l, err := lock.Acquire(ctx, path+".lock")
	if err != nil {
		return efkerr.New("BOARD_LOCKED", "another `efk config set` holds "+path+".lock")
	}
	defer func() { _ = l.Release() }()
	src, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return efkerr.New("CONFIG_NOT_FOUND", path+" does not exist")
		}
		return err
	}
	sha := sha256Hex(src)
	if *expect != "" && *expect != sha {
		return efkerr.New("CONFIG_CONFLICT", fmt.Sprintf("%s changed since it was loaded (sha256 %s, expected %s)", path, sha, *expect))
	}
	next := stdin
	if *raw == "" {
		if next, err = config.Patch(src, edits); err != nil {
			return err
		}
	}
	old, oerr := config.Parse("efk.yaml", src, e.opts())
	if oerr != nil {
		old = looseConfig(src)
	}
	nw, verr := config.Parse("efk.yaml", next, e.opts())
	var changes []setChange
	if verr == nil {
		s := e.store()
		applied, _, aerr := config.Applied(ctx, s, e.blobs())
		_ = s.Close(ctx)
		if aerr != nil {
			return aerr
		}
		changes = fileChanges(old, nw, applied)
		nOp, nSafe := 0, 0
		for _, c := range changes {
			if c.Class == config.Operational {
				nOp++
			} else {
				nSafe++
			}
		}
		res := map[string]any{"written": false, "dry_run": *dry, "file": path, "file_sha256": sha256Hex(next),
			"from_sha256": sha, "diff": changes, "operational": nOp, "safety": nSafe}
		// Refuse new safety edits while an apply is already pending (owner decision).
		if nSafe > 0 && oerr == nil && len(config.Diff(old, applied)) > 0 {
			perr := efkerr.New("CONFIG_APPLY_PENDING", "safety changes are already waiting for `efk apply`; approve or revert them before changing more safety keys")
			if *dry {
				res["error"] = perr
				return writeJSON(out, res)
			}
			return perr
		}
		if n := len(config.Diff(nw, applied)); n > 0 {
			res["pending"] = n
			res["apply_token"] = configItem(nw, n).Token
		}
		if *dry {
			return writeJSON(out, res)
		}
		if bytes.Equal(next, src) {
			res["file_sha256"] = sha
			return writeJSON(out, res)
		}
		if err := atomicReplace(path, sha, next); err != nil {
			return err
		}
		res["written"] = true
		return writeJSON(out, res)
	}
	if *dry {
		var ee *efkerr.Error
		if !errors.As(verr, &ee) {
			ee = efkerr.New("CONFIG_INVALID", verr.Error())
		}
		return writeJSON(out, map[string]any{"written": false, "dry_run": true, "file": path, "from_sha256": sha, "error": ee})
	}
	return verr
}

// atomicReplace writes b to path via a same-dir temp file, fsync and rename, after re-checking
// under the caller's lock that path still has sha (a hand-edit since the read → CONFIG_CONFLICT).
func atomicReplace(path, sha string, b []byte) error {
	mode := os.FileMode(0o644)
	if st, err := os.Stat(path); err == nil {
		mode = st.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".efk.yaml.*.tmp")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp.Name(), mode); err != nil {
		return err
	}
	beforeConfigRename()
	cur, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if sha256Hex(cur) != sha {
		return efkerr.New("CONFIG_CONFLICT", path+" changed while saving; nothing was written")
	}
	return os.Rename(tmp.Name(), path)
}

// isSetOrSchema reports subcommands with their own flag sets (no --config/--set).
func isSetOrSchema(sub string) bool { return sub == "set" || sub == "schema" }
