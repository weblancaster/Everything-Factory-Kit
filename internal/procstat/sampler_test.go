package procstat

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fakeSource is a scripted process table, rusage and cgroup: each Sample call reads the current
// fields, so a test edits them between samples.
type fakeSource struct {
	self, children time.Duration
	procs          []Proc
	cg             *Cgroup
	err            error
}

func (f *fakeSource) Rusage() (time.Duration, time.Duration, error) {
	return f.self, f.children, f.err
}
func (f *fakeSource) Procs(int) ([]Proc, error) { return f.procs, f.err }
func (f *fakeSource) Cgroup() (Cgroup, bool) {
	if f.cg == nil {
		return Cgroup{}, false
	}
	return *f.cg, true
}

var t0 = time.Date(2026, 11, 26, 19, 50, 0, 0, time.UTC)

func ms(n int) time.Duration { return time.Duration(n) * time.Millisecond }

func TestSampler(t *testing.T) {
	cases := []struct {
		name     string
		cores    int
		before   func(f *fakeSource)
		after    func(f *fakeSource)
		window   time.Duration
		cpu      float64
		mem      int64
		procs    int
		memSrc   string
		wantNull bool
	}{
		{
			// AC-2: only the daemon's descendants count; 4200 is unrelated.
			name: "tree is descendants only", cores: 2, window: time.Second,
			before: func(f *fakeSource) {
				f.procs = []Proc{{PID: 4100, PPID: 1, RSS: 100}, {PID: 4101, PPID: 4100, RSS: 20}, {PID: 4102, PPID: 4101, RSS: 3}, {PID: 4200, PPID: 1, RSS: 5000, CPU: 9 * time.Second}}
			},
			after: func(f *fakeSource) {},
			cpu:   0, mem: 123, procs: 3, memSrc: "rss",
		},
		{
			// AC-3: 1.0 CPU-s on 2 cores in 1.0 s is half the machine.
			name: "normalised to the machine", cores: 2, window: time.Second,
			before: func(f *fakeSource) {
				f.procs = []Proc{{PID: 4100, PPID: 1, RSS: 1}, {PID: 4101, PPID: 4100, Start: 7, RSS: 1, CPU: ms(200)}}
			},
			after: func(f *fakeSource) {
				f.self += ms(400)
				f.procs[1].CPU += ms(600)
			},
			cpu: 50, mem: 2, procs: 2, memSrc: "rss",
		},
		{
			// AC-4: a child that exits mid-window is counted through RUSAGE_CHILDREN.
			name: "exited child counted", cores: 2, window: time.Second,
			before: func(f *fakeSource) { f.procs = []Proc{{PID: 4100, PPID: 1, RSS: 1}} },
			after:  func(f *fakeSource) { f.children += ms(500) },
			cpu:    25, mem: 1, procs: 1, memSrc: "rss",
		},
		{
			// A live child seen last window, then reaped: only its CPU since that window counts.
			name: "reaped child not counted twice", cores: 1, window: time.Second,
			before: func(f *fakeSource) {
				f.procs = []Proc{{PID: 4100, PPID: 1}, {PID: 4101, PPID: 4100, Start: 9, CPU: ms(800)}}
			},
			after: func(f *fakeSource) {
				f.procs = f.procs[:1]
				f.children += ms(900) // its whole life: 800 ms seen already, 100 ms new
			},
			cpu: 10, mem: 0, procs: 1, memSrc: "rss",
		},
		{
			name: "cgroup is exact", cores: 4, window: 2 * time.Second,
			before: func(f *fakeSource) {
				f.procs = []Proc{{PID: 4100, PPID: 1, RSS: 999}}
				f.cg = &Cgroup{CPU: time.Second, Anon: 4096, Procs: 5}
			},
			after: func(f *fakeSource) { f.cg.CPU += 2 * time.Second; f.cg.Anon = 8192 },
			cpu:   25, mem: 8192, procs: 5, memSrc: "cgroup",
		},
		{
			name: "clamped to 100", cores: 1, window: time.Second,
			before: func(f *fakeSource) { f.procs = []Proc{{PID: 4100, PPID: 1}} },
			after:  func(f *fakeSource) { f.self += 3 * time.Second },
			cpu:    100, mem: 0, procs: 1, memSrc: "rss",
		},
		{
			name: "one decimal", cores: 3, window: time.Second,
			before: func(f *fakeSource) { f.procs = []Proc{{PID: 4100, PPID: 1}} },
			after:  func(f *fakeSource) { f.self += ms(100) },
			cpu:    3.3, mem: 0, procs: 1, memSrc: "rss",
		},
		{
			name: "source error is no sample", cores: 1, window: time.Second,
			before: func(f *fakeSource) {}, after: func(f *fakeSource) { f.err = errors.New("boom") },
			wantNull: true,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := &fakeSource{}
			s := &Sampler{Src: f, Root: 4100, Cores: c.cores}
			c.before(f)
			first := s.Sample(t0)
			if first.CPUPct != nil || first.MemBytes != nil || first.Processes != nil {
				t.Fatalf("first sample must be null: %+v", first)
			}
			c.after(f)
			got := s.Sample(t0.Add(c.window))
			if c.wantNull {
				if got.CPUPct != nil || got.MemBytes != nil || got.Processes != nil {
					t.Fatalf("want null: %+v", got)
				}
				return
			}
			if got.CPUPct == nil || *got.CPUPct != c.cpu || got.MemBytes == nil || *got.MemBytes != c.mem ||
				got.Processes == nil || *got.Processes != c.procs || got.MemSource != c.memSrc {
				t.Fatalf("got cpu=%v mem=%v procs=%v src=%q, want %v %v %v %q", deref(got.CPUPct), deref(got.MemBytes), deref(got.Processes), got.MemSource, c.cpu, c.mem, c.procs, c.memSrc)
			}
		})
	}
}

