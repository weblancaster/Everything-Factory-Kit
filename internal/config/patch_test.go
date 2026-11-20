package config

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

const commented = `# factory config — hand-written
name: "démo"   # quoted name
roles:
  engineer:
    model: openai/gpt-5.3-codex
    skills: [go, tdd]
  reviewer:
    checks: engineer   # independent checker
    model: claude-sonnet-5.5

limits:
  # concurrency
  max_workers: 2   # keep low
  lock_wait_ms: 30000
gates:
  commands:
    test: go test ./...
`

// changedLines returns the 1-based line numbers whose bytes differ (same line count required).
func changedLines(t *testing.T, a, b []byte) []int {
	t.Helper()
	al, bl := bytes.Split(a, []byte("\n")), bytes.Split(b, []byte("\n"))
	if len(al) != len(bl) {
		t.Fatalf("line count %d -> %d:\n%s", len(al), len(bl), b)
	}
	var out []int
	for i := range al {
		if !bytes.Equal(al[i], bl[i]) {
			out = append(out, i+1)
		}
	}
	return out
}

func mustCoerce(t *testing.T, k, v string) Edit {
	t.Helper()
	e, err := Coerce(k, v)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func TestSetPatchByteExact(t *testing.T) {
	src := []byte(commented)
	for _, tc := range []struct {
		key, val, want string
		line           int
	}{
		{"limits.max_workers", "8", "  max_workers: 8   # keep low", 13},
		{"name", "Fábrica ✓", `name: "Fábrica ✓"   # quoted name`, 2},
		{"roles.engineer.model", "openai/gpt-5.5", "    model: openai/gpt-5.5", 5},
		{"roles.engineer.skills", "go, review", "    skills: [go, review]", 6},
		{"roles.reviewer.model", "claude-opus-5", "    model: claude-opus-5", 9},
	} {
		out, err := Patch(src, []Edit{mustCoerce(t, tc.key, tc.val)})
		if err != nil {
			t.Fatalf("%s: %v", tc.key, err)
		}
		if got := changedLines(t, src, out); len(got) != 1 || got[0] != tc.line {
			t.Fatalf("%s: changed lines %v\n%s", tc.key, got, out)
		}
		if l := strings.Split(string(out), "\n")[tc.line-1]; l != tc.want {
			t.Fatalf("%s: line %q, want %q", tc.key, l, tc.want)
		}
		if _, err := Parse("efk.yaml", out, Options{}); err != nil {
			t.Fatalf("%s: result invalid: %v", tc.key, err)
		}
	}
}

func TestSetPatchInsertsMissingKey(t *testing.T) {
	src := []byte(commented)
	out, err := Patch(src, []Edit{mustCoerce(t, "limits.min_free_disk_mb", "512")})
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(commented, "  lock_wait_ms: 30000\n", "  lock_wait_ms: 30000\n  min_free_disk_mb: 512\n", 1)
	if string(out) != want {
		t.Fatalf("got:\n%s", out)
	}
	out, err = Patch(src, []Edit{mustCoerce(t, "improve.shadow_tasks", "3")})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != commented+"improve:\n  shadow_tasks: 3\n" {
		t.Fatalf("got:\n%s", out)
	}
	out, err = Patch(src, []Edit{mustCoerce(t, "roles.engineer.effort", "high")})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), "    skills: [go, tdd]\n    effort: high\n  reviewer:") {
		t.Fatalf("got:\n%s", out)
	}
}

func TestSetPatchBlockList(t *testing.T) {
	src := []byte("roles:\n  e:\n    skills:\n      - a   # first\n      - b\n    model: m\n")
	out, err := Patch(src, []Edit{mustCoerce(t, "roles.e.skills", "x, y, z")})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != "roles:\n  e:\n    skills:\n      - x\n      - y\n      - z\n    model: m\n" {
		t.Fatalf("got:\n%s", out)
	}
}

func TestSetPatchRefusesUnsupportedShapes(t *testing.T) {
	for name, src := range map[string]string{
		"flow parent":  "limits: {max_workers: 2}\n",
		"anchor":       "limits: &l\n  max_workers: 2\n",
		"alias target": "x: &n 2\nlimits:\n  max_workers: *n\n",
		"multi-line":   "name: |\n  a\n  b\n",
	} {
		key := "limits.max_workers"
		if name == "multi-line" {
			key = "name"
		}
		_, err := Patch([]byte(src), []Edit{mustCoerce(t, key, "4")})
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != "CONFIG_UNSUPPORTED_YAML" {
			t.Fatalf("%s: err %v", name, err)
		}
	}
}

func TestCoerce(t *testing.T) {
	for _, tc := range []struct{ key, val, code string }{
		{"limits.max_workers", "many", "CONFIG_INVALID"},
		{"nope.key", "1", "CONFIG_UNKNOWN_KEY"},
		{"gates.commands.test", "x", "CONFIG_KEY_READ_ONLY"},
		{"roles", "x", "CONFIG_KEY_READ_ONLY"},
	} {
		_, err := Coerce(tc.key, tc.val)
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != tc.code {
			t.Fatalf("%s=%s: %v, want %s", tc.key, tc.val, err, tc.code)
		}
	}
	if e := mustCoerce(t, "approvals.self_approve.reversible", "true"); e.Value != true {
		t.Fatal(e)
	}
	if e := mustCoerce(t, "roles.e.skills", "[a, \"b c\"]"); len(e.Value.([]string)) != 2 {
		t.Fatal(e)
	}
}

func TestSchemaKeysMatchDocs(t *testing.T) {
	keys := SchemaKeys(nil)
	got := map[string]bool{}
	for _, k := range keys {
		got[k.Key] = true
	}
	for _, line := range strings.Split(Docs(), "\n") {
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		k := strings.SplitN(line[3:], "`", 2)[0]
		if !got[k] {
			t.Errorf("docs key %s missing from schema", k)
		}
		delete(got, k)
	}
	if len(got) != 0 {
		t.Errorf("schema keys not in docs: %v", got)
	}
	c, err := Parse("efk.yaml", []byte(commented), Options{})
	if err != nil {
		t.Fatal(err)
	}
	cls := map[string]SchemaKey{}
	for _, k := range SchemaKeys(c) {
		cls[k.Key] = k
	}
	if cls["roles.engineer.model"].Class != Operational || cls["roles.reviewer.model"].Class != Safety {
		t.Fatalf("role-model classes: %+v %+v", cls["roles.engineer.model"], cls["roles.reviewer.model"])
	}
	if k := cls["limits.max_workers"]; !k.Editable || k.Min == nil || *k.Min != 1 || k.Max == nil || *k.Max != 16 {
		t.Fatalf("max_workers %+v", k)
	}
	if cls["gates.commands"].Editable || !cls["approvals.self_approve.reversible"].Approval {
		t.Fatal("gates must be read-only, approvals flagged")
	}
}
