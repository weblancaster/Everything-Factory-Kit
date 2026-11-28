package cli

import (
	"strings"
	"testing"
)

// In CommonMark a line that opens with "<?", with "<!" and a letter, or with "<![CDATA[" starts
// an HTML block that runs to its terminator ("?>", ">" or "]]>"), or to the end of the document
// when that never comes. GitHub drops such raw HTML from the page, so an unclosed opener in What
// or Why used to hide Why, Not tested, Risks and the footer (QA544-1). Every "<?" and "<!" is
// escaped now, so no opener starts a block, and the sections after the worker's text stay
// top-level blocks. Each case was rendered with GitHub's own renderer (POST /markdown, mode gfm):
// What, Why, Not tested, Risks and the footer all render, and the opener reads as text.
func TestPRBodyHTMLBlockOpenersCannotHideLaterSections(t *testing.T) {
	const lists = "## Not tested\n\nReported by the worker, not checked by EFK:\n\n- `n`\n\n" +
		"## Risks\n\nReported by the worker, not checked by EFK:\n\n- `r`\n\n---\nOpened by EFK for task t1 (verified abc123)."
	for _, c := range []struct{ name, opener, escaped string }{
		{"a processing instruction", "<?php x", "&lt;?php x"},
		{"a declaration", "<!X y", "&lt;!X y"},
		{"a CDATA section", "<![CDATA[ z", "&lt;![CDATA[ z"},
		{"a document type", "<!DOCTYPE html>", "&lt;!DOCTYPE html>"},
		{"a lower-case declaration", "<!foo", "&lt;!foo"},
		{"a comment", "<!-- hide", "&lt;!-- hide"},
	} {
		t.Run(c.name+" in What", func(t *testing.T) {
			got := prBody(prBodyInput{Summary: "Fine.\n\n" + c.opener, Why: "w", TaskID: "t1", SHA: "abc123", NotTested: []string{"n"}, Risks: []string{"r"}})
			if want := "## What\n\nFine.\n\n" + c.escaped + "\n\n## Why\n\nw\n\n" + lists; got != want {
				t.Fatalf("got:\n%q\nwant:\n%q", got, want)
			}
		})
		t.Run(c.name+" in Why", func(t *testing.T) {
			got := prBody(prBodyInput{Summary: "s", Why: "Because.\n\n" + c.opener, TaskID: "t1", SHA: "abc123", NotTested: []string{"n"}, Risks: []string{"r"}})
			if want := "## What\n\ns\n\n## Why\n\nBecause.\n\n" + c.escaped + "\n\n" + lists; got != want {
				t.Fatalf("got:\n%q\nwant:\n%q", got, want)
			}
		})
	}
}

// Where the opener sits does not matter: at the start of a line, indented, inside a quote or an
// item, right after a paragraph line (these openers may interrupt a paragraph), in the middle of
// a line (a closed "<?php x ?>" there is inline raw HTML that GitHub drops), or glued to another
// "<". A plain tag, and a "<" or a "!" on its own, are not openers and stay as they are.
func TestMarkdownBlockEscapesEveryHTMLBlockOpener(t *testing.T) {
	for _, c := range []struct{ name, in, want string }{
		{"at the start of a line", "a\n\n<?php x", "a\n\n&lt;?php x"},
		{"right after a paragraph line", "a\n<!X y", "a\n&lt;!X y"},
		{"indented three spaces", "a\n\n   <![CDATA[ z", "a\n\n   &lt;![CDATA[ z"},
		{"in a block quote", "> <?php x", "> &lt;?php x"},
		{"in a bullet item", "- <!DOCTYPE html>", "- &lt;!DOCTYPE html>"},
		{"in a numbered item", "1. <?php x", "1. &lt;?php x"},
		{"in the middle of a line", "a <?php x ?> b <!X> c", "a &lt;?php x ?> b &lt;!X> c"},
		{"after a lone CR", "a\r<?php x", "a\n&lt;?php x"},
		{"after CRLF", "a\r\n<!X y", "a\n&lt;!X y"},
		{"glued to another angle bracket", "<<?php <!<!-- <?<!", "<&lt;?php &lt;!&lt;!-- &lt;?&lt;!"},
		{"a closed processing instruction", "<?php x ?>", "&lt;?php x ?>"},
		{"a closed declaration", "<!DOCTYPE html>\n\ntext", "&lt;!DOCTYPE html>\n\ntext"},
		{"a tag is left alone", "<b>x</b> <br/>", "<b>x</b> <br/>"},
		{"a lone angle bracket and a bang are left alone", "a < b! <c", "a < b! <c"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if strings.Contains(c.want, "<?") || strings.Contains(c.want, "<!") {
				t.Fatalf("bad case: want %q still holds an opener", c.want)
			}
			if got := markdownBlock(c.in, 1000); got != c.want {
				t.Errorf("markdownBlock(%q)\n got %q\nwant %q", c.in, got, c.want)
			}
		})
	}
}

// The escape lengthens the text ("<!" is two bytes, "&lt;!" five), so the cap has to come after
// it: openers and nothing else still fit What's 30 000 bytes and Why's 8 000, and the whole body
// stays under GitHub's 65 536-character limit.
func TestPRBodyEscapedOpenersStayInsideTheCaps(t *testing.T) {
	hostile := strings.Repeat("<!", 60000) // 120 000 bytes, 300 000 once escaped
	for _, c := range []struct {
		name string
		max  int
	}{{"What", maxBodySummary}, {"Why", maxBodyWhy}} {
		got := markdownBlock(hostile, c.max)
		if len(got) > c.max || !strings.HasSuffix(got, "…") || strings.Contains(got, "<!") {
			t.Errorf("%s: %d bytes (cap %d), cut text ends %q", c.name, len(got), c.max, got[len(got)-8:])
		}
	}
	if body := prBody(prBodyInput{Summary: hostile, Why: hostile, TaskID: "t1", SHA: strings.Repeat("a", 40)}); len(body) >= 65536 {
		t.Errorf("body is %d bytes", len(body))
	}
}