// step is one scripted sample: the source as it reads at t0+at, and the CPU share expected over
// the window ending there (nil for the first sample).
type step struct {
	at       time.Duration
	self     time.Duration
	children time.Duration
	procs    []Proc
	cpu      *float64
}

func pct(v float64) *float64 { return &v }

func runSteps(t *testing.T, cores int, steps []step) {
	t.Helper()
	f := &fakeSource{}
	s := &Sampler{Src: f, Root: 4100, Cores: cores}
	for i, st := range steps {
		f.self, f.children, f.procs = st.self, st.children, st.procs
		got := s.Sample(t0.Add(st.at))
		if st.cpu == nil {
			continue
		}
		if got.CPUPct == nil || *got.CPUPct != *st.cpu {
			t.Fatalf("step %d: cpu_pct = %v, want %v", i, deref(got.CPUPct), *st.cpu)
		}
	}
}

// Q-3 (a): a worker (direct child, reaped by the daemon) is killed with its process group; its
// children die unreaped. Their past, taken out of the daemon's children figure, never goes below
// 0 there, and the live processes' use still reads exactly.
func TestSamplerKilledSubtreeNotSubtracted(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 1, []step{
		{at: 0, self: ms(1000), children: 0, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, CPU: ms(200), Age: time.Minute},  // worker
			{PID: 4102, PPID: 4101, Start: 11, CPU: ms(3000), Age: time.Minute}, // harness
			{PID: 4103, PPID: 4102, Start: 12, CPU: ms(1000), Age: time.Minute}, // tool
			{PID: 4104, PPID: 4100, Start: 13, CPU: ms(100), Age: time.Minute},  // another worker
		}},
		// 4101 killed and reaped by the daemon (RUSAGE_CHILDREN gains its 200 ms); 4102 and 4103
		// killed too, reaped elsewhere. Live: daemon +100 ms, 4104 +400 ms.
		{at: time.Second, self: ms(1100), children: ms(200), procs: []Proc{root,
			{PID: 4104, PPID: 4100, Start: 13, CPU: ms(500), Age: time.Minute + time.Second},
		}, cpu: pct(50)},
	})
}

// Q-3 (c): a grandchild reaped by a live worker: the worker's figure (incl. reaped children)
// jumps by the grandchild's whole life; counted once.
func TestSamplerGrandchildReapedByLiveWorkerCountedOnce(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 1, []step{
		{at: 0, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, CPU: ms(1000), Age: time.Minute},
			{PID: 4102, PPID: 4101, Start: 11, CPU: ms(600), Age: time.Minute},
		}},
		// worker +100 ms of its own; 4102 ran 100 ms more, exited and was reaped: worker += 700 ms.
		{at: time.Second, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, CPU: ms(1800), Age: time.Minute + time.Second},
		}, cpu: pct(20)},
	})
}

// Q-3 (d): a reused pid (same pid, new start time) is a new process: no negative delta against
// the dead one's time.
func TestSamplerPIDReuseIsNewProcess(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 1, []step{
		{at: 0, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, Age: time.Minute},
			{PID: 4103, PPID: 4101, Start: 11, Age: time.Minute},
			{PID: 4102, PPID: 4103, Start: 12, CPU: ms(800), Age: time.Minute},
		}},
		// 4103 and its child 4102 were killed (4103 reaped by 4101, which gains nothing: 4103 never
		// reaped 4102). A new process got pid 4102 under 4101 and used 100 ms.
		{at: time.Second, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, Age: time.Minute + time.Second},
			{PID: 4102, PPID: 4101, Start: 150, CPU: ms(100), Age: ms(500)},
		}, cpu: pct(10)},
	})
}

