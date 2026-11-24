package cli

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// engineBuilt matches Go source that builds a policy engine value.
var engineBuilt = regexp.MustCompile(`policy\.Engine\s*\{|new\(\s*policy\.Engine\s*\)`)

// Every non-test policy engine comes from policyFor, so no effect path skips the applied floors.
func TestPolicyEngineBuiltOnlyByPolicyFor(t *testing.T) {
	for src, want := range map[string]bool{"pol := &policy.Engine{}": true, "p := policy.Engine {}": true,
		"e := new(policy.Engine)": true, "func f(p *policy.Engine) {}": false, "var e *policy.Engine": false} {
		if engineBuilt.MatchString(src) != want {
			t.Fatalf("matcher on %q: want %v", src, want)
		}
	}
	root := filepath.Join("..", "..")
	files, allowed := 0, false
	for _, dir := range []string{"internal", "cmd"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
				return err
			}
			files++
			b, err := os.ReadFile(p)
			if err != nil || !engineBuilt.Match(b) {
				return err
			}
			rel, _ := filepath.Rel(root, p)
			switch rel = filepath.ToSlash(rel); {
			case rel == "internal/cli/policyfor.go":
				allowed = true
			case strings.HasPrefix(rel, "internal/policy/"):
			default:
				t.Errorf("%s builds a policy.Engine; use policyFor (internal/cli/policyfor.go) so the applied effect floors apply", rel)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if files < 100 || !allowed {
		t.Fatalf("scanned %d files, policyfor.go seen: %v", files, allowed)
	}
}

func TestKindFloors(t *testing.T) {
	if m := kindFloors(nil); m == nil || len(m) != 0 {
		t.Fatalf("%v", m)
	}
	c := &config.Config{Effects: map[string]config.EffectCfg{
		"git.merge_pr": {Enabled: true, Tier: "REVIEWED", SelfApprove: "false"},
		"gh.pr_create": {Enabled: true},
	}}
	m := kindFloors(c)
	if len(m) != 2 || m["git.merge_pr"] != (policy.KindFloor{Tier: "REVIEWED", SelfApprove: "false"}) || m["gh.pr_create"] != (policy.KindFloor{}) {
		t.Fatalf("%v", m)
	}
	r := policyFor(c).Requirement(policy.Proposal{Kind: "git.merge_pr", Rev: policy.Reversible, Tier: "AUTO"})
	if !r.Yes || !r.HumanOnly {
		t.Fatalf("policyFor ignores the applied floor: %+v", r)
	}
}
