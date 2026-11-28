package cli

// Two armor lines on one line must not leave the second key in the published PR body (QA551-1).
// A key's END line run into the next key's BEGIN line (or a one-line key followed by a BEGIN)
// matched both of the stripper's expressions, so it took the line for the end of a block and the
// second key's body and END line came through, in What, in Why and in a Not tested or Risks item,
// and through a whole `efk release` with a fake gh. The stripper now reads the last armor line on
// a line as the one that decides whether a block is open after it.
//
// The keys are synthetic, as in prbody_keys_test.go (whose helpers these tests use): base64-looking
// lines of no real key, armor lines built from halves.

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// prGluedShape is a worker text whose keys have armor lines on a shared line, and how many
// [REDACTED PRIVATE KEY] markers the stripper leaves for it: one for each line on which a block
// starts, so two keys that start on one line share a marker.
type prGluedShape struct {
	name, text string
	markers    int
}

func prGluedShapes() []prGluedShape {
	const pgpHeaders = "Version: GnuPG v2\nComment: synthetic test key\n\n"
	rsa := prKeyBlock("RSA PRIVATE KEY", "", 4, "")
	ec := prKeyBlock("EC PRIVATE KEY", "", 4, "")
	ssh := prKeyBlock("OPENSSH PRIVATE KEY", "", 4, "")
	pgp := prKeyBlock("PGP PRIVATE KEY BLOCK", pgpHeaders, 4, "=Ab1C\n")
	oneLine := prKeyArmor(true, "RSA PRIVATE KEY") + "MIIEvQ" + prKeyArmor(false, "RSA PRIVATE KEY")
	return []prGluedShape{
		{"END then BEGIN on one line", rsa + ec, 2},
		{"END, a space, BEGIN", rsa + " " + ec, 2},
		{"three keys, each END run into the next BEGIN", rsa + ec + ssh, 3},
		{"a PGP key run into a PEM key", pgp + rsa, 2},
		{"a one-line key, then a BEGIN", oneLine + ec, 1},
		{"two one-line keys on one line", oneLine + oneLine, 1},
	}
}

// prGluedMarkers is n marker lines, one per line, with no newline after the last.
func prGluedMarkers(n int) string {
	return strings.TrimSuffix(strings.Repeat(prKeyMarker+"\n", n), "\n")
}

// prGluedLeft counts what is left of the synthetic keys in got, as the card measures it: body
// lines, END lines and BEGIN lines.
func prGluedLeft(got string) (body, ends, begins int) {
	return strings.Count(got, "SYNTHETICKEYBODY"), strings.Count(got, "-----EN"+"D"), strings.Count(got, "-----BE"+"GIN")
}

// Each glued shape, in What, in Why and in a Not tested or Risks item, leaves its markers and
// nothing else: no body line, no END line, no armor header. The text around the keys is kept.
func TestPRBodyStripsGluedPrivateKeys(t *testing.T) {
	for _, sh := range prGluedShapes() {
		text := "Rotated the keys.\n" + sh.text + "\nRestarted."
		kept := "Rotated the keys.\n" + prGluedMarkers(sh.markers) + "\nRestarted."
		item := "Reported by the worker, not checked by EFK:\n\n- `Rotated the keys. " + strings.Join(strings.Fields(prGluedMarkers(sh.markers)), " ") + " Restarted.`"
		for _, c := range []struct {
			place string
			in    prBodyInput
			want  string
		}{
			{"What", prBodyInput{Summary: text, Why: "w"}, "## What\n\n" + kept + "\n\n## Why\n\nw" + prKeyFoot},
			{"Why", prBodyInput{Summary: "s", Why: text}, "## What\n\ns\n\n## Why\n\n" + kept + prKeyFoot},
			{"Not tested", prBodyInput{Summary: "s", Why: "w", NotTested: []string{text}}, "## What\n\ns\n\n## Why\n\nw\n\n## Not tested\n\n" + item + prKeyFoot},
			{"Risks", prBodyInput{Summary: "s", Why: "w", Risks: []string{text}}, "## What\n\ns\n\n## Why\n\nw\n\n## Risks\n\n" + item + prKeyFoot},
		} {
			t.Run(sh.name+" in "+c.place, func(t *testing.T) {
				in := c.in
				in.TaskID, in.SHA = "t1", "abc123"
				got := prBody(in)
				if body, ends, begins := prGluedLeft(got); body+ends+begins != 0 {
					t.Errorf("left in the body: %d key body lines, %d END lines, %d BEGIN lines", body, ends, begins)
				}
				prKeyGone(t, got, sh.markers)
				if got != c.want {
					t.Errorf("got:\n%s\nwant:\n%s", prKeyShow(got), prKeyShow(c.want))
				}
			})
		}
	}
}