// A worker's whole chain exits normally in one window: the harness (60 s seen already) is reaped
// by its shell, the shell by the daemon, so RUSAGE_CHILDREN re-reports the harness's past. Only
// the window's 110 ms counts, not the harness's whole life again.
func TestSamplerChainReapedInOneWindowCountedOnce(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 16, []step{
		{at: 0, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, CPU: ms(10), Age: time.Hour},           // sh -c
			{PID: 4102, PPID: 4101, Start: 11, CPU: 60 * time.Second, Age: time.Hour}, // harness
			{PID: 4103, PPID: 4102, Start: 12, CPU: 4 * time.Second, Age: time.Hour},  // tool
		}},
		// tool +40 ms reaped by the harness, harness +60 ms reaped by sh, sh +10 ms reaped by the
		// daemon: RUSAGE_CHILDREN grows by sh's whole figure.
		{at: 5 * time.Second, children: 64*time.Second + ms(10+110), procs: []Proc{root}, cpu: pct(0.1)},
	})
}

// The same with a live worker as the reaper: its figure grows by the gone chain's whole life.
func TestSamplerChainReapedByLiveWorkerCountedOnce(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 1, []step{
		{at: 0, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, CPU: ms(1000), Age: time.Hour},
			{PID: 4102, PPID: 4101, Start: 11, CPU: ms(500), Age: time.Hour},
			{PID: 4103, PPID: 4102, Start: 12, CPU: ms(2000), Age: time.Hour},
		}},
		// 4103 +100 ms reaped by 4102; 4102 +100 ms reaped by 4101; 4101 +100 ms of its own.
		{at: time.Second, procs: []Proc{root,
			{PID: 4101, PPID: 4100, Start: 10, CPU: ms(1000 + 100 + 600 + 2100), Age: time.Hour},
		}, cpu: pct(30)},
	})
}

// A process first seen now that had started before the previous sample (a pid the previous read
// missed) contributes nothing this window, then its deltas count.
func TestSamplerMissedOldProcessCountsFromNextWindow(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 1, []step{
		{at: 0, procs: []Proc{root}},
		{at: 5 * time.Second, procs: []Proc{root,
			{PID: 4105, PPID: 4100, Start: 20, CPU: 60 * time.Second, Age: time.Hour},
		}, cpu: pct(0)},
		{at: 10 * time.Second, procs: []Proc{root,
			{PID: 4105, PPID: 4100, Start: 20, CPU: 60*time.Second + ms(500), Age: time.Hour + 5*time.Second},
		}, cpu: pct(10)},
	})
}

// A process born in the window counts its whole CPU time.
func TestSamplerNewProcessCountsWholeTime(t *testing.T) {
	root := Proc{PID: 4100, PPID: 1, Start: 1}
	runSteps(t, 2, []step{
		{at: 0, procs: []Proc{root}},
		{at: time.Second, procs: []Proc{root,
			{PID: 4106, PPID: 4100, Start: 90, CPU: ms(300), Age: ms(400)},
			{PID: 4107, PPID: 4106, Start: 91, CPU: ms(100), Age: ms(300)},
		}, cpu: pct(20)},
	})
}

