package cli

import (
	"strings"
	"testing"
)

// The armor lines the stripper accepts (since #552): PRIVATE or, from PGP 2.x, SECRET; any letter
// case; runs of spaces between the words and before the closing dashes. The PR body strips with the
// same function, and docs/reference.md's release row says so. Each spelling, in What and in a Not
// tested item, leaves one marker and no key line, and two keys run together are both stripped.
//
// The keys are synthetic, as in prbody_keys_test.go (whose helpers these tests use).
func TestPRBodyStripsKeyBlocksInEverySpelling(t *testing.T) {
	low := strings.ToLower
	for _, sp := range []struct{ name, begin, end string }{
		{"PGP 2.x SECRET KEY BLOCK", prKeyArmor(true, "PGP SECRET KEY BLOCK"), prKeyArmor(false, "PGP SECRET KEY BLOCK")},
		{"lower case", low(prKeyArmor(true, "RSA PRIVATE KEY")), low(prKeyArmor(false, "RSA PRIVATE KEY"))},
		{"upper and lower case mixed", prKeyArmor(true, "RSA private key"), low(prKeyArmor(false, "RSA PRIVATE KEY"))},
		{"runs of spaces", prKeyArmor(true, "RSA  PRIVATE   KEY  "), prKeyArmor(false, "RSA  PRIVATE   KEY  ")},
	} {
		key := sp.begin + "\n" + prKeyBody(4) + sp.end
		for _, c := range []struct {
			name, text string
			markers    int
		}{
			{"one key", "Rotated the key.\n" + key + "\nRestarted.", 1},
			{"two keys run together", "Rotated the key.\n" + key + key + "\nRestarted.", 2},
		} {
			kept := "Rotated the key.\n" + prGluedMarkers(c.markers) + "\nRestarted."
			item := "Reported by the worker, not checked by EFK:\n\n- `Rotated the key. " + strings.Join(strings.Fields(prGluedMarkers(c.markers)), " ") + " Restarted.`"
			for _, p := range []struct {
				place string
				in    prBodyInput
				want  string
			}{
				{"What", prBodyInput{Summary: c.text, Why: "w"}, "## What\n\n" + kept + "\n\n## Why\n\nw" + prKeyFoot},
				{"Not tested", prBodyInput{Summary: "s", Why: "w", NotTested: []string{c.text}}, "## What\n\ns\n\n## Why\n\nw\n\n## Not tested\n\n" + item + prKeyFoot},
			} {
				t.Run(sp.name+", "+c.name+" in "+p.place, func(t *testing.T) {
					in := p.in
					in.TaskID, in.SHA = "t1", "abc123"
					got := prBody(in)
					if n := strings.Count(strings.ToLower(got), "synthetickeybody"); n != 0 {
						t.Errorf("%d key body lines left in the body", n)
					}
					if got != p.want {
						t.Errorf("got:\n%s\nwant:\n%s", prKeyShow(got), prKeyShow(p.want))
					}
				})
			}
		}
	}
}
