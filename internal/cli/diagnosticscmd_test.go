package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
)

func runDiag(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	Register("diagnostics", Diagnostics(effect.NewRegistry()))
	var out, errb bytes.Buffer
	code := Run(append([]string{"efk", "diagnostics"}, args...), &out, &errb)
	return code, out.String(), errb.String()
}

func TestDiagnosticsExitCodesAndShape(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".factory")
	_ = os.MkdirAll(dir, 0o755)

	// no efk.yaml: config fails -> exit 1, JSON still printed
	code, out, errs := runDiag(t, "--dir", dir, "--json")
	var r struct {
		Checks []struct{ ID, Status, Detail, Fix string } `json:"checks"`
		Status string                                     `json:"status"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("%v: %q", err, out)
	}
	if code != 1 || r.Status != "fail" || len(r.Checks) != 10 || !strings.Contains(errs, "DIAGNOSTICS_FAILED") {
		t.Fatalf("%d %+v %q", code, r, errs)
	}
	for _, c := range r.Checks {
		if c.ID == "" || (c.Status != "ok" && c.Status != "warn" && c.Status != "fail") || (c.Status != "ok" && c.Fix == "") {
			t.Errorf("bad check %+v", c)
		}
	}

	// text mode
	if code, out, _ := runDiag(t, "--dir", dir); code != 1 || !strings.Contains(out, "fix:") {
		t.Fatalf("%d %q", code, out)
	}
}

func TestDiagnosticsNeverPrintsEnvValues(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".factory")
	_ = os.MkdirAll(dir, 0o755)
	t.Setenv("HERMES_HOME", "SENTINEL-HERMES-VALUE")
	t.Setenv("GH_TOKEN", "SENTINEL-GH-TOKEN")
	t.Setenv("GITHUB_TOKEN", "SENTINEL-GH-TOKEN")
	for _, args := range [][]string{{"--dir", dir}, {"--dir", dir, "--json"}} {
		_, out, errs := runDiag(t, args...)
		if strings.Contains(out+errs, "SENTINEL") {
			t.Fatalf("leak: %q %q", out, errs)
		}
		if !strings.Contains(out, "HERMES_HOME") {
			t.Fatalf("name missing: %q", out)
		}
	}
}
