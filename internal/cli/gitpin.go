package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// A worker shares the checkout's .git, so it can plant git config (core.sshCommand, core.gitProxy,
// credential helpers, url.*.insteadOf, ...) or a post-merge hook that the kernel would run as its
// own user. `efk git pin` lets a human record the sha256 of the security-relevant config and of
// the post-merge hook; the kernel then refuses a network git call (gitPinGuard) or a PR push
// (release.go) on a changed config, and checkoutHook refuses a hook that is not the pinned one.

// gitNetwork is the git subcommands that run code named by config (core.sshCommand,
// core.gitProxy, credential helpers) while talking to a remote.
var gitNetwork = map[string]bool{"fetch": true, "ls-remote": true, "push": true, "pull": true, "clone": true, "remote": true}

var (
	gitPinMu  sync.Mutex
	gitPinSHA string
)

// gitPinSource returns the pinned git config digest ("" = unpinned: no guard, so legacy factories
// keep working). It is installed from the opened store's board by installGitPin; tests replace it.
var gitPinSource = func() string {
	gitPinMu.Lock()
	defer gitPinMu.Unlock()
	return gitPinSHA
}

// installGitPin records b's pinned config digest for gitPinGuard. Each verb that runs kernel git
// calls it once from the board it read; the daemon calls it on every tick, so a re-pin applies
// without a restart.
func installGitPin(b board.Board) {
	gitPinMu.Lock()
	gitPinSHA = b.GitConfigSHA256
	gitPinMu.Unlock()
}

// pinGit installs the git pin of the board s holds (see installGitPin). An unreadable board leaves
// the previous pin in place.
func pinGit(ctx context.Context, s store.Store) {
	if b, err := s.Board(ctx); err == nil {
		installGitPin(b)
	}
}

// gitSubcommand returns the first git subcommand of args, skipping global options (`-C dir`,
// `-c k=v`, `--flag`), and the `-C dir` pairs it skipped.
func gitSubcommand(args []string) (string, []string) {
	var cd []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case (a == "-C" || a == "-c") && i+1 < len(args):
			if a == "-C" {
				cd = append(cd, a, args[i+1])
			}
			i++
		case strings.HasPrefix(a, "-"):
		default:
			return a, cd
		}
	}
	return "", cd
}

// gitPinGuard refuses (GIT_CONFIG_CHANGED) a network git call while the live git config differs
// from the pinned one. It runs BEFORE git starts: a planted core.sshCommand executes during a
// plain `git ls-remote`, so checking only at PR time is too late.
func gitPinGuard(ctx context.Context, dir string, args []string) error {
	var pin string
	if gitPinSource != nil {
		pin = gitPinSource()
	}
	if pin == "" {
		return nil
	}
	sub, cd := gitSubcommand(args)
	if !gitNetwork[sub] {
		return nil
	}
	return checkGitPin(ctx, dir, pin, cd...)
}

// checkGitPin compares the live digest (computed in dir, after the -C pairs cd) with pin.
func checkGitPin(ctx context.Context, dir, pin string, cd ...string) error {
	got, err := gitConfigDigest(ctx, dir, cd...)
	if err != nil {
		return efkerr.New("GIT_CONFIG_CHANGED", "cannot read the git config to check it against the pin: "+err.Error())
	}
	if got != pin {
		return efkerr.New("GIT_CONFIG_CHANGED", fmt.Sprintf("the local/global git config digest is %s, pinned %s; refusing to run git against the remote", got[:12], pin[:min(12, len(pin))]))
	}
	return nil
}

// gitConfigDigest is the sha256 (hex) over the sorted `scope|key|value` records of
// `git config --list --show-scope -z` (includes followed) whose scope is local, worktree or
// global, minus local `branch.*` records (`git worktree add -B` and push.autoSetupRemote write
// those legitimately). system, unknown and command scopes are dropped: `-c` pairs (gitNeutralize)
// are the kernel's own. A config file that did not exist yet and appears later changes the digest.
func gitConfigDigest(ctx context.Context, dir string, cd ...string) (string, error) {
	// runGit, not gitExec: gitExec calls the guard that calls this.
	var buf bytes.Buffer
	args := slices.Concat(gitNeutralize, cd, []string{"config", "--list", "--show-scope", "-z"})
	if err := runGit(ctx, dir, &buf, nil, args); err != nil {
		return "", fmt.Errorf("git config --list: %w", err)
	}
	out := buf.Bytes()
	return digestConfigList(out), nil
}

