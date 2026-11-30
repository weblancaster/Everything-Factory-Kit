//go:build unix

package gate

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker/masktest"
)

// Spec.Prefix wraps every gate command (here a stand-in that logs its argv and runs the rest).
func TestRunPrefixWrapsEveryCommand(t *testing.T) {
	d := t.TempDir()
	rec := filepath.Join(d, "wrapped")
	wrap := filepath.Join(d, "wrap")
	script := "#!/bin/sh\necho \"$*\" >> " + rec + "\nwhile [ $# -gt 0 ]; do a=$1; shift; [ \"$a\" = -- ] && break; done\nexec \"$@\"\n"
	if err := os.WriteFile(wrap, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	r, err := Run(context.Background(), Spec{Commands: map[string]string{"a": "true", "b": "exit 3"}, Prefix: []string{wrap, "--mask", "--"},
		Dir: d, Env: env(), Slots: 1, LockDir: filepath.Join(d, "locks")})
	if err != nil || r.Codes["a"] != 0 || r.Codes["b"] != 3 {
		t.Fatalf("%v %+v", err, r)
	}
	b, _ := os.ReadFile(rec)
	if string(b) != "--mask -- /bin/sh -c true\n--mask -- /bin/sh -c exit 3\n" {
		t.Fatalf("wrapped: %q", b)
	}
}

// The worker probe through gate.Run: masked gates read none of the credentials and see none of
// the masked variables; unmasked they read them all. Skips unless masking can run here (fails
// with EFK_REQUIRE_MASK_TESTS=1).
func TestMaskIntegrationGateReadsNoCredential(t *testing.T) {
	fx := masktest.New(t, worker.MaskedEnv())
	prefix := masktest.PrefixOrSkip(t, func() ([]string, error) { return worker.MaskPrefix(worker.MaskOpts{}) })
	probe := func(prefix []string) map[string]string {
		t.Helper()
		d := t.TempDir()
		var log bytes.Buffer
		r, err := Run(context.Background(), Spec{Commands: map[string]string{"probe": fx.Script()}, Prefix: prefix, Dir: d, Env: fx.Env,
			Slots: 1, LockDir: filepath.Join(d, "locks"), Log: &log})
		if err != nil || !r.OK() || !strings.Contains(log.String(), "== gate probe") {
			t.Fatalf("%v %+v\n%s", err, r, log.String())
		}
		return masktest.Parse(log.String())
	}
	masked := probe(prefix)
	fx.AssertMasked(t, masked)
	t.Logf("masked: %v", masked)
	fx.AssertExposed(t, probe(nil))
}

// AC-W1-7: the credential mask passes the task identity through unchanged (bwrap only unsets
// worker.MaskedEnv). Skips unless masking can run here (fails with EFK_REQUIRE_MASK_TESTS=1).
func TestMaskIntegrationGateKeepsIdentity(t *testing.T) {
	prefix := masktest.PrefixOrSkip(t, func() ([]string, error) { return worker.MaskPrefix(worker.MaskOpts{}) })
	d := t.TempDir()
	var log bytes.Buffer
	r, err := Run(context.Background(), Spec{Commands: map[string]string{"id": `echo "$EFK_TASK_ID|$EFK_WORKSPACE|$EFK_ROOT"`}, Prefix: prefix, Dir: d,
		Env: append(env(), "EFK_TASK_ID=p.s1", "EFK_WORKSPACE="+d, "EFK_ROOT=/r"), Slots: 1, LockDir: filepath.Join(d, "locks"), Log: &log})
	if err != nil || !r.OK() || !strings.Contains(log.String(), "== gate id\np.s1|"+d+"|/r\n") {
		t.Fatalf("%v %+v\n%s", err, r, log.String())
	}
}
