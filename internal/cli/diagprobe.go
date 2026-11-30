package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

const (
	diagSkip = "skip" // a probe that did not run; never worsens the report status

	// diagProbeTimeout bounds one auth probe.
	diagProbeTimeout = 10 * time.Second

	diagGateToolsFix = "Re-run `efk daemon install` from a login shell in which every gate tool resolves, and check the unit's PATH as in docs/linux.md (Daemon); for a gate this check cannot read, call a script under the repo"
)

// diagGateTools checks that the executable of every applied gate command exists: a PATH lookup on
// the daemon's PATH, a path (a word with a slash) relative to the repo root. eff is the applied
// config (nil when it cannot be read). A command outside the grammar of gateExecutables is a warn,
// never ok.
func diagGateTools(dir string, eff *config.Config) DiagCheck {
	c := DiagCheck{ID: "gate_tools"}
	if eff == nil {
		c.Status, c.Detail, c.Fix = diagWarn, "cannot read the applied gate commands", "Run `efk config check`, then `efk verify-log`"
		return c
	}
	if len(eff.Gates.Commands) == 0 {
		c.Status, c.Detail = diagOK, "no gate commands"
		return c
	}
	path, name := diagDaemonPath(dir)
	if problems := gateToolProblems(eff.Gates.Commands, path, repoRoot(dir)); len(problems) > 0 {
		c.Status, c.Detail, c.Fix = diagWarn, strings.Join(problems, "; "), diagGateToolsFix
		return c
	}
	c.Status, c.Detail = diagOK, fmt.Sprintf("%d gate commands: every executable resolves on %s", len(eff.Gates.Commands), name)
	return c
}

// AuthProbeRun is one auth probe execution.
type AuthProbeRun struct {
	Prefix  []string      // credential mask prefix (worker.MaskPrefix), nil when masking is off
	Argv    []string      // argv[0] is an absolute path
	Env     []string      // the role's worker environment
	Dir     string        // working directory
	Timeout time.Duration // the probe is killed after this
}

var errProbeTimeout = errors.New("timed out")

// Seams for tests.
var (
	// diagAuthProbeSpec is a harness's auth probe (nil: none verified).
	diagAuthProbeSpec = harness.AuthProbe
	// diagAuthProbe runs one probe: stdin /dev/null, stdout and stderr discarded, the process
	// group killed at Timeout. Nil error means exit 0.
	diagAuthProbe = runAuthProbe
)

func runAuthProbe(ctx context.Context, r AuthProbeRun) error {
	argv := append(append([]string(nil), r.Prefix...), r.Argv...)
	ctx, cancel := context.WithTimeout(ctx, r.Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env, cmd.Dir = r.Env, r.Dir
	cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, io.Discard, io.Discard // nil stdin is /dev/null
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return errProbeTimeout
		}
		return err
	}
	return nil
}

