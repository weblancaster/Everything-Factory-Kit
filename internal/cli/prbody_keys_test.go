package cli

// A multi-line private key in the worker's text must not reach the published PR body (QA544-2,
// issue #547). worker.Redact works one line at a time, so it caught only a key's BEGIN line: the
// body lines and the END line stayed in the body that EFK sends to GitHub. Every field the worker
// writes (What, Why, each Not tested and Risks item) now goes through worker.StripPrivateKeys,
// the stripper the retry capsule's log tail uses, before anything else touches it.
//
// The keys here are synthetic: base64-looking lines that belong to no real key. The armor lines
// are built from halves, so no whole armor line sits in this file. A failing test shows the body
// with its dashes turned into tildes (prKeyShow), so the report holds no armor line either.

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

const prKeyMarker = "[REDACTED PRIVATE KEY]"

// prKeyFoot is the EFK footer of a body for task t1 at sha abc123.
const prKeyFoot = "\n\n---\nOpened by EFK for task t1 (verified abc123)."

// prKeyArmor is the BEGIN or END line of a block with the given label ("PRIVATE KEY",
// "PGP PRIVATE KEY BLOCK", "CERTIFICATE", ...).
func prKeyArmor(begin bool, label string) string {
	w := "-----BE" + "GIN "
	if !begin {
		w = "-----EN" + "D "
	}
	return w + label + "-----"
}

// prKeyBody is n lines of synthetic base64, 64 characters each, every one opening with
// SYNTHETICKEYBODY so a test can see that none of them is left.
func prKeyBody(n int) string {
	var sb strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&sb, "SYNTHETICKEYBODY%02d%s\n", i%100, "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[:46])
	}
	return sb.String()
}

// prKeyBlock is a whole block: its BEGIN line, the headers (as given: they end in a blank line),
// n body lines, the tail (a PGP checksum line, say) and its END line. No newline follows the END
// line.
func prKeyBlock(label, headers string, n int, tail string) string {
	return prKeyArmor(true, label) + "\n" + headers + prKeyBody(n) + tail + prKeyArmor(false, label)
}

// prKeyShow is s with its dashes turned into tildes, for a failure message.
func prKeyShow(s string) string { return strings.ReplaceAll(s, "-----", "~~~~~") }

// prKeyShape is one kind of private key the card names.
type prKeyShape struct{ name, text string }

// prKeyShapes are the key shapes a worker can paste: PEM (PKCS#8, and the kinds with an algorithm
// word), OpenSSH, a PEM key encrypted with Proc-Type and DEK-Info headers, and a PGP armored key
// with its armor headers and checksum line.
func prKeyShapes() []prKeyShape {
	const encrypted = "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0123456789ABCDEF0123456789ABCDEF\n\n"
	const pgp = "Version: GnuPG v2\nComment: synthetic test key\n\n"
	return []prKeyShape{
		{"PKCS8", prKeyBlock("PRIVATE KEY", "", 4, "")},
		{"RSA", prKeyBlock("RSA PRIVATE KEY", "", 4, "")},
		{"EC", prKeyBlock("EC PRIVATE KEY", "", 4, "")},
		{"OpenSSH", prKeyBlock("OPENSSH PRIVATE KEY", "", 4, "")},
		{"encrypted PKCS8", prKeyBlock("ENCRYPTED PRIVATE KEY", "", 4, "")},
		{"encrypted PEM with Proc-Type and DEK-Info", prKeyBlock("RSA PRIVATE KEY", encrypted, 4, "")},
		{"PGP", prKeyBlock("PGP PRIVATE KEY BLOCK", pgp, 4, "=Ab1C\n")},
	}
}

