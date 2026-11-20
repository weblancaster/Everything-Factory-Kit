package cli

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const cfgSet = `# demo factory
name: demo   # the name
roles:
  engineer:
    model: openai/gpt-5.3-codex
  reviewer:
    checks: engineer
    model: claude-sonnet-5.5
limits:
  max_workers: 1  # one at a time
gates:
  commands:
    test: go test ./...
`

// setupApplied is setup plus an approved apply, so the file starts with no pending changes.
func setupApplied(t *testing.T, cfg string) {
	t.Helper()
	setup(t, cfg)
	_, out, _ := run(t, nil, "apply")
	var r struct{ Token string }
	_ = json.Unmarshal([]byte(out), &r)
	if c, _, e := run(t, nil, "apply", "--confirm", r.Token, "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
}

func readCfg(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(".factory", "efk.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func shaOf(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func errCode(s string) string {
	var e struct {
		Code string `json:"error_code"`
	}
	_ = json.Unmarshal([]byte(strings.TrimSpace(s[strings.LastIndex(s, "{"):])), &e)
	return e.Code
}

type setOut struct {
	Written    bool   `json:"written"`
	FileSHA    string `json:"file_sha256"`
	Pending    int    `json:"pending"`
	Safety     int    `json:"safety"`
	Operat     int    `json:"operational"`
	ApplyToken string `json:"apply_token"`
	Diff       []struct {
		Key   string `json:"key"`
		Class string `json:"class"`
	} `json:"diff"`
	Error *struct {
		Code string `json:"error_code"`
	} `json:"error"`
}

func parseSet(t *testing.T, s string) setOut {
	t.Helper()
	var o setOut
	if err := json.Unmarshal([]byte(s), &o); err != nil {
		t.Fatalf("%v: %q", err, s)
	}
	return o
}

func TestConfigSchemaJSON(t *testing.T) {
	setup(t, cfgSet)
	c, out, e := run(t, nil, "config", "schema", "--json")
	if c != 0 {
		t.Fatal(e)
	}
	var s struct {
		SHA   string `json:"file_sha256"`
		YAML  string `json:"yaml"`
		Valid bool   `json:"valid"`
		Keys  []struct {
			Key, Class string
			Editable   bool
			Value      any
		} `json:"keys"`
	}
	if err := json.Unmarshal([]byte(out), &s); err != nil {
		t.Fatal(err)
	}
	if s.SHA != shaOf(readCfg(t)) || s.YAML != string(readCfg(t)) || !s.Valid {
		t.Fatalf("sha %s valid %v", s.SHA, s.Valid)
	}
	got := map[string]string{}
	for _, k := range s.Keys {
		got[k.Key] = k.Class
		if k.Key == "limits.max_workers" && (!k.Editable || k.Value != float64(1)) {
			t.Fatalf("max_workers %+v", k)
		}
	}
	if got["roles.engineer.model"] != "operational" || got["roles.reviewer.model"] != "safety" || got["roles.*.model"] != "role-model" {
		t.Fatalf("classes %v", got)
	}
}

func TestConfigSetOperationalByteExact(t *testing.T) {
	setupApplied(t, cfgSet)
	before := readCfg(t)
	c, out, e := run(t, nil, "config", "set", "--expect-sha", shaOf(before), "limits.max_workers", "8")
	if c != 0 {
		t.Fatal(e)
	}
	o := parseSet(t, out)
	after := readCfg(t)
	if !o.Written || o.FileSHA != shaOf(after) || o.Operat != 1 || o.Safety != 0 || o.Pending != 0 {
		t.Fatalf("%+v", o)
	}
	if want := strings.Replace(cfgSet, "max_workers: 1  #", "max_workers: 8  #", 1); string(after) != want {
		t.Fatalf("file:\n%s", after)
	}
	_, show, _ := run(t, nil, "config", "show", "--effective")
	if !strings.Contains(show, "max_workers: 8") {
		t.Fatalf("effective: %s", show)
	}
}

func TestConfigSetConflict(t *testing.T) {
	setup(t, cfgSet)
	stale := shaOf(readCfg(t))
	writeCfg(t, cfgSet+"# hand edit\n")
	c, _, e := run(t, nil, "config", "set", "--expect-sha", stale, "limits.max_workers", "2")
	if c == 0 || errCode(e) != "CONFIG_CONFLICT" {
		t.Fatalf("%d %s", c, e)
	}
	if string(readCfg(t)) != cfgSet+"# hand edit\n" {
		t.Fatal("file changed")
	}
	// A hand-edit between the under-lock check and the rename is caught by the re-check.
	cur := shaOf(readCfg(t))
	old := beforeConfigRename
	beforeConfigRename = func() { writeCfg(t, cfgSet+"# racing edit\n") }
	defer func() { beforeConfigRename = old }()
	c, _, e = run(t, nil, "config", "set", "--expect-sha", cur, "limits.max_workers", "2")
	if c == 0 || errCode(e) != "CONFIG_CONFLICT" {
		t.Fatalf("%d %s", c, e)
	}
	if string(readCfg(t)) != cfgSet+"# racing edit\n" {
		t.Fatal("racing edit overwritten")
	}
}

func TestConfigSetDryRunAndInvalid(t *testing.T) {
	setup(t, cfgSet)
	before := readCfg(t)
	c, out, e := run(t, nil, "config", "set", "--dry-run", "limits.max_workers", "3", "roles.reviewer.model", "claude-opus-5")
	if c != 0 {
		t.Fatal(e)
	}
	o := parseSet(t, out)
	if o.Written || len(o.Diff) != 2 || o.Diff[0].Class != "operational" || o.Diff[1].Class != "safety" || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%+v", o)
	}
	for _, args := range [][]string{
		{"limits.max_workers", "99"},   // above schema maximum
		{"limits.max_workers", "many"}, // not an integer
		{"roles.engineer.effort", "extreme"},
	} {
		c, _, e := run(t, nil, append([]string{"config", "set"}, args...)...)
		if c == 0 || errCode(e) != "CONFIG_INVALID" || !bytes.Equal(before, readCfg(t)) {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	c, out, _ = run(t, nil, "config", "set", "--dry-run", "limits.max_workers", "99")
	if c != 0 || parseSet(t, out).Error == nil || parseSet(t, out).Error.Code != "CONFIG_INVALID" {
		t.Fatalf("dry-run invalid: %d %s", c, out)
	}
	c, _, e = run(t, nil, "config", "set", "nope.key", "1")
	if c == 0 || errCode(e) != "CONFIG_UNKNOWN_KEY" {
		t.Fatal(e)
	}
}

func TestConfigSetSafetyNeedsApplyAndRefusesWhilePending(t *testing.T) {
	setupApplied(t, cfgSet)
	if c, _, e := run(t, nil, "config", "set", "retries.max_attempts", "3"); c != 0 {
		t.Fatal(e)
	}
	_, chk, _ := run(t, nil, "config", "check")
	if !strings.Contains(chk, `"pending":`) || strings.Contains(chk, `"pending":0`) {
		t.Fatalf("check %s", chk)
	}
	// While that apply is pending, another safety edit is refused; operational still works.
	before := readCfg(t)
	c, _, e := run(t, nil, "config", "set", "retries.max_attempts", "4")
	if c == 0 || errCode(e) != "CONFIG_APPLY_PENDING" || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, nil, "config", "set", "limits.max_workers", "2"); c != 0 {
		t.Fatal(e)
	}
}

func TestConfigSetYAMLStdin(t *testing.T) {
	setup(t, cfgSet)
	old := configStdin
	defer func() { configStdin = old }()
	configStdin = strings.NewReader("name: [unclosed\n")
	before := readCfg(t)
	c, _, e := run(t, nil, "config", "set", "--yaml", "-")
	if c == 0 || errCode(e) != "CONFIG_INVALID" || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%d %s", c, e)
	}
	nw := strings.Replace(cfgSet, "name: demo", "name: renamed", 1)
	configStdin = strings.NewReader(nw)
	if c, _, e := run(t, nil, "config", "set", "--yaml", "-", "--expect-sha", shaOf(before)); c != 0 {
		t.Fatal(e)
	}
	if string(readCfg(t)) != nw {
		t.Fatal("raw yaml not written verbatim")
	}
}

func TestConfigSetRejectsConfigFlagAndWritesOnlyFactoryFile(t *testing.T) {
	setup(t, cfgSet)
	home := t.TempDir()
	xdg := filepath.Join(home, ".config")
	if err := os.MkdirAll(filepath.Join(xdg, "efk"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(xdg, "efk", "config.yaml"), []byte("limits:\n  max_workers: 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": home, "XDG_CONFIG_HOME": xdg}
	for _, args := range [][]string{
		{"--config", filepath.Join(xdg, "efk", "config.yaml"), "limits.max_workers", "2"},
		{"--set", "limits.max_workers=2", "limits.max_workers", "2"},
	} {
		c, _, e := run(t, env, append([]string{"config", "set"}, args...)...)
		if c == 0 || errCode(e) != "USAGE" {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	snap := func() map[string]string {
		m := map[string]string{}
		_ = filepath.WalkDir(home, func(p string, d fs.DirEntry, _ error) error {
			if d != nil && !d.IsDir() {
				b, _ := os.ReadFile(p)
				m[p] = string(b)
			}
			return nil
		})
		return m
	}
	h0, cfg0 := snap(), readCfg(t)
	if c, _, e := run(t, env, "config", "set", "limits.max_workers", "4"); c != 0 {
		t.Fatal(e)
	}
	h1 := snap()
	if len(h0) != len(h1) {
		t.Fatalf("home tree changed: %v -> %v", h0, h1)
	}
	for k, v := range h0 {
		if h1[k] != v {
			t.Fatalf("%s changed", k)
		}
	}
	if bytes.Equal(cfg0, readCfg(t)) {
		t.Fatal("factory file not written")
	}
	ents, _ := os.ReadDir(".factory")
	for _, e := range ents {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("temp file left: %s", e.Name())
		}
	}
}