// diagAuthProbes is the `auth_probe` row of `efk diagnostics --probe-auth`: one probe per role
// with a harness. It runs in the role's worker environment (worker.Env over the roles and
// env_allow of config.Effective(file, applied), so a pending efk.yaml edit never reaches it) and
// under the credential mask when sandbox.mask_credentials is on. Output is never read: exit 0 is
// ok, anything else warn. A harness without a verified auth-status subcommand is skip. When the
// applied state cannot be rebuilt, or masking is required and cannot run, nothing runs.
func diagAuthProbes(dir string, reg *effect.Registry, rp replayResult, logOK bool) DiagCheck {
	c := DiagCheck{ID: "auth_probe"}
	skipAll := func(why, fix string) DiagCheck {
		c.Status, c.Detail, c.Fix = diagWarn, "auth probes skipped: "+why, fix
		return c
	}
	e := &cfgEnv{dir: dir, reg: reg}
	file, err := config.Load(e.file(), e.opts())
	if err != nil {
		return skipAll("efk.yaml does not load", "Run `efk config check`")
	}
	if !logOK {
		return skipAll("applied config unknown because the event log does not verify", "Run `efk verify-log`")
	}
	applied, err := config.AppliedAt(rp.tail.ConfigSHA256, e.blobs())
	if err != nil {
		return skipAll("applied config baseline unreadable", "Restore .factory/blobs from backup, or re-run `efk apply` as a human")
	}
	eff, _, err := config.Effective(file, applied, nil)
	if err != nil {
		return skipAll("effective config invalid: "+firstLine(err.Error()), "Run `efk config check`")
	}
	roles := make([]string, 0, len(eff.Roles))
	for n, r := range eff.Roles {
		if r.Harness != "" {
			roles = append(roles, n)
		}
	}
	sort.Strings(roles)
	if len(roles) == 0 {
		c.Status, c.Detail = diagSkip, "no role runs a harness"
		return c
	}
	var prefix []string
	if eff.MaskCredentials() {
		if prefix, err = diagMaskPrefix(maskOptsFor(context.Background(), eff.Folder(), ".")); err != nil {
			return skipAll("sandbox.mask_credentials is on but masking cannot run: "+worker.Redact(firstLine(err.Error())), efkerr.New("SANDBOX_UNAVAILABLE", "").Remediation)
		}
	}
	ghDir, err := os.MkdirTemp("", "efk-diag-gh-")
	if err != nil {
		return skipAll("no temp dir: "+firstLine(err.Error()), "Free space under the temp dir")
	}
	defer func() { _ = os.RemoveAll(ghDir) }()
	secrets := config.WorkerSecrets(eff, e.opts().Kinds)
	var parts []string
	var warned, ran bool
	var fixes []string
	for _, n := range roles {
		r := eff.Roles[n]
		label := fmt.Sprintf("role %s (%s)", n, r.Harness)
		a, err := harness.Get(r.Harness)
		if err != nil {
			parts = append(parts, label+": skip, unknown harness")
			continue
		}
		spec := diagAuthProbeSpec(a)
		if spec == nil {
			parts = append(parts, label+": skip, no verified auth-status subcommand")
			continue
		}
		if err := harness.CheckProbe(spec); err != nil {
			warned = true
			parts = append(parts, label+": warn, "+firstLine(err.Error()))
			continue
		}
		env, err := worker.Env(os.Environ(), r.EnvAllow, secrets, map[string]string{"GH_CONFIG_DIR": ghDir})
		if err != nil {
			warned = true
			parts = append(parts, label+": warn, no worker environment: "+worker.Redact(firstLine(err.Error())))
			continue
		}
		bin := lookPathIn(spec.Argv[0], envValue(env, "PATH"))
		if bin == "" {
			warned = true
			parts = append(parts, fmt.Sprintf("%s: warn, %s not on the worker PATH", label, spec.Argv[0]))
			fixes = append(fixes, "Add PATH to roles."+n+".env_allow and install "+spec.Argv[0])
			continue
		}
		argv := append([]string{bin}, spec.Argv[1:]...)
		ran = true
		err = diagAuthProbe(context.Background(), AuthProbeRun{Prefix: prefix, Argv: argv, Env: env, Dir: repoRoot(dir), Timeout: diagProbeTimeout})
		if err == nil {
			parts = append(parts, label+": ok")
			continue
		}
		warned = true
		var why string
		var ee *exec.ExitError
		switch {
		case errors.Is(err, errProbeTimeout):
			why = "timed out after " + diagProbeTimeout.String()
		case errors.As(err, &ee):
			why = fmt.Sprintf("not signed in (exit %d)", ee.ExitCode())
		default:
			why = "could not run: " + worker.Redact(firstLine(err.Error()))
		}
		parts = append(parts, label+": warn, "+why)
		fixes = append(fixes, "Sign in with the "+filepath.Base(spec.Argv[0])+" CLI as the user the daemon runs as, then re-run `efk diagnostics --probe-auth`")
	}
	c.Detail = strings.Join(parts, "; ")
	switch {
	case warned:
		c.Status = diagWarn
		c.Fix = strings.Join(dedupe(fixes), "; ")
		if c.Fix == "" {
			c.Fix = "Fix the listed probes, then re-run `efk diagnostics --probe-auth`"
		}
	case ran:
		c.Status = diagOK
	default:
		c.Status = diagSkip
	}
	return c
}

func envValue(env []string, key string) string {
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, key+"="); ok {
			return v
		}
	}
	return ""
}

func dedupe(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}
