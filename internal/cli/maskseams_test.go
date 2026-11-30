package cli

import (
	"fmt"
	"go/ast"
	"go/parser"
	gotoken "go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// maskSeams are the reviewed places that may start worker or gate processes (worker.Run,
// gate.Run): each applies the credential mask when sandbox.mask_credentials is on. File (slash
// path from the repo root) → enclosing functions.
var maskSeams = map[string][]string{
	"internal/cli/next.go":             {"spawn"},
	"internal/cli/routineprecheck.go":  {"execPrecheck"},           // runPrecheck passes it MaskPrefix's result
	"internal/cli/worktree_hydrate.go": {"runWorktreeSetup"},       // daemon.produce passes it MaskPrefix's result
	"internal/cli/work.go":             {"Verify", "verifyFolder"}, // verifyFolder gets Verify's prefix
	"internal/cli/improvecmd.go":       {"shadowSide"},
	"internal/cli/interviewrun.go":     {"runAgentOnce"},
	"internal/gate/gate.go":            {"<package scope>"}, // runWorker = worker.Run; Run applies Spec.Prefix
	"internal/cli/diagnostics.go":      {"<package scope>"}, // diagCgroupProbe: `true` in a throwaway scope, empty env, no credentials reachable
}

type seamSite struct{ file, fn, ref, pos string }

// processSeams lists every reference to worker.Run or gate.Run (calls and function values, under
// any import name) in the non-test .go files below root/dirs.
func processSeams(root string, dirs ...string) ([]seamSite, error) {
	mod, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		return nil, err
	}
	m := regexp.MustCompile(`(?m)^module\s+(\S+)`).FindSubmatch(mod)
	if m == nil {
		return nil, fmt.Errorf("no module line in go.mod")
	}
	pkgs := map[string]string{string(m[1]) + "/internal/worker": "worker", string(m[1]) + "/internal/gate": "gate"}
	var out []seamSite
	for _, d := range dirs {
		err := filepath.WalkDir(filepath.Join(root, d), func(p string, e fs.DirEntry, err error) error {
			if err != nil || e.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
				return err
			}
			rel, _ := filepath.Rel(root, p)
			fset := gotoken.NewFileSet()
			f, err := parser.ParseFile(fset, p, nil, 0)
			if err != nil {
				return err
			}
			local := map[string]string{} // import name in this file → worker|gate
			for _, imp := range f.Imports {
				path, _ := strconv.Unquote(imp.Path.Value)
				if pkg, ok := pkgs[path]; ok {
					name := pkg
					if imp.Name != nil {
						name = imp.Name.Name
					}
					local[name] = pkg
				}
			}
			for _, decl := range f.Decls {
				fn := "<package scope>"
				if fd, ok := decl.(*ast.FuncDecl); ok {
					fn = fd.Name.Name
				}
				ast.Inspect(decl, func(n ast.Node) bool {
					sel, ok := n.(*ast.SelectorExpr)
					if !ok || sel.Sel.Name != "Run" {
						return true
					}
					if id, ok := sel.X.(*ast.Ident); ok && local[id.Name] != "" {
						out = append(out, seamSite{file: filepath.ToSlash(rel), fn: fn, ref: local[id.Name] + ".Run", pos: fset.Position(sel.Pos()).String()})
					}
					return true
				})
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// TestMaskSeamGuard: worker and gate processes start only at the reviewed seams, and each seam's
// file refers to the mask, so a new process seam cannot skip sandbox.mask_credentials unnoticed.
func TestMaskSeamGuard(t *testing.T) {
	root := filepath.Join("..", "..")
	sites, err := processSeams(root, "internal", "cmd")
	if err != nil {
		t.Fatal(err)
	}
	used := map[string]bool{}
	for _, s := range sites {
		if !slices.Contains(maskSeams[s.file], s.fn) {
			t.Errorf("%s: %s in %s is not a reviewed process seam; start the process with worker.MaskPrefix()'s prefix when sandbox.mask_credentials is on, then add it to maskSeams", s.pos, s.ref, s.fn)
		}
		used[s.file+":"+s.fn] = true
	}
	for file, fns := range maskSeams {
		for _, fn := range fns {
			if !used[file+":"+fn] {
				t.Errorf("maskSeams lists %s:%s but it starts no worker or gate process; drop the entry", file, fn)
			}
		}
		b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(file)))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), "MaskPrefix") && !strings.Contains(string(b), "Prefix:") {
			t.Errorf("%s starts processes but never refers to MaskPrefix or Prefix:", file)
		}
	}
	if len(sites) < len(maskSeams) {
		t.Fatalf("scanner found %d sites: %+v", len(sites), sites)
	}
}

// The scanner sees aliased imports, function values and package-level references, and ignores
// tests and other packages' Run.
func TestMaskSeamScannerFindsHiddenSites(t *testing.T) {
	root := t.TempDir()
	write := func(rel, body string) {
		t.Helper()
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/m\n")
	write("internal/x/x.go", `package x
import (
	w "example.com/m/internal/worker"
	"example.com/m/internal/gate"
	other "example.com/m/internal/other"
)
var runner = w.Run
func Start() { _, _ = gate.Run(nil, gate.Spec{}); other.Run() }
`)
	write("cmd/y/y.go", "package main\nimport \"example.com/m/internal/worker\"\nfunc main() { worker.Run(nil, worker.Spec{}) }\n")
	write("internal/x/x_test.go", "package x\nimport \"example.com/m/internal/worker\"\nfunc T() { worker.Run(nil, worker.Spec{}) }\n")
	sites, err := processSeams(root, "internal", "cmd")
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, s := range sites {
		got = append(got, s.file+":"+s.fn+":"+s.ref)
	}
	slices.Sort(got)
	want := []string{"cmd/y/y.go:main:worker.Run", "internal/x/x.go:<package scope>:worker.Run", "internal/x/x.go:Start:gate.Run"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q want %q", got, want)
	}
}
