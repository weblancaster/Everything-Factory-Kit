package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/usage"
)

// activityTimeout bounds `hermes sessions export`; a var so tests can shorten it.
var activityTimeout = 20 * time.Second

const maxExport = 64 << 20

var sessionIDRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,200}$`)

type capBuf struct {
	bytes.Buffer
	max int
}

func (c *capBuf) Write(p []byte) (int, error) {
	if c.Len()+len(p) > c.max {
		return 0, errors.New("export larger than 64 MiB")
	}
	return c.Buffer.Write(p)
}

// captureHermesActivity asks Hermes which tools and skills the run's session used and writes
// them to <runDir>/activity.json for buildUsage. The session id comes from the usage file Hermes
// wrote; env is the worker's env, so HERMES_HOME and PATH match the run. Best effort: a failure
// leaves no file and logs one line, and never fails the run.
func captureHermesActivity(env []string, runDir string, errw io.Writer) {
	fail := func(err error) {
		_, _ = fmt.Fprintf(errw, "efk: activity not recorded for %s: %v\n", filepath.Base(runDir), err)
	}
	ub, err := os.ReadFile(filepath.Join(runDir, "usage.json"))
	if err != nil {
		fail(err)
		return
	}
	var u struct {
		SessionID string `json:"session_id"`
	}
	if json.Unmarshal(ub, &u) != nil || !sessionIDRE.MatchString(u.SessionID) {
		fail(errors.New("usage.json has no valid session_id"))
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), activityTimeout)
	defer cancel()
	argv := resolve([]string{"hermes", "sessions", "export", "--format", "jsonl", "--session-id", u.SessionID, "-"}, env)
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = env
	out := &capBuf{max: maxExport}
	cmd.Stdout = out
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		fail(fmt.Errorf("hermes sessions export: %w", err))
		return
	}
	a, err := usage.ParseHermesSession(out.Bytes())
	if err != nil {
		fail(err)
		return
	}
	b, err := json.Marshal(a)
	if err == nil {
		err = os.WriteFile(filepath.Join(runDir, "activity.json"), b, 0o600)
	}
	if err != nil {
		fail(err)
	}
}

// refreshActivity runs after the worker's process group is dead. It always deletes activity.json
// first: the run dir is writable by the worker (EFK_RUN_DIR), so only a file efk writes here may
// reach buildUsage. Shadow runs (efk improve) and harnesses other than hermes record nothing.
func refreshActivity(harnessID string, shadow bool, env []string, runDir string, errw io.Writer) {
	_ = os.Remove(filepath.Join(runDir, "activity.json"))
	if harnessID != "hermes" || shadow {
		return
	}
	captureHermesActivity(env, runDir, errw)
}
