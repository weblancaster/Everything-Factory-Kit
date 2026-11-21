package cli

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"regexp"
	"strings"
)

// originRepoRE matches the GitHub origin URL shapes EFK accepts, capturing owner and name.
var originRepoRE = regexp.MustCompile(`^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$`)

// normaliseOrigin turns a GitHub origin URL into owner/name ("" when it is not one).
func normaliseOrigin(url string) string {
	m := originRepoRE.FindStringSubmatch(strings.TrimSpace(url))
	if m == nil || m[2] == "" {
		return ""
	}
	return m[1] + "/" + m[2]
}

// supersedeInput is what the superseded check reads; any missing operand fails closed.
type supersedeInput struct {
	Dir         string // factory repo checkout
	Repo        string // owner/name the PR lives in
	Base        string // the PR's current base (must equal BoundBase)
	BoundBase   string // base bound to the merge effect
	VerifiedSHA string
	HeadRefOid  string // the PR head per gh
}

var errGit = errors.New("git failed")

func gitRaw(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	var o bytes.Buffer
	cmd.Stdout = &o
	if err := cmd.Run(); err != nil {
		return nil, errGit
	}
	return o.Bytes(), nil
}

// superseded reports whether the PR's change is already on its base: every path the branch
// changes since the merge base has, at the base tip, the exact tree entry it has at the verified
// head. It fails closed (false) on any doubt, so the caller keeps PR_CONFLICT.
func superseded(ctx context.Context, in supersedeInput) bool {
	if in.Repo == "" || in.Base == "" || in.Base != in.BoundBase || in.VerifiedSHA == "" || in.HeadRefOid != in.VerifiedSHA {
		return false
	}
	// `git config` rather than `git remote get-url`: insteadOf rewrites must not change identity.
	url, err := gitRaw(ctx, in.Dir, "config", "--get", "remote.origin.url")
	if err != nil || !strings.EqualFold(normaliseOrigin(string(url)), in.Repo) {
		return false
	}
	if strings.HasPrefix(in.Base, "-") {
		return false
	}
	if _, err := gitRaw(ctx, in.Dir, "fetch", "-q", "origin", "refs/heads/"+in.Base+":refs/remotes/origin/"+in.Base); err != nil {
		return false
	}
	bt, err := gitRaw(ctx, in.Dir, "rev-parse", "--verify", "-q", "refs/remotes/origin/"+in.Base+"^{commit}")
	if err != nil {
		return false
	}
	b := strings.TrimSpace(string(bt))
	h := in.VerifiedSHA
	if _, err := gitRaw(ctx, in.Dir, "rev-parse", "--verify", "-q", h+"^{commit}"); err != nil {
		return false
	}
	mt, err := gitRaw(ctx, in.Dir, "merge-base", b, h)
	if err != nil {
		return false
	}
	m := strings.TrimSpace(string(mt))
	f, err := gitRaw(ctx, in.Dir, "--literal-pathspecs", "diff", "--no-renames", "--name-only", "-z", m, h)
	if err != nil {
		return false
	}
	paths := strings.Split(strings.TrimSuffix(string(f), "\x00"), "\x00")
	if len(f) == 0 || len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		if p == "" {
			return false
		}
		eb, ok := treeEntry(ctx, in.Dir, b, p)
		if !ok {
			return false
		}
		eh, ok := treeEntry(ctx, in.Dir, h, p)
		if !ok || eb != eh {
			return false
		}
	}
	return true
}

// treeEntry is "<mode> <type> <oid>" of path at rev ("" when absent); ok=false on any doubt.
func treeEntry(ctx context.Context, dir, rev, path string) (string, bool) {
	out, err := gitRaw(ctx, dir, "--literal-pathspecs", "ls-tree", "-z", rev, "--", path)
	if err != nil {
		return "", false
	}
	if len(out) == 0 {
		return "", true
	}
	recs := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
	if len(recs) != 1 {
		return "", false
	}
	meta, name, found := strings.Cut(recs[0], "\t")
	if !found || name != path {
		return "", false
	}
	return meta, true
}