// prKeyGone fails when any part of a synthetic key is still in got: a body line, the END line, a
// BEGIN line that only Redact reached (it leaves "[REDACTED]"), a header, or the checksum line. It
// also wants exactly blocks markers and no other "PRIVATE KEY" text (an armor line, a label).
func prKeyGone(t *testing.T, got string, blocks int) {
	t.Helper()
	var left []string
	for _, s := range []string{"SYNTHETICKEYBODY", "-----EN" + "D", "-----BE" + "GIN", "[REDACTED]", "Proc-Type", "DEK-Info", "Version: GnuPG", "Comment: synthetic", "=Ab1C"} {
		if strings.Contains(got, s) {
			left = append(left, s)
		}
	}
	if len(left) > 0 {
		t.Errorf("survives in the body: %q", left)
	}
	if n := strings.Count(got, prKeyMarker); n != blocks {
		t.Errorf("%d %s markers, want %d", n, prKeyMarker, blocks)
	}
	if n := strings.Count(got, "PRIVATE KEY"); n != blocks {
		t.Errorf("%d PRIVATE KEY texts, want %d (the markers)", n, blocks)
	}
}

// Each key shape, in What, in Why and in a Not tested or Risks item, leaves one marker in the body
// and nothing else: no body line, no END line, no armor header. The text around the key is kept
// (the strip runs before Redact, which would turn the BEGIN line into "[REDACTED]" and leave the
// stripper an END line with no BEGIN, so it would take everything before it).
func TestPRBodyStripsPrivateKeyBlocks(t *testing.T) {
	const item = "Reported by the worker, not checked by EFK:\n\n- `Rotated the key. " + prKeyMarker + " Restarted.`"
	for _, sh := range prKeyShapes() {
		text := "Rotated the key.\n" + sh.text + "\nRestarted."
		kept := "Rotated the key.\n" + prKeyMarker + "\nRestarted."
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
				prKeyGone(t, got, 1)
				if got != c.want {
					t.Errorf("got:\n%s\nwant:\n%s", prKeyShow(got), prKeyShow(c.want))
				}
			})
		}
	}
}

// Every block is one marker, wherever it sits and however many there are: three in one field, two
// glued together, and one in each of What, Why and both lists of the same body.
func TestPRBodyOneMarkerPerPrivateKeyBlock(t *testing.T) {
	shapes := prKeyShapes()
	pkcs8, openssh, encrypted, pgp := shapes[0].text, shapes[3].text, shapes[5].text, shapes[6].text
	m := prKeyMarker
	for _, c := range []struct{ name, in, want string }{
		{"three blocks with text between", "a\n" + pkcs8 + "\nb\n" + pgp + "\nc\n" + encrypted + "\nd", "a\n" + m + "\nb\n" + m + "\nc\n" + m + "\nd"},
		{"two blocks, an END line then a BEGIN line", pkcs8 + "\n" + pgp, m + "\n" + m},
		{"the block is the whole field", pgp, m},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := markdownBlock(c.in, maxBodySummary)
			prKeyGone(t, got, strings.Count(c.want, m))
			if got != c.want {
				t.Errorf("got %q\nwant %q", prKeyShow(got), prKeyShow(c.want))
			}
		})
	}
	body := prBody(prBodyInput{Summary: "a\n" + pkcs8, Why: "b\n" + pgp, TaskID: "t1", SHA: "abc123",
		NotTested: []string{"c\n" + encrypted, "d"}, Risks: []string{openssh}})
	prKeyGone(t, body, 4)
	for _, want := range []string{
		"## What\n\na\n" + m + "\n\n## Why\n\nb\n" + m + "\n\n## Not tested\n\n",
		"- `c " + m + "`\n- `d`\n\n## Risks\n\nReported by the worker, not checked by EFK:\n\n- `" + m + "`\n\n---\n",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("body lacks %q:\n%s", prKeyShow(want), prKeyShow(body))
		}
	}
}

