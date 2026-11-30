// Package hydrate copies gitignored paths from the primary checkout into a new task worktree.
//
// It is copy-only: nothing is symlinked in, so a worker editing its copy never touches the
// primary checkout. Entry types are decided with Lstat and never by opening, so a FIFO, socket or
// device node cannot block or leak; secret-looking files are refused unless allowed by path.
package hydrate

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Budgets for one worktree (Decision 4): copied bytes (reflinks are free, plain-copy fallbacks
// count) and filesystem entries (files, directories and symlinks).
const (
	MaxBytes   int64 = 2 << 30
	MaxEntries       = 50000
)

// Error codes.
const (
	CodeFailed  = "WORKTREE_HYDRATION_FAILED"
	CodeSecrets = "WORKTREE_SECRET_REFUSED"
)

// secretPatterns match lower-cased basenames that look like credentials.
var secretPatterns = []string{".env", ".env.*", "*.pem", "*.key", ".npmrc", "id_rsa*", "id_ed25519*", "*.p12", "*.pfx", ".netrc", ".pypirc", ".git-credentials"}

// IsSecretName reports whether a file's basename looks like a credential file.
func IsSecretName(base string) bool {
	b := strings.ToLower(base)
	for _, p := range secretPatterns {
		if ok, _ := path.Match(p, b); ok {
			return true
		}
	}
	return false
}

// CloneFunc copies src to a new file dst by reflink (APFS clonefile, Linux FICLONE). It must leave
// no dst behind on error; Hydrate then falls back to a plain copy that counts against MaxBytes.
type CloneFunc func(src, dst string, mode fs.FileMode) error

// Options is one hydration. Src is the primary checkout root, Dst the new worktree root; Entries
// and AllowSecret are slash-separated paths relative to Src.
type Options struct {
	Src, Dst    string
	Entries     []string
	AllowSecret []string
	// IsIgnored reports whether git ignores the relative path (git check-ignore).
	IsIgnored func(rel string) (bool, error)
	// Clone is the reflink attempt; nil means the platform's (none on other platforms).
	Clone CloneFunc
	// MaxBytes and MaxEntries override the budgets when positive (tests).
	MaxBytes   int64
	MaxEntries int
}

// Stats is what one hydration did.
type Stats struct {
	Entries    int
	Cloned     int
	Copied     int   // files plain-copied (no reflink)
	CopiedByte int64 // bytes plain-copied: the budgeted ones
}

type item struct {
	rel, src string
	mode     fs.FileMode // Lstat mode
	size     int64
	link     string // symlink target text
}

func fail(format string, a ...any) error {
	return efkerr.New(CodeFailed, fmt.Sprintf(format, a...))
}

// Hydrate validates every entry, then copies. Nothing is written until the whole plan passed the
// secret, symlink, entry-type and entry-budget checks. A failure after that can leave a partial
// copy in Dst: the caller removes the worktree.
func Hydrate(o Options) (Stats, error) {
	var st Stats
	if o.MaxBytes <= 0 {
		o.MaxBytes = MaxBytes
	}
	if o.MaxEntries <= 0 {
		o.MaxEntries = MaxEntries
	}
	clone := o.Clone
	if clone == nil {
		clone = platformClone
	}
	allow := make([]string, 0, len(o.AllowSecret))
	for _, a := range o.AllowSecret {
		allow = append(allow, path.Clean(filepath.ToSlash(a)))
	}
	var plan []item
	for _, e := range o.Entries {
		rel := path.Clean(filepath.ToSlash(e))
		root, err := o.checkRoot(rel)
		if err != nil {
			return st, err
		}
		realRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			return st, fail("%s: %v", rel, err)
		}
		if err := o.walk(rel, root, realRoot, allow, &plan); err != nil {
			return st, err
		}
		if len(plan) > o.MaxEntries {
			return st, fail("copy_ignored holds more than %d entries (at %s)", o.MaxEntries, rel)
		}
	}
	st.Entries = len(plan)
	for _, it := range plan {
		if err := o.place(it, clone, &st); err != nil {
			return st, err
		}
	}
	return st, nil
}

// checkRoot confirms rel exists in Src without a symlink on any component, and is git-ignored.
func (o Options) checkRoot(rel string) (string, error) {
	if why := rootReason(rel); why != "" {
		return "", fail("%s: %s", rel, why)
	}
	cur := o.Src
	for _, seg := range strings.Split(rel, "/") {
		cur = filepath.Join(cur, seg)
		fi, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			return "", fail("%s does not exist in the primary checkout", rel)
		}
		if err != nil {
			return "", fail("%s: %v", rel, err)
		}
		if fi.Mode()&fs.ModeSymlink != 0 {
			return "", fail("%s: %s is a symlink; a copy_ignored path never goes through one", rel, strings.TrimPrefix(cur, o.Src+string(filepath.Separator)))
		}
	}
	if o.IsIgnored == nil {
		return "", fail("%s: no way to check that git ignores it", rel)
	}
	ign, err := o.IsIgnored(rel)
	if err != nil {
		return "", fail("%s: git check-ignore: %v", rel, err)
	}
	if !ign {
		return "", fail("%s is not gitignored; copy_ignored copies only ignored paths", rel)
	}
	return cur, nil
}

func rootReason(rel string) string {
	if rel == "" || rel == "." || path.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, "../") {
		return "is not a path inside the repo"
	}
	for _, s := range strings.Split(rel, "/") {
		if s == ".git" || s == ".." {
			return "has a " + s + " segment"
		}
	}
	for _, r := range []string{".factory", ".worktrees"} {
		if rel == r || strings.HasPrefix(rel, r+"/") {
			return "is or lies under " + r
		}
	}
	return ""
}

