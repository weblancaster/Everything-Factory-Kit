package gate

import (
	"context"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// recorder swaps runWorker for a fake that records every Spec and answers by command text.
func recorder(t *testing.T, oomOn string) *[]worker.Spec {
	t.Helper()
	var mu sync.Mutex
	var specs []worker.Spec
	oldRun, oldNonce := runWorker, nonce
	n := 0
	nonce = func() string { n++; return fmt.Sprintf("n%d", n) }
	runWorker = func(_ context.Context, s worker.Spec) (worker.Result, error) {
		mu.Lock()
		defer mu.Unlock()
		specs = append(specs, s)
		if s.Shell == oomOn {
			return worker.Result{Code: 137, OOM: true}, nil
		}
		return worker.Result{}, nil
	}
	t.Cleanup(func() { runWorker, nonce = oldRun, oldNonce })
	return &specs
}

func scopeSpec(t *testing.T, label string) Spec {
	d := t.TempDir()
	return Spec{Commands: map[string]string{"lint": "L", "test": "T", "build": "B"}, Dir: d, Env: env(), Slots: 1, LockDir: filepath.Join(d, "locks"),
		MemoryMax: 1 << 30, SliceName: "efk-fac.slice", RunID: "r-1", UnitLabel: label}
}

func TestUnitNamesUniqueAcrossGateRuns(t *testing.T) {
	specs := recorder(t, "")
	// The baseline and the task run of one verify share the run id; a second verify repeats both.
	for _, label := range []string{"base", "task", "base", "task"} {
		if _, err := Run(context.Background(), scopeSpec(t, label)); err != nil {
			t.Fatal(err)
		}
	}
	seen := map[string]bool{}
	var names []string
	for _, s := range *specs {
		if s.MemoryMax != 1<<30 || s.SliceName != "efk-fac.slice" {
			t.Fatalf("limits not passed: %+v", s)
		}
		if seen[s.ScopeName] {
			t.Fatalf("duplicate unit %s in %v", s.ScopeName, names)
		}
		seen[s.ScopeName] = true
		names = append(names, s.ScopeName)
	}
	if len(names) != 12 {
		t.Fatal(names)
	}
	// n is the index among the sorted command names: build=0, lint=1, test=2.
	if names[0] != "efk-r-1-base-0-n1" || names[1] != "efk-r-1-base-1-n2" || names[2] != "efk-r-1-base-2-n3" || names[3] != "efk-r-1-task-0-n4" {
		t.Fatalf("%v", names)
	}
}

func TestUnitNamesDistinctEvenWithFixedNonce(t *testing.T) {
	specs := recorder(t, "")
	nonce = func() string { return "cafe0000" }
	for _, label := range []string{"base", "task", "folder", "shadow-A", "shadow-B"} {
		if _, err := Run(context.Background(), scopeSpec(t, label)); err != nil {
			t.Fatal(err)
		}
	}
	var names []string
	for _, s := range *specs {
		names = append(names, s.ScopeName)
	}
	sort.Strings(names)
	for i := 1; i < len(names); i++ {
		if names[i] == names[i-1] {
			t.Fatalf("duplicate %s", names[i])
		}
	}
	if !strings.Contains(strings.Join(names, " "), "efk-r-1-shadow-A-0-cafe0000") {
		t.Fatal(names)
	}
}

func TestNoMemoryMaxNoScope(t *testing.T) {
	specs := recorder(t, "")
	s := scopeSpec(t, "task")
	s.MemoryMax = 0
	if _, err := Run(context.Background(), s); err != nil {
		t.Fatal(err)
	}
	for _, w := range *specs {
		if w.MemoryMax != 0 || w.ScopeName != "" || w.SliceName != "" {
			t.Fatalf("an uncapped gate got a scope: %+v", w)
		}
	}
}

func TestOOMStopsTheRunAndIsReported(t *testing.T) {
	specs := recorder(t, "L") // lint is the second command in sorted order (build, lint, test)
	r, err := Run(context.Background(), scopeSpec(t, "task"))
	if err != nil {
		t.Fatal(err)
	}
	if !r.OOM || r.OK() || strings.Join(r.Failed, ",") != "lint" || r.Codes["lint"] != 137 {
		t.Fatalf("%+v", r)
	}
	if len(*specs) != 2 {
		t.Fatalf("gates after the OOM still ran: %d", len(*specs))
	}
}