// The edges of a block, as the stripper reads them (the rules LogTail has): a key with no END line
// is stripped to the end of the field, one with no BEGIN line from its start, a key flattened onto
// one line (a JSON string with \n escapes) is one marker, CRLF line endings do not hide a key, and
// a key inside a code fence leaves the fence balanced.
func TestPRBodyPrivateKeyEdges(t *testing.T) {
	begin, end, body := prKeyArmor(true, "PRIVATE KEY"), prKeyArmor(false, "PRIVATE KEY"), prKeyBody(3)
	key := begin + "\n" + body + end
	indented := "  " + begin + "\n  " + strings.ReplaceAll(strings.TrimSuffix(body, "\n"), "\n", "\n  ") + "\n  " + end
	m := prKeyMarker
	for _, c := range []struct{ name, in, want string }{
		{"no END line: to the end of the text", "Did X.\n" + begin + "\n" + body + "after", "Did X.\n" + m},
		{"no BEGIN line: from the start of the text", "before\n" + body + end + "\nafter", m + "\nafter"},
		{"flattened onto one line", "a\n{\"k\":\"" + begin + "\\nMIIEvQ\\n" + end + "\\n\"}\nafter", "a\n" + m + "\nafter"},
		{"CRLF line endings", "a\r\n" + strings.ReplaceAll(key, "\n", "\r\n") + "\r\nb", "a\n" + m + "\nb"},
		{"indented in a list item", "- item\n" + indented + "\n- next", "- item\n" + m + "\n- next"},
		{"inside a code fence", "```\n" + key + "\n```\nafter", "```\n" + m + "\n```\nafter"},
		{"a fence the key swallows is still closed", "```\n" + begin + "\n" + body, "```\n" + m + "\n```"},
		{"a key and nothing else", key, m},
		{"blank lines around the key", "\n\n" + key + "\n\n", m},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := markdownBlock(c.in, maxBodySummary)
			prKeyGone(t, got, 1)
			if got != c.want {
				t.Errorf("got %q\nwant %q", prKeyShow(got), prKeyShow(c.want))
			}
		})
	}
}

// The stripper reads lines, not sentences, and fails closed. An armor line quoted in prose is a
// BEGIN or END line to it: the line goes whole, and with a BEGIN the rest of the text goes too, with
// an END the text before it (a window that starts inside a key). A text whose line ends are lone
// CRs has no line for it to read: it is one line, and a key in it takes all of it. A summary about
// key handling should not quote an armor line. What never happens is that key text is left.
func TestPRBodyArmorLinesQuotedInProseFailClosed(t *testing.T) {
	begin, end := prKeyArmor(true, "PRIVATE KEY"), prKeyArmor(false, "PRIVATE KEY")
	key := begin + "\n" + prKeyBody(3) + end
	m := prKeyMarker
	for _, c := range []struct{ name, in, want string }{
		{"a BEGIN line in a sentence: the rest of the text goes", "Intro.\nThe scan looks for " + begin + " in logs.\nMore text.", "Intro.\n" + m},
		{"an END line in a sentence: the text before it goes", "Intro.\nThe scan stops at " + end + ".\nMore text.", m + "\nMore text."},
		{"both in one sentence: that line goes, the rest stays", "Intro.\nThe scan reads " + begin + " to " + end + ".\nMore text.", "Intro.\n" + m + "\nMore text."},
		{"lone CR line ends: one line, all of it goes", "a\r" + strings.ReplaceAll(key, "\n", "\r") + "\rb", m},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := markdownBlock(c.in, maxBodySummary)
			prKeyGone(t, got, 1)
			if got != c.want {
				t.Errorf("got %q\nwant %q", prKeyShow(got), prKeyShow(c.want))
			}
			item := plainItem(c.in, maxBodyItem)
			prKeyGone(t, item, 1)
		})
	}
}

// A Why is the first paragraph of a task description. The blank line a PGP key has after its armor
// headers ends that paragraph, so what Why holds of a pasted PGP key is its BEGIN line and its
// headers, with no END line: they go, to the end of the paragraph.
func TestPRBodyWhyHoldingTheStartOfAPGPKey(t *testing.T) {
	desc := "Rotate the signing key.\n" + prKeyArmor(true, "PGP PRIVATE KEY BLOCK") + "\nVersion: GnuPG v2\n\n" + prKeyBody(3) + prKeyArmor(false, "PGP PRIVATE KEY BLOCK")
	got := prBody(prBodyInput{Summary: "s", Why: firstParagraph(desc), TaskID: "t1", SHA: "abc123"})
	if want := "## What\n\ns\n\n## Why\n\nRotate the signing key.\n" + prKeyMarker + prKeyFoot; got != want {
		t.Errorf("got:\n%s\nwant:\n%s", prKeyShow(got), prKeyShow(want))
	}
	prKeyGone(t, got, 1)
}

