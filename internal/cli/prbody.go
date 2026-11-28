package cli

import (
	"fmt"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// PR body caps. With these, the longest possible body stays below GitHub's 65 536-character
// limit (a byte count never undercounts characters); TestPRBodyCaps measures the worst case.
const (
	maxBodySummary  = 30000 // bytes of the worker's summary (What)
	maxBodyWhy      = 8000  // bytes of the task description's first paragraph (Why)
	maxBodyItems    = 10    // not_tested / risks items shown per list
	maxBodyItem     = 300   // bytes per not_tested / risks item
	maxBodyGates    = 30    // Verification table rows
	maxBodyGateName = 100   // bytes of a gate name cell
	maxBodyFence    = 32    // longest fence run closeFence closes (its closing fence is as long)
)

// prBodyInput is everything the PR body is rendered from. Gates is the task's verified_pass
// record (nil = no Verification section); Summary, NotTested and Risks are the worker's, untrusted.
type prBodyInput struct {
	Summary, Why, TaskID, SHA string
	Gates                     *eventlog.RunData
	NotTested, Risks          []string
}

// prBody is the PR body: EFK's own Verification table first, then What, Why, the worker's Not
// tested / Risks lists (each section only when it has rows), then the EFK footer. Nothing the
// worker writes can come before, or hide, what EFK recorded.
func prBody(in prBodyInput) string {
	var parts []string
	if v := verificationSection(in.Gates, in.SHA, in.TaskID); v != "" {
		parts = append(parts, v)
	}
	parts = append(parts, "## What\n\n"+markdownBlock(in.Summary, maxBodySummary), "## Why\n\n"+markdownBlock(in.Why, maxBodyWhy))
	for _, l := range []struct {
		heading string
		items   []string
	}{{"Not tested", in.NotTested}, {"Risks", in.Risks}} {
		if s := workerList(l.heading, l.items); s != "" {
			parts = append(parts, s)
		}
	}
	return strings.Join(parts, "\n\n") + "\n\n---\nOpened by EFK for task " + in.TaskID + " (verified " + in.SHA + ")."
}

// verificationSection renders what EFK recorded for each gate at verify (its verified_pass
// event): gate names only, never the command text.
func verificationSection(d *eventlog.RunData, sha, taskID string) string {
	if d == nil {
		return ""
	}
	seen := map[string]bool{}
	var names []string
	add := func(n string) {
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
		}
	}
	for _, n := range d.GateNames {
		add(n)
	}
	for n := range d.GateCodes {
		add(n)
	}
	for n := range d.GateCached {
		add(n)
	}
	for n := range d.GateSkipped {
		add(n)
	}
	if len(names) == 0 {
		return ""
	}
	sort.Strings(names)
	var sb strings.Builder
	sb.WriteString("## Verification\n\nVerification recorded by EFK for " + sha + ":\n\n| Gate | Result | Duration |\n| --- | --- | --- |")
	for i, n := range names {
		if i == maxBodyGates {
			fmt.Fprintf(&sb, "\n\n…and %d more gates (efk task show %s).", len(names)-maxBodyGates, taskID)
			break
		}
		result, dur := gateResult(d, n)
		sb.WriteString("\n| " + tableCell(codeSpan(n, maxBodyGateName)) + " | " + tableCell(result) + " | " + dur + " |")
	}
	return sb.String()
}

// gateResult is gate n's Result and Duration cells. A gate with no exit code and no cache entry
// was not run: "skipped", with the recorded reason when EFK knows it.
func gateResult(d *eventlog.RunData, n string) (result, dur string) {
	dur = "—"
	if src, ok := d.GateCached[n]; ok {
		return "passed (cached result for this tree, run " + plainItem(src, 64) + ")", dur
	}
	code, ok := d.GateCodes[n]
	if !ok {
		if d.GateSkipped[n] == "baseline_red" {
			return "skipped (baseline already red)", dur
		}
		return "skipped", dur
	}
	switch code {
	case 0:
		result = "passed"
	case -1:
		result = "timed out"
	default:
		result = fmt.Sprintf("failed (exit %d)", code)
	}
	if ms, ok := d.GateMS[n]; ok {
		dur = formatMillis(ms)
	}
	return result, dur
}