func digestConfigList(out []byte) string {
	var recs []string
	// A record is `scope NUL key LF value NUL`: splitting on NUL leaves scope and `key\nvalue` as
	// alternating fields.
	fields := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		scope, kv := fields[i], fields[i+1]
		if scope != "local" && scope != "worktree" && scope != "global" {
			continue
		}
		key, val, hasVal := strings.Cut(kv, "\n")
		if scope == "local" && strings.HasPrefix(key, "branch.") {
			continue
		}
		r := scope + "|" + key
		if hasVal {
			r += "|" + val
		}
		recs = append(recs, r)
	}
	sort.Strings(recs)
	h := sha256.Sum256([]byte(strings.Join(recs, "\x00")))
	return hex.EncodeToString(h[:])
}

// gitCommonDir is the absolute `git rev-parse --git-common-dir` of the checkout at root.
func gitCommonDir(ctx context.Context, root string) (string, error) {
	out, err := gitOutput(ctx, "", "-C", root, "rev-parse", "--git-common-dir")
	if err != nil {
		return "", fmt.Errorf("git rev-parse --git-common-dir in %s: %w", root, err)
	}
	p := strings.TrimSpace(string(out))
	if p == "" {
		return "", fmt.Errorf("git rev-parse --git-common-dir in %s printed nothing", root)
	}
	if !filepath.IsAbs(p) { // git prints it relative to the checkout it ran in
		p = filepath.Join(root, p)
	}
	return p, nil
}

// postMergeHook is <git-common-dir>/hooks/post-merge: core.hooksPath is never honored, so a worker
// cannot point the kernel at a hook of its own.
func postMergeHook(commonDir string) string { return filepath.Join(commonDir, "hooks", "post-merge") }

// hookRunnable reports whether path is a regular executable file.
func hookRunnable(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}

// hookDigest is the sha256 (hex) of the post-merge hook at path; "" when it is not a regular
// executable file (nothing would run).
func hookDigest(path string) (string, error) {
	if !hookRunnable(path) {
		return "", nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:]), nil
}

// Git implements `efk git pin`: a human records the post-merge hook and git config digests.
func Git(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk git pin [--confirm <token> [--quote \"<human words>\" | --via app]] [--dir D]")
	if len(args) == 0 || args[0] != "pin" {
		return usage
	}
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "efk git pin is human-only: a worker must not choose which git config and hook the kernel trusts")
	}
	e := &cfgEnv{}
	fs := flag.NewFlagSet("git pin", flag.ContinueOnError)
	fs.SetOutput(errw)
	e.flags(fs)
	confirm, quote := approvalFlags(fs)
	via := viaFlag(fs)
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil {
		return err
	}
	if applied.Folder() {
		return efkerr.New("USAGE", "efk git pin: this is a folder factory (mode: folder); it runs no git and has nothing to pin")
	}
	root := repoRoot(e.dir)
	cfg, err := gitConfigDigest(ctx, "", "-C", root)
	if err != nil {
		return err
	}
	common, err := gitCommonDir(ctx, root)
	if err != nil {
		return err
	}
	hookPath := postMergeHook(common)
	hook, err := hookDigest(hookPath)
	if err != nil {
		return err
	}
	content := []byte("git_pin:" + cfg + ":" + hook)
	item := pendingItem{ID: "git_pin", What: "pin the git config and the post-merge hook", Token: approve.Token(content), content: content}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	var res map[string]any
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		digests := map[string]any{"config_sha256": cfg, "post_merge_sha256": hook, "post_merge_hook": hookPath}
		if tx.Board.GitConfigSHA256 == cfg && tx.Board.PostMergeHookSHA256 == hook {
			res = map[string]any{"pinned": true, "changes": 0}
			for k, v := range digests {
				res[k] = v
			}
			return nil
		}
		if *confirm == "" && *quote == "" && *via == "" {
			// Bare `efk git pin` is a preview: show the digests and how to approve them.
			res = map[string]any{"pinned": false, "token": item.Token,
				"next": "review `git config --list --show-scope` and " + hookPath + ", then: efk git pin --confirm " + item.Token}
			for k, v := range digests {
				res[k] = v
			}
			return nil
		}
		proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: *confirm, Quote: *quote, Via: *via})
		if err != nil {
			return err
		}
		ev, err := tx.Emit("git_pinned", eventlog.GitPinData{ConfigSHA256: cfg, PostMergeSHA256: hook, Approval: proof})
		if err != nil {
			return err
		}
		res = map[string]any{"pinned": true, "seq": ev.Seq}
		for k, v := range digests {
			res[k] = v
		}
		return nil
	})
	if err != nil {
		return err
	}
	return writeJSON(out, res)
}