// A body whose every field holds glued keys keeps all of its sections, in EFK's order: the
// Verification table EFK recorded, What, Why, Not tested, Risks, then the footer.
func TestPRBodyGluedKeysKeepEverySectionInOrder(t *testing.T) {
	sh := prGluedShapes()
	d := &eventlog.RunData{GateNames: []string{"lint", "test"}, GateCodes: map[string]int{"lint": 0, "test": 0}}
	field := func(i int) string { return "Rotated the keys.\n" + sh[i].text + "\nRestarted." }
	got := prBody(prBodyInput{Summary: field(0), Why: field(2), TaskID: "t1", SHA: "abc123", Gates: d,
		NotTested: []string{field(4), field(3)}, Risks: []string{field(1), "slow cache"}})
	markers := sh[0].markers + sh[2].markers + sh[4].markers + sh[3].markers + sh[1].markers
	if body, ends, begins := prGluedLeft(got); body+ends+begins != 0 || strings.Contains(got, "-----") {
		t.Errorf("left in the body: %d key body lines, %d END lines, %d BEGIN lines", body, ends, begins)
	}
	prKeyGone(t, got, markers)
	var heads []string
	for _, l := range strings.Split(got, "\n") {
		if strings.HasPrefix(l, "## ") {
			heads = append(heads, l)
		}
	}
	if want := "## Verification|## What|## Why|## Not tested|## Risks"; strings.Join(heads, "|") != want {
		t.Errorf("sections %q, want %q in:\n%s", heads, want, prKeyShow(got))
	}
	if !strings.HasPrefix(got, "## Verification\n\nVerification recorded by EFK for abc123:") || !strings.HasSuffix(got, prKeyFoot) || !strings.Contains(got, "- `slow cache`") {
		t.Errorf("Verification first, footer last, the other Risks item kept:\n%s", prKeyShow(got))
	}
}

// The whole path through the real release verb: a result.json whose summary and lists hold glued
// keys leaves no key in the body that `gh pr create` is handed (the fake gh records its
// arguments), and every section is there, in order.
func TestReleasePRBodyStripsGluedPrivateKeys(t *testing.T) {
	sh := prGluedShapes()
	res, err := json.Marshal(map[string]any{
		"summary":    "Rotated the keys.\n" + sh[0].text + "\nDone.",
		"branch":     "efk/t1",
		"not_tested": []string{"restart\n" + sh[4].text},
		"risks":      []string{sh[2].text, "slow cache"},
	})
	if err != nil {
		t.Fatal(err)
	}
	branchRelease(t, string(res))
	rec := fakeGHBin(t, createdPR42)
	if c, out, e := run(t, nil, "release", "t1"); c != 0 || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
	args, err := os.ReadFile(rec)
	if err != nil {
		t.Fatal(err)
	}
	got := string(args)
	if body, ends, begins := prGluedLeft(got); body+ends+begins != 0 || strings.Contains(got, "-----") {
		t.Errorf("left in the gh arguments: %d key body lines, %d END lines, %d BEGIN lines", body, ends, begins)
	}
	prKeyGone(t, got, sh[0].markers+sh[4].markers+sh[2].markers)
	at := -1
	for _, h := range []string{"--body\n## Verification\n", "\n## What\n\nRotated the keys.\n" + prGluedMarkers(2) + "\nDone.\n", "\n## Why\n", "\n## Not tested\n\nReported by the worker, not checked by EFK:\n\n- `restart " + prKeyMarker + "`\n",
		"\n## Risks\n\nReported by the worker, not checked by EFK:\n\n- `" + strings.Join(strings.Fields(prGluedMarkers(3)), " ") + "`\n- `slow cache`\n", "\n---\nOpened by EFK for task t1"} {
		i := strings.Index(got, h)
		if i <= at {
			t.Errorf("gh arguments lack %q after offset %d:\n%s", prKeyShow(h), at, prKeyShow(got))
			break
		}
		at = i
	}
}
