package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

// Folder factories (efk.yaml `mode: folder`) keep their work in plain files and never run git.
// Each task's worker writes into its own run folder <root>/outputs/<workflow>/<UTC stamp>-<task>/,
// which is the task's workspace; verify runs the gates there, and earlier run folders are kept as
// versions. Every folder-mode branch in this package keys on the applied config's mode only.

// folderOutputs is the folder, next to the factory dir, that holds every run folder.
const folderOutputs = "outputs"

// folderMisc is the outputs/ subfolder of tasks that belong to no workflow.
const folderMisc = "misc"

// runStampLayout is the UTC time that starts a run folder's name, so names sort by time.
const runStampLayout = "20060102T150405Z"

// runNameRe is a task id that can end a run folder name: plain names joined by single dots.
var runNameRe = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`)

// folderRoot is the factory folder: the parent of the factory dir. outputs/ lives there.
func folderRoot(factoryDir string) (string, error) {
	abs, err := filepath.Abs(factoryDir)
	if err != nil {
		return "", err
	}
	return filepath.Dir(abs), nil
}

// taskWorkflow is the outputs/ subfolder of t: its workflow id, else misc.
func taskWorkflow(t *board.Task) string {
	if t.Workflow != "" && plan.ValidID(t.Workflow) {
		return t.Workflow
	}
	return folderMisc
}

// isRunFolder reports whether ws is a run folder of task t under root: exactly
// <root>/outputs/<workflow>/<UTC stamp>-<task id>, where outputs, the workflow folder and the run
// folder are real folders (a symlink is not one).
func isRunFolder(root string, t *board.Task, ws string) bool {
	out := filepath.Join(root, folderOutputs)
	wf := filepath.Join(out, taskWorkflow(t))
	if filepath.Dir(ws) != wf {
		return false
	}
	stamp, id, ok := strings.Cut(filepath.Base(ws), "-")
	if !ok || id != t.TaskID {
		return false
	}
	if _, err := time.Parse(runStampLayout, stamp); err != nil {
		return false
	}
	for _, p := range []string{out, wf, ws} {
		if fi, err := os.Lstat(p); err != nil || !fi.IsDir() {
			return false
		}
	}
	return true
}

// runFolder is the run folder for t's next attempt, and whether an earlier attempt used it. A
// retry reuses the run folder t's last claim recorded; otherwise it creates
// <root>/outputs/<workflow>/<UTC stamp of now>-<task id>/ with mkdir, which never takes over an
// existing path. outputs/ and the workflow folder are created when missing and must be real
// folders.
// afterRunFolderCheck, when set, runs after runFolder checked the folders above a new run
// folder and before it makes it (tests swap a folder for a link there).
var afterRunFolderCheck func()

func runFolder(root string, t *board.Task, now time.Time) (string, bool, error) {
	if t.Workspace != "" && isRunFolder(root, t, t.Workspace) {
		return t.Workspace, true, nil
	}
	if !runNameRe.MatchString(t.TaskID) {
		return "", false, efkerr.New("RUN_FOLDER_INVALID", fmt.Sprintf("task id %q cannot name a run folder", t.TaskID))
	}
	// Made through an os.Root at the factory folder, so a link swapped in after the checks below
	// (a racing process) cannot take the new folder out of the factory folder.
	r, err := os.OpenRoot(root)
	if err != nil {
		return "", false, efkerr.New("RUN_FOLDER_INVALID", err.Error())
	}
	defer r.Close()
	wf := filepath.Join(folderOutputs, taskWorkflow(t))
	for _, p := range []string{folderOutputs, wf} {
		if err := r.Mkdir(p, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
			return "", false, efkerr.New("RUN_FOLDER_INVALID", err.Error())
		}
		if fi, err := r.Lstat(p); err != nil || !fi.IsDir() {
			return "", false, efkerr.New("RUN_FOLDER_INVALID", filepath.Join(root, p)+" is not a folder (it is a file or a link)")
		}
	}
	if afterRunFolderCheck != nil {
		afterRunFolderCheck()
	}
	name := filepath.Join(wf, now.UTC().Format(runStampLayout)+"-"+t.TaskID)
	if err := r.Mkdir(name, 0o755); err != nil {
		return "", false, efkerr.New("RUN_FOLDER_INVALID", err.Error())
	}
	return filepath.Join(root, name), false, nil
}

// outputHash is the hex sha256 of run folder dir: every entry below it in path order, by kind and
// slash path; a regular file adds its size and content sha256, a symlink its target (never
// followed), anything else only its kind (never opened). Any change to a file, name or link
// changes the hash. It is a folder factory's verified sha.
func outputHash(dir string) (string, error) {
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if !fi.IsDir() {
		return "", fmt.Errorf("%s is not a folder", dir)
	}
	h := sha256.New()
	err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == dir {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		switch t := d.Type(); {
		case t&fs.ModeSymlink != 0:
			target, err := os.Readlink(p)
			if err != nil {
				return err
			}
			fmt.Fprintf(h, "L %q %q\n", rel, target)
		case d.IsDir():
			fmt.Fprintf(h, "D %q\n", rel)
		case t.IsRegular():
			n, sum, err := fileSHA256(p)
			if err != nil {
				return err
			}
			fmt.Fprintf(h, "F %q %d %s\n", rel, n, sum)
		default:
			fmt.Fprintf(h, "O %q %s\n", rel, t)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// fileSHA256 is the size and hex sha256 of regular file p, refusing a file swapped for anything
// else (a link, a FIFO) between the look and the open.
func fileSHA256(p string) (int64, string, error) {
	fi, err := os.Lstat(p)
	if err != nil {
		return 0, "", err
	}
	if !fi.Mode().IsRegular() {
		return 0, "", fmt.Errorf("%s is no longer a regular file", p)
	}
	f, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	if ofi, err := f.Stat(); err != nil || !os.SameFile(fi, ofi) {
		return 0, "", fmt.Errorf("%s changed while it was read", p)
	}
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

// folderFingerprint is the sha256 of every path under root except outputs/, the factory dir and
// .git, by slash path, kind, size and modification time (links are not followed; an unreadable
// path adds its error). It stands in for `git status --porcelain` around a folder factory's
// planner run: a planner that adds, removes or edits the human's files changes it.
func folderFingerprint(root, factoryDir string) (string, error) {
	fdir, err := filepath.Abs(factoryDir)
	if err != nil {
		return "", err
	}
	skip := map[string]bool{filepath.Join(root, folderOutputs): true, fdir: true, filepath.Join(root, ".git"): true}
	h := sha256.New()
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if p == root {
			return err
		}
		if skip[p] {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			return rerr
		}
		rel = filepath.ToSlash(rel)
		if err != nil {
			fmt.Fprintf(h, "E %q %v\n", rel, err)
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		fi, ierr := d.Info()
		if ierr != nil {
			fmt.Fprintf(h, "E %q %v\n", rel, ierr)
			return nil
		}
		fmt.Fprintf(h, "%q %s %d %d\n", rel, fi.Mode().Type(), fi.Size(), fi.ModTime().UnixNano())
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