func allowed(rel string, allow []string) bool {
	for _, a := range allow {
		if rel == a || strings.HasPrefix(rel, a+"/") {
			return true
		}
	}
	return false
}

// walk appends src (and everything under it) to plan in pre-order, deciding each entry by Lstat.
func (o Options) walk(rel, src, realRoot string, allow []string, plan *[]item) error {
	fi, err := os.Lstat(src)
	if err != nil {
		return fail("%s: %v", rel, err)
	}
	if len(*plan) >= o.MaxEntries {
		return fail("copy_ignored holds more than %d entries (at %s)", o.MaxEntries, rel)
	}
	m := fi.Mode()
	switch {
	case m.IsDir():
		*plan = append(*plan, item{rel: rel, src: src, mode: m})
		ents, err := os.ReadDir(src)
		if err != nil {
			return fail("%s: %v", rel, err)
		}
		sort.Slice(ents, func(i, j int) bool { return ents[i].Name() < ents[j].Name() })
		for _, e := range ents {
			if err := o.walk(rel+"/"+e.Name(), filepath.Join(src, e.Name()), realRoot, allow, plan); err != nil {
				return err
			}
		}
	case m.IsRegular():
		if IsSecretName(path.Base(rel)) && !allowed(rel, allow) {
			return efkerr.New(CodeSecrets, fmt.Sprintf("%s looks like a secret file; list it (or its directory) in worktree.allow_secret_copies to copy it", rel))
		}
		*plan = append(*plan, item{rel: rel, src: src, mode: m, size: fi.Size()})
	case m&fs.ModeSymlink != 0:
		tgt, err := os.Readlink(src)
		if err != nil {
			return fail("%s: %v", rel, err)
		}
		if filepath.IsAbs(tgt) {
			return fail("%s is a symlink to the absolute path %s; only relative links inside the copied tree are kept", rel, tgt)
		}
		real, err := filepath.EvalSymlinks(src)
		if err != nil {
			return fail("%s is a symlink that does not resolve: %v", rel, err)
		}
		if !strings.HasPrefix(real, realRoot+string(filepath.Separator)) {
			return fail("%s is a symlink to %s, outside the copied tree", rel, tgt)
		}
		*plan = append(*plan, item{rel: rel, src: src, mode: m, link: tgt})
	default:
		return fail("%s is a %s, not a regular file, directory or symlink; it is never opened and the hydration fails closed", rel, kind(m))
	}
	return nil
}

func kind(m fs.FileMode) string {
	switch {
	case m&fs.ModeNamedPipe != 0:
		return "named pipe (FIFO)"
	case m&fs.ModeSocket != 0:
		return "socket"
	case m&fs.ModeCharDevice != 0:
		return "character device"
	case m&fs.ModeDevice != 0:
		return "block device"
	}
	return "irregular file (" + m.Type().String() + ")"
}

func (o Options) place(it item, clone CloneFunc, st *Stats) error {
	dst := filepath.Join(o.Dst, filepath.FromSlash(it.rel))
	if _, err := os.Lstat(dst); err == nil {
		return fail("%s already exists in the worktree; refusing to overwrite it", it.rel)
	}
	switch {
	case it.mode.IsDir():
		// Owner-writable while filling; the source's own bits are restored below.
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return fail("%s: %v", it.rel, err)
		}
		return mkdir(dst, it.mode.Perm())
	case it.link != "":
		if err := os.Symlink(it.link, dst); err != nil {
			return fail("%s: %v", it.rel, err)
		}
	default:
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return fail("%s: %v", it.rel, err)
		}
		perm := it.mode.Perm()
		if clone(it.src, dst, perm) == nil {
			st.Cloned++
			return nil
		}
		_ = os.Remove(dst)
		if st.CopiedByte+it.size > o.MaxBytes {
			return fail("%s (%d bytes) would pass the %d byte copy budget", it.rel, it.size, o.MaxBytes)
		}
		n, err := plainCopy(it.src, dst, perm, o.MaxBytes-st.CopiedByte)
		st.CopiedByte += n
		if err != nil {
			_ = os.Remove(dst)
			return fail("%s: %v", it.rel, err)
		}
		st.Copied++
	}
	return nil
}

// mkdir creates dir with the source's permission bits, kept owner-rwx so later children can be
// written; the final mode is the source's.
func mkdir(dir string, perm fs.FileMode) error {
	if err := os.Mkdir(dir, 0o700); err != nil {
		return fail("%s: %v", dir, err)
	}
	if perm&0o700 == 0o700 {
		return os.Chmod(dir, perm)
	}
	return nil
}

// plainCopy copies src to a new dst, never following a link or blocking on a non-regular file,
// and never writing more than limit bytes.
func plainCopy(src, dst string, perm fs.FileMode, limit int64) (int64, error) {
	in, err := openRead(src)
	if err != nil {
		return 0, err
	}
	defer func() { _ = in.Close() }()
	fi, err := in.Stat()
	if err != nil {
		return 0, err
	}
	if !fi.Mode().IsRegular() {
		return 0, fmt.Errorf("changed type while copying (%s)", fi.Mode().Type())
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm|0o600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(out, io.LimitReader(in, limit+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > limit {
		err = fmt.Errorf("grew past the copy budget while copying")
	}
	if err == nil {
		err = os.Chmod(dst, perm)
	}
	return n, err
}