// tableCell escapes s's pipes so it stays one table cell (GitHub reads "\\|" as "|", in code spans too).
func tableCell(s string) string { return strings.ReplaceAll(s, "|", "\\|") }

// htmlBlockOpeners escapes the starts of the CommonMark HTML blocks that run to the end of the
// document when their terminator never comes, and that GitHub then drops from the page: "<?"
// (a processing instruction), "<!" and a letter (a declaration), "<![CDATA[" and "<!--" (a comment).
// Escaping every "<?" and "<!" covers them all, wherever they sit on a line.
var htmlBlockOpeners = strings.NewReplacer("<?", "&lt;?", "<!", "&lt;!")

// markdownBlock is a markdown section body (What, Why): each private-key block replaced by one
// marker line (worker.StripPrivateKeys: Redact works one line at a time and would leave a key's
// body and END line), trimmed, other secrets redacted, every "<?" and "<!" escaped
// (htmlBlockOpeners: an unclosed one would hide the rest of the body), cut to max bytes, and its
// fences made safe (closeFence), so the sections after it still render. The strip comes before
// Redact, which would take away the BEGIN line it looks for, and before the cut, which could end
// inside a key.
func markdownBlock(s string, max int) string {
	s = htmlBlockOpeners.Replace(worker.Redact(strings.TrimSpace(worker.StripPrivateKeys(s))))
	return closeFence(capBytes(s, max))
}

// workerList renders a worker-supplied list as one inline code span per item, so its text can
// never become markup (headings, checkboxes, links, HTML) or an @mention.
func workerList(heading string, items []string) string {
	var lines []string
	more := 0
	for _, it := range items {
		s := codeSpan(it, maxBodyItem)
		if s == "" {
			continue
		}
		if len(lines) == maxBodyItems {
			more++
			continue
		}
		lines = append(lines, "- "+s)
	}
	if len(lines) == 0 {
		return ""
	}
	if more > 0 {
		lines = append(lines, fmt.Sprintf("- …and %d more in result.json", more))
	}
	return "## " + heading + "\n\nReported by the worker, not checked by EFK:\n\n" + strings.Join(lines, "\n")
}

// codeSpan is s as a one-line inline code span ("" when nothing is left): see plainItem.
func codeSpan(s string, max int) string {
	if s = plainItem(s, max); s == "" {
		return ""
	}
	return "`" + s + "`"
}

// plainItem makes untrusted text one safe line: each private-key block replaced by one marker
// (worker.StripPrivateKeys, before the lines are joined and before the cut), other secrets
// redacted, control characters, invisible format characters (Unicode Cf: bidi controls,
// zero-width, tags) and U+FFFD replaced by a space, backticks by "'", whitespace runs collapsed to
// one space, cut to max bytes with "…".
func plainItem(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '`':
			return '\''
		case unicode.IsControl(r), unicode.Is(unicode.Cf, r), r == utf8.RuneError:
			return ' '
		}
		return r
	}, worker.Redact(worker.StripPrivateKeys(s)))
	return capBytes(strings.Join(strings.Fields(s), " "), max)
}

// capBytes cuts s to at most max bytes on a rune boundary, ending the cut text with "…".
func capBytes(s string, max int) string {
	if len(s) <= max {
		return s
	}
	cut := max - len("…")
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

// formatMillis is a gate's wall time: 0.4s, 12.3s, then whole seconds from 59.95 s (which
// %.1f would print as 60.0s): 1m00s, 2m05s.
func formatMillis(ms int64) string {
	if ms < 59950 {
		return fmt.Sprintf("%.1fs", float64(ms)/1000)
	}
	s := (ms + 500) / 1000
	return fmt.Sprintf("%dm%02ds", s/60, s%60)
}