// The strip comes before the caps. A key longer than a field's cap is one marker, and the text
// behind it is kept: cut first, the cap would end inside the key (a Not tested item is cut at 300
// bytes, less than five body lines) and the text behind it would be gone.
func TestPRBodyStripsKeysBeforeTheCaps(t *testing.T) {
	key := prKeyBlock("PRIVATE KEY", "", 1000, "") // about 65 KB: over What's 30 000 and Why's 8 000
	text := "head\n" + key + "\ntail"
	kept := "head\n" + prKeyMarker + "\ntail"
	got := prBody(prBodyInput{Summary: text, Why: text, TaskID: "t1", SHA: "abc123", NotTested: []string{text}})
	prKeyGone(t, got, 3)
	if want := "## What\n\n" + kept + "\n\n## Why\n\n" + kept + "\n\n## Not tested\n\nReported by the worker, not checked by EFK:\n\n- `head " + prKeyMarker + " tail`" + prKeyFoot; got != want {
		t.Errorf("got:\n%s\nwant:\n%s", prKeyShow(got), prKeyShow(want))
	}
}

// A public key and a certificate are no private key. They stay as they were: Redact still replaces
// the BEGIN line (and only that line) with [REDACTED], and the body lines and the END line stay.
func TestPRBodyLeavesPublicKeysAndCertificatesAlone(t *testing.T) {
	for _, c := range []struct{ name, label, headers, tail string }{
		{"PGP public key block", "PGP PUBLIC KEY BLOCK", "Version: GnuPG v2\n\n", "=Ab1C\n"},
		{"certificate", "CERTIFICATE", "", ""},
		{"public key", "PUBLIC KEY", "", ""},
	} {
		text := "Did X.\n" + prKeyBlock(c.label, c.headers, 2, c.tail) + "\nDone."
		after := c.headers + prKeyBody(2) + c.tail + prKeyArmor(false, c.label)
		for _, p := range []struct {
			place string
			in    prBodyInput
			want  string
		}{
			{"What", prBodyInput{Summary: text, Why: "w"}, "## What\n\nDid X.\n[REDACTED]\n" + after + "\nDone.\n\n## Why\n\nw" + prKeyFoot},
			{"Why", prBodyInput{Summary: "s", Why: text}, "## What\n\ns\n\n## Why\n\nDid X.\n[REDACTED]\n" + after + "\nDone." + prKeyFoot},
			{"Risks", prBodyInput{Summary: "s", Why: "w", Risks: []string{text}}, "## What\n\ns\n\n## Why\n\nw\n\n## Risks\n\nReported by the worker, not checked by EFK:\n\n- `Did X. [REDACTED] " +
				strings.Join(strings.Fields(after), " ") + " Done.`" + prKeyFoot},
		} {
			t.Run(c.name+" in "+p.place, func(t *testing.T) {
				in := p.in
				in.TaskID, in.SHA = "t1", "abc123"
				got := prBody(in)
				if strings.Contains(got, prKeyMarker) {
					t.Errorf("a %s was stripped as a private key", c.name)
				}
				if got != p.want {
					t.Errorf("got:\n%s\nwant:\n%s", prKeyShow(got), prKeyShow(p.want))
				}
			})
		}
	}
}

// The whole path, through the real release verb: the summary and the lists of a result.json that
// hold keys leave no key in the body that `gh pr create` is handed (the fake gh records its
// arguments), only a marker for each.
func TestReleasePRBodyStripsPrivateKeysFromTheResult(t *testing.T) {
	shapes := prKeyShapes()
	res, err := json.Marshal(map[string]any{
		"summary":    "Rotated the keys.\n" + shapes[0].text + "\nDone.",
		"branch":     "efk/t1",
		"not_tested": []string{"restart\n" + shapes[5].text},
		"risks":      []string{shapes[6].text, "slow cache"},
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
	prKeyGone(t, got, 3)
	for _, want := range []string{
		"## What\n\nRotated the keys.\n" + prKeyMarker + "\nDone.\n\n## Why\n\n",
		"## Not tested\n\nReported by the worker, not checked by EFK:\n\n- `restart " + prKeyMarker + "`\n\n",
		"## Risks\n\nReported by the worker, not checked by EFK:\n\n- `" + prKeyMarker + "`\n- `slow cache`\n\n---\nOpened by EFK for task t1",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("gh args lack %q:\n%s", prKeyShow(want), prKeyShow(got))
		}
	}
}
