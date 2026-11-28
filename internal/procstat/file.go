package procstat

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// FileName is the sample file under the factory's locks/ directory.
const FileName = "daemon.resources.json"

// Path is the sample file of the factory at dir (.factory).
func Path(dir string) string { return filepath.Join(filepath.Clean(dir), "locks", FileName) }

// File is what the daemon writes. Workspaces fields keep the last walk's value between walks.
type File struct {
	PID                 int        `json:"pid"`
	SampledAt           time.Time  `json:"sampled_at"`
	CPUPct              *float64   `json:"cpu_pct"`
	MemBytes            *int64     `json:"mem_bytes"`
	MemSource           string     `json:"mem_source,omitempty"`
	Processes           *int       `json:"processes"`
	WorkspacesBytes     *int64     `json:"workspaces_bytes"`
	WorkspacesSampledAt *time.Time `json:"workspaces_sampled_at"`
}

// Read loads the sample file; false when it is missing or malformed. It never measures anything.
func Read(path string) (File, bool) {
	var f File
	b, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(b, &f) != nil || f.SampledAt.IsZero() {
		return File{}, false
	}
	return f, true
}

// Write replaces path atomically (temp file in the same directory, then rename).
func Write(path string, f File) error {
	b, err := json.Marshal(f)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+FileName+".*.tmp")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(append(b, '\n'))
	cerr := tmp.Close()
	if err := errors.Join(werr, cerr); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	_ = os.Chmod(tmp.Name(), 0o644)
	if err := os.Rename(tmp.Name(), path); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	return nil
}

// DirSize is the apparent size of dir (sum of file and symlink sizes, links not followed, a file
// with several hard-linked names counted once, as `du --apparent-size`); false when dir is absent.
// A var so tests can count walks.
var DirSize = dirSize

func dirSize(dir string) (int64, bool) {
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return 0, false
	}
	var n int64
	seen := map[[2]uint64]bool{} // only files with more than one name are tracked
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil // unreadable entries are skipped, never fatal
		}
		fi, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		if d.Type().IsRegular() && linkCount(fi) > 1 {
			if key, ok := fileKey(fi); ok {
				if seen[key] {
					return nil
				}
				seen[key] = true
			}
		}
		n += fi.Size()
		return nil
	})
	return n, true
}

// Runner samples on a schedule and writes the file.
type Runner struct {
	Path    string
	Sampler *Sampler
	// Workspaces is the directory to size ("" = none, e.g. a folder factory). Called per walk.
	Workspaces func() string
	WalkEvery  time.Duration
	lastWalk   time.Time
	walked     bool
	wsBytes    *int64
	wsAt       *time.Time
}

// Step takes one sample (and a workspace walk when WalkEvery has passed) and writes the file.
// The sample comes first: the source must be read at now, or a slow walk would stretch one CPU
// window and shrink the next while both are divided by the stamped interval.
func (r *Runner) Step(now time.Time) error {
	s := r.Sampler.Sample(now)
	if !r.walked || now.Sub(r.lastWalk) >= r.WalkEvery {
		r.walked, r.lastWalk = true, now
		r.wsBytes, r.wsAt = nil, nil
		if ws := r.Workspaces(); ws != "" {
			if n, ok := DirSize(ws); ok {
				at := now.UTC()
				r.wsBytes, r.wsAt = &n, &at
			}
		}
	}
	return Write(r.Path, File{
		PID: r.Sampler.Root, SampledAt: now.UTC(), CPUPct: s.CPUPct, MemBytes: s.MemBytes, MemSource: s.MemSource,
		Processes: s.Processes, WorkspacesBytes: r.wsBytes, WorkspacesSampledAt: r.wsAt,
	})
}

// Run steps at once and then every `every` until ctx ends. Errors are ignored: the file is best
// effort, and a stale one reads as "no recent sample".
func (r *Runner) Run(ctx context.Context, every time.Duration) {
	for {
		_ = r.Step(time.Now())
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}
