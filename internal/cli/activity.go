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
	"slices"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/usage"
)

// activityTimeout bounds `hermes sessions export`; a var so tests can shorten it.
var activityTimeout = 20 * time.Second

const maxExport = 64 << 20

// Caps for what efk reads from the run dir, which the worker can write: a real usage.json is
// about 1 KB and a real activity.json (at most 64 tools and 32 skills) is under 10 KB.
const (
	maxUsageFile    = 1 << 20
	maxActivityFile = 64 << 10
)

var sessionIDRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,200}$`)

// capBuf collects at most max bytes. It holds a bytes.Buffer by name, not embedded: an embedded one
// promotes ReadFrom, which os/exec's copy prefers over Write, so the cap would never be checked.
type capBuf struct {
	buf  bytes.Buffer
	max  int
	over bool // a write was refused: Run reports the child's SIGPIPE, not this error
}

func (c *capBuf) Write(p []byte) (int, error) {
	if c.buf.Len()+len(p) > c.max {
		c.over = true
		return 0, errors.New("export larger than 64 MiB")
	}
	return c.buf.Write(p)
}

// captureHermesActivity asks Hermes which tools and skills the run's session used and writes
// them to <runDir>/activity.json for buildUsage. The session id comes from the usage file Hermes
// wrote; env is the worker's env, so HERMES_HOME and PATH match the run. The `hermes` it runs is
// the one the worker's PATH finds, which the worker may have planted, so it runs under prefix, the
// credential mask the worker itself ran under (nil when masking is off), as the gates do.
// Best effort: a failure leaves no file and logs one line, and never fails the run.
func captureHermesActivity(prefix, env []string, runDir string, errw io.Writer) {
	fail := func(err error) {
		_, _ = fmt.Fprintf(errw, "efk: activity not recorded for %s: %v\n", filepath.Base(runDir), err)
	}
	ub, err := readConfined(runDir, "usage.json", maxUsageFile)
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
	argv := append(slices.Clone(prefix), resolve([]string{"hermes", "sessions", "export", "--format", "jsonl", "--session-id", u.SessionID, "-"}, env)...)
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = env
	out := &capBuf{max: maxExport}
	cmd.Stdout = out
	cmd.WaitDelay = time.Second
	err = cmd.Run()
	if out.over {
		fail(errors.New("hermes sessions export: output larger than 64 MiB"))
		return
	}
	if err != nil {
		fail(fmt.Errorf("hermes sessions export: %w", err))
		return
	}
	a, err := usage.ParseHermesSession(out.buf.Bytes())
	if err != nil {
		fail(err)
		return
	}
	b, err := json.Marshal(a)
	if err == nil {
		err = writeReplacing(runDir, "activity.json", b)
	}
	if err != nil {
		fail(err)
	}
}

// writeReplacing writes b (0600) to dir/name through a new temp file that is renamed over name. The
// worker can write in the run dir, so a link planted at name while Hermes exports is replaced,
// never followed (os.WriteFile would truncate whatever the link points at).
func writeReplacing(dir, name string, b []byte) error {
	tmp, err := os.CreateTemp(dir, "."+name+"-*")
	if err != nil {
		return err
	}
	_, err = tmp.Write(b)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), filepath.Join(dir, name))
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
	}
	return err
}

// refreshActivity runs after the worker's process group is dead. It always deletes activity.json
// first: the run dir is writable by the worker (EFK_RUN_DIR), so only a file efk writes here may
// reach buildUsage. Shadow runs (efk improve) and harnesses other than hermes record nothing.
func refreshActivity(harnessID string, shadow bool, prefix, env []string, runDir string, errw io.Writer) {
	_ = os.Remove(filepath.Join(runDir, "activity.json"))
	if harnessID != "hermes" || shadow {
		return
	}
	captureHermesActivity(prefix, env, runDir, errw)
}