func deref[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

// fakeClock drives Runner.Step; walks counts DirSize calls.
func TestRunnerWritesAtomicallyAndWalksAtMostEveryMinute(t *testing.T) {
	dir := t.TempDir()
	ws := filepath.Join(dir, ".worktrees")
	if err := os.MkdirAll(filepath.Join(ws, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(ws, "a", "f"), make([]byte, 1000), 0o644)
	walks := 0
	orig := DirSize
	DirSize = func(d string) (int64, bool) { walks++; return orig(d) }
	t.Cleanup(func() { DirSize = orig })
	path := filepath.Join(dir, "locks", "daemon.resources.json")
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	f := &fakeSource{procs: []Proc{{PID: 4100, PPID: 1, RSS: 10}}}
	r := &Runner{Path: path, Workspaces: func() string { return ws }, Sampler: &Sampler{Src: f, Root: 4100, Cores: 1}, WalkEvery: time.Minute}
	for i := 0; i <= 24; i++ { // two minutes of 5 s steps
		if err := r.Step(t0.Add(time.Duration(i) * 5 * time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	if walks != 3 { // t=0, 60, 120
		t.Fatalf("walks = %d, want 3", walks)
	}
	got, ok := Read(path)
	if !ok || got.WorkspacesBytes == nil || *got.WorkspacesBytes != 1000 || got.Processes == nil || *got.Processes != 1 ||
		!got.SampledAt.Equal(t0.Add(120*time.Second)) || got.WorkspacesSampledAt == nil || !got.WorkspacesSampledAt.Equal(t0.Add(120*time.Second)) {
		t.Fatalf("file: %+v ok=%v", got, ok)
	}
	ents, _ := os.ReadDir(filepath.Dir(path))
	if len(ents) != 1 {
		t.Fatalf("temp files left behind: %v", ents)
	}
}

func TestRunnerFolderOrAbsentWorkspacesIsNull(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "daemon.resources.json")
	for _, ws := range []string{"", filepath.Join(dir, "missing")} {
		r := &Runner{Path: path, Workspaces: func() string { return ws }, Sampler: &Sampler{Src: &fakeSource{}, Root: 1, Cores: 1}, WalkEvery: time.Minute}
		if err := r.Step(t0); err != nil {
			t.Fatal(err)
		}
		got, ok := Read(path)
		if !ok || got.WorkspacesBytes != nil || got.WorkspacesSampledAt != nil {
			t.Fatalf("ws %q: %+v", ws, got)
		}
	}
}

func TestDirSizeIsApparentSize(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "x", "y"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "x", "a"), make([]byte, 300), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "x", "y", "b"), make([]byte, 700), 0o644)
	_ = os.Symlink("/nonexistent-target-xyz", filepath.Join(dir, "x", "l"))
	n, ok := dirSize(dir)
	if !ok || n != 1000+int64(len("/nonexistent-target-xyz")) {
		t.Fatalf("%d %v", n, ok)
	}
	if _, ok := dirSize(filepath.Join(dir, "nope")); ok {
		t.Fatal("absent dir must be not ok")
	}
}

// A file with several names (a hard link, e.g. cargo's target/release binary) is one file on disk:
// counted once, as `du --apparent-size` does.
func TestDirSizeCountsHardLinksOnce(t *testing.T) {
	if !inodeSupported {
		t.Skip("no inode identity on this platform")
	}
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "a", "b"), 0o755)
	if err := os.WriteFile(filepath.Join(dir, "a", "bin"), make([]byte, 5000), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(dir, "a", "bin"), filepath.Join(dir, "a", "b", "bin-copy")); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "a", "other"), make([]byte, 200), 0o644)
	n, ok := dirSize(dir)
	if !ok || n != 5200 {
		t.Fatalf("dirSize = %d %v, want 5200 (hard-linked 5000 B file counted once)", n, ok)
	}
}

// A slow workspace walk must not skew CPU: the source is read at the time the sample is stamped
// with. clock is the true time; a child burns exactly one core, so every window reads 100% of 1 core.
func TestRunnerSlowWalkDoesNotSkewCPU(t *testing.T) {
	dir := t.TempDir()
	clock := t0
	f := &fakeSource{procs: []Proc{{PID: 4100, PPID: 1}, {PID: 4101, PPID: 4100}}}
	burn := func() { f.procs[1].CPU = clock.Sub(t0) }
	orig := DirSize
	DirSize = func(string) (int64, bool) { clock = clock.Add(4 * time.Second); return 1, true } // a 4 s walk
	t.Cleanup(func() { DirSize = orig })
	src := &clockSource{f: f, burn: burn}
	r := &Runner{Path: filepath.Join(dir, FileName), Workspaces: func() string { return dir }, Sampler: &Sampler{Src: src, Root: 4100, Cores: 1}, WalkEvery: 10 * time.Second}
	for i := 0; i < 8; i++ { // Run: Step(time.Now()), then wait 5 s
		if err := r.Step(clock); err != nil {
			t.Fatal(err)
		}
		got, _ := Read(r.Path)
		if i > 0 && (got.CPUPct == nil || *got.CPUPct != 100) {
			t.Fatalf("step %d: cpu_pct = %v, want 100 (one core busy on a 1-core machine)", i, deref(got.CPUPct))
		}
		clock = clock.Add(5 * time.Second)
	}
}

type clockSource struct {
	f    *fakeSource
	burn func()
}

func (c *clockSource) Rusage() (time.Duration, time.Duration, error) { c.burn(); return c.f.Rusage() }
func (c *clockSource) Procs(r int) ([]Proc, error)                   { c.burn(); return c.f.Procs(r) }
func (c *clockSource) Cgroup() (Cgroup, bool)                        { return c.f.Cgroup() }
