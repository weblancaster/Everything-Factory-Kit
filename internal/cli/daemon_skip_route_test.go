package cli

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// Release parks on PR_CLOSED, the human reopens and unblocks; reduce returns the
// task to verified_pass on the SAME attempt. A long-running daemon must release it again.
func TestDaemonReleasesAfterClosedPRUnblock(t *testing.T) {
	releaseSetup(t, "AUTO")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	var buf bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &buf, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	waitRuns(t, d)
	ctx := context.Background()
	fakeGHBin(t, parkView("MERGEABLE", "CLOSED", doneRollup))
	if err := d.tick(ctx); err != nil {
		t.Fatal(err)
	}
	a := task(t, "t1").Attempt
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman || tk.LastError != "PR_CLOSED" {
		t.Fatalf("%+v\n%s", tk, buf.String())
	}
	if c, _, e := run(t, nil, "unblock", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatal(e)
	}
	if task(t, "t1").Attempt != a {
		t.Logf("attempt changed %d -> %d", a, task(t, "t1").Attempt)
	}
	rec := fakeGHBin(t, parkView("MERGEABLE", "OPEN", doneRollup)+"\nexit 0")
	if err := d.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if r, _ := os.ReadFile(rec); !strings.Contains(string(r), "merge\n") || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("release not retried after unblock: %+v\n%s", task(t, "t1"), buf.String())
	}
}
