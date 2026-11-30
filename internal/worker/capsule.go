package worker

import (
	"bytes"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"text/template"
	"unicode/utf8"
)

//go:embed capsule.md.tmpl
var capsuleTmpl string

var capsuleT = template.Must(template.New("capsule").Funcs(template.FuncMap{"join": strings.Join, "dataBlock": DataBlock}).Parse(capsuleTmpl))

// CapsuleSkill is one vendored skill: Path is the absolute SKILL.md.
type CapsuleSkill struct {
	Name, Description, Path string
	// Scripts are absolute paths of the skill's third-party scripts (sorted).
	Scripts []string
}

// Capsule is everything a worker is told for one run. Rendered to <run_dir>/capsule.md.
type Capsule struct {
	TaskID       string
	Attempt      int
	Description  string
	Intent       string   // excerpt of the user's intent; empty = section omitted
	Rubric       []string // what the verifier will score
	Lessons      []string // human-approved lessons for this role
	Role         string
	RoleBody     string
	Workspace    string
	ArtifactsDir string
	ResultPath   string
	Checks       []string
	// Branch, when set, is the git branch the worker commits on (EFK pushes it).
	Branch string
	// Review marks a PLAN_REVIEW run: its Deliver section asks only for review.json and a summary-only result.json.
	Review bool
	// Skills are the installed skills listed in the Skills section; empty = section omitted.
	Skills []CapsuleSkill
	// Prior, when set, renders the Previous attempt section: what the run right before this one
	// left (its gate failure, the end of its worker log, or both).
	Prior *PriorAttempt
	// Folder, when set, marks a PRODUCE run of a folder factory: Workspace is the task's run
	// folder under outputs/, and the files left in it are the output (no git, no branch, no PR).
	Folder *CapsuleFolder
	// History, when set, is the Recent factory history section of a PLAN capsule: kernel-typed
	// lines only (never worker text). HistoryNonce frames it; drawn once per claim (NewNonce).
	History, HistoryNonce string
}

// CapsuleFolder is what a folder factory's worker is told about its folders.
type CapsuleFolder struct {
	Root   string // the factory folder: the human's own files, read but never changed
	Reused bool   // an earlier attempt ran in the same run folder, so it may hold that attempt's files
}

// PriorAttempt is what the run right before this one left, shown to the retry.
type PriorAttempt struct {
	Attempt  int
	RunID    string
	Gate     bool           // the run failed its gates: Failed, Codes and Output are rendered
	Failed   []string       // gate names with a non-zero exit code, sorted
	Codes    map[string]int // every gate's exit code
	Output   string         // SanitizeOutput of the gate receipt, or "(gate output unavailable: <error>)"
	Log      string         // LogTail of the run's worker.log; "" = no log block
	Feedback string         // SanitizeOutput of the human's OUTPUT_REJECTED reason; "" = no feedback block
	// PRComments is SanitizeOutput of the eligible PR review comments of a PR_CHANGES_REQUESTED
	// retry; untrusted external text. "" = no block.
	PRComments string
	Nonce      string // frames Output, Log, Feedback and PRComments; drawn once per claim (NewNonce)
}

// FailedList renders the failed gates in name order with their exit codes: "a (exit 1), b (exit 2)".
func (p PriorAttempt) FailedList() string {
	parts := make([]string, 0, len(p.Failed))
	for _, n := range p.Failed {
		parts = append(parts, fmt.Sprintf("%s (exit %d)", n, p.Codes[n]))
	}
	if len(parts) == 0 {
		return "(not recorded)"
	}
	return strings.Join(parts, ", ")
}

// NewNonce returns 12 hex characters from crypto/rand.
func NewNonce() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b) // never fails (crypto/rand.Read panics rather than return short)
	return hex.EncodeToString(b)
}

// DataBlock frames body as data for the model reading the capsule. The closing tag repeats the
// nonce, which the text inside cannot know: a tripwire against output that imitates the frame.
func DataBlock(source, nonce, body string) string {
	return "<efk-data source=\"" + source + "\" nonce=\"" + nonce + "\">\n" + strings.TrimSuffix(body, "\n") +
		"\n</efk-data nonce=\"" + nonce + "\">"
}

// ansiEscape matches terminal escape sequences: CSI (colours, cursor), OSC (titles, links; BEL
// or ST terminated), DCS/SOS/PM/APC strings, and the remaining two-byte escapes.
var ansiEscape = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]*[0-~])`)

// SanitizeOutput makes gate output safe to quote in a capsule: valid UTF-8, no ANSI escapes, no
// C0 control characters except \n and \t, at most the last maxLines lines and the last maxBytes
// bytes (cut at a rune boundary). maxLines or maxBytes <= 0 means no limit.
func SanitizeOutput(s string, maxLines, maxBytes int) string {
	s = strings.ToValidUTF8(s, "\uFFFD")
	s = ansiEscape.ReplaceAllString(s, "")
	s = strings.Map(func(r rune) rune {
		if r < 0x20 && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, s)
	if maxLines > 0 {
		lines := strings.Split(strings.TrimSuffix(s, "\n"), "\n")
		if len(lines) > maxLines {
			s = strings.Join(lines[len(lines)-maxLines:], "\n") + "\n"
		}
	}
	if maxBytes > 0 && len(s) > maxBytes {
		s = s[len(s)-maxBytes:]
		for len(s) > 0 && !utf8.RuneStart(s[0]) {
			s = s[1:]
		}
	}
	return s
}

// OmittedMarker is the first line of a worker-log tail that does not start at the log's start.
const OmittedMarker = "[earlier output omitted]"

// redactedKey replaces a whole PEM or PGP private-key block in a worker-log tail.
const redactedKey = "[REDACTED PRIVATE KEY]"

// The armor lines of a private key: PEM (`BEGIN RSA PRIVATE KEY`, `BEGIN PRIVATE KEY`, ...) and
// PGP (`BEGIN PGP PRIVATE KEY BLOCK`; PGP 2.x says SECRET for PRIVATE, RFC 4880 section 15), in
// any letter case and with runs of spaces between the words and before the closing dashes. A PGP
// PUBLIC KEY BLOCK, SIGNATURE or MESSAGE is no private key and does not match.
var (
	pemKeyBegin = regexp.MustCompile(`(?i)-----BEGIN [A-Z0-9 ]*(?:PRIVATE|SECRET) +KEY(?: +BLOCK)? *-----`)
	pemKeyEnd   = regexp.MustCompile(`(?i)-----END [A-Z0-9 ]*(?:PRIVATE|SECRET) +KEY(?: +BLOCK)? *-----`)
)

// LogTail makes the end of a worker log safe to quote in a capsule. cut says raw is a window that
// does not start at the log's first byte. The window's first line is then dropped as cut, when
// whole lines with content follow it. A caller that reads one byte more than the window it means
// to keep therefore keeps that window's first line whole when the extra byte is a newline, and
// loses only the newline. Steps: that drop; SanitizeOutput (no line limit); stripPrivateKeys;
// Redact; then, when anything was left out (cut, or the text is over maxBytes), keep at most the
// last maxBytes-len(OmittedMarker)-1 bytes behind an OmittedMarker line, so the result is never
// over maxBytes. That tail starts at a line start when whole lines with content follow it (the cut
// falls right after a newline, or the line it falls in is dropped); otherwise (one long line) it
// starts at a rune boundary inside the line. For a cut window the kept text then loses the base64
// lines it opens with, and the armor headers of a PGP key before them: the end of a key that began
// before the window (dropKeyBody). "" when only whitespace is left, or when maxBytes cannot hold
// the marker line plus one byte.
func LogTail(raw string, cut bool, maxBytes int) string {
	if maxBytes <= len(OmittedMarker)+1 {
		return ""
	}
	if cut {
		raw = dropPartialLine(raw)
	}
	s := Redact(stripPrivateKeys(SanitizeOutput(raw, 0, 0)))
	if strings.TrimSpace(s) == "" {
		return ""
	}
	if !cut && len(s) <= maxBytes {
		return s
	}
	budget := maxBytes - len(OmittedMarker) - 1
	if len(s) > budget {
		s = capTail(s, budget)
	}
	if cut {
		if t := dropKeyBody(s); t != s {
			s = t
			if len(s) > budget { // the redactedKey line is longer than a short run it replaced
				s = capTail(s, budget)
			}
		}
	}
	return OmittedMarker + "\n" + s
}

// capTail keeps the last budget bytes of s, which is longer than that: from a line start when whole
// lines with content follow the cut (a cut right after a newline keeps that line whole), else from
// a rune boundary inside its one long line.
func capTail(s string, budget int) string {
	from := len(s) - budget
	onLine := s[from-1] == '\n' // the kept bytes start a line: its first line is whole
	s = s[from:]
	if !onLine {
		s = dropPartialLine(s)
	}
	for len(s) > 0 && !utf8.RuneStart(s[0]) {
		s = s[1:]
	}
	return s
}

// dropPartialLine drops s's first line when a line with content follows it; otherwise s is kept.
func dropPartialLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 && strings.TrimSpace(s[i+1:]) != "" {
		return s[i+1:]
	}
	return s
}

// stripPrivateKeys replaces each PEM or PGP private-key block in s, from its BEGIN line through
// the next END line, with one redactedKey line. Redact alone only catches the BEGIN line. A BEGIN
// with no END strips to the end of s; an END before any BEGIN (a window that starts inside a key)
// strips from the start of s. The armor headers, the body and the checksum line of a PGP key are
// between its armor lines, so they go with it.
//
// A line can hold several armor lines (an END run into the next key's BEGIN, a one-line key with
// another BEGIN after it). They are read in the order they stand: the last one on a line decides
// whether a block is open after it (a BEGIN opens one, an END closes it, a line with none changes
// nothing), and the first one in the text decides whether the text opens inside a block (an END
// does). A line is replaced as a whole, by one redactedKey line when a block starts on it: a BEGIN
// on a line outside a block, or after the first END on a line inside one. A text that opens inside
// a block writes one first. Two keys that start on one line share that line's marker.
func stripPrivateKeys(s string) string {
	if !strings.Contains(s, "-----") { // every armor line holds five dashes, whatever its label
		return s
	}
	lines := strings.SplitAfter(s, "\n")
	in := false
	for _, l := range lines {
		if a := armorOn(l); a.has() {
			in = a.opensInside()
			break
		}
	}
	var b strings.Builder
	if in {
		b.WriteString(redactedKey + "\n")
	}
	for _, l := range lines {
		a := armorOn(l)
		switch {
		case a.starts(in):
			b.WriteString(redactedKey + "\n")
		case !in:
			b.WriteString(l)
		}
		in = a.inAfter(in)
	}
	return b.String()
}

// armorLines is where the armor lines stand on one line of text: the byte offsets at which the
// first and the last BEGIN, and the first and the last END, start (-1 for none).
type armorLines struct{ firstBegin, lastBegin, firstEnd, lastEnd int }

// armorOn finds the armor lines of private keys on l.
func armorOn(l string) armorLines { return armorMatching(l, pemKeyBegin, pemKeyEnd) }

// armorMatching finds the armor lines on l: the matches of begin and of end. The stripper reads the
// armor lines of private keys with it (armorOn) and pump reads every armor line with it, so that
// both take the order of the armor lines on a line the same way (inAfter).
func armorMatching(l string, begin, end *regexp.Regexp) armorLines {
	var a armorLines
	a.firstBegin, a.lastBegin = armorSpan(begin, l)
	a.firstEnd, a.lastEnd = armorSpan(end, l)
	return a
}

// armorSpan is where the first and the last match of re start in l, or -1 and -1. It takes the
// matches one after the other, so a line made of a million armor lines costs no list of them.
func armorSpan(re *regexp.Regexp, l string) (first, last int) {
	first, last = -1, -1
	for off := 0; off < len(l); {
		loc := re.FindStringIndex(l[off:])
		if loc == nil {
			break
		}
		if first < 0 {
			first = off + loc[0]
		}
		last = off + loc[0]
		off += loc[1]
	}
	return first, last
}

// has says that the line holds an armor line.
func (a armorLines) has() bool { return a.lastBegin >= 0 || a.lastEnd >= 0 }

// opensInside says that a text starting with this line opens inside a block: the first armor line
// on it is an END (an END and a BEGIN on one line: the END closes the block the text opens in).
func (a armorLines) opensInside() bool {
	return a.firstEnd >= 0 && (a.firstBegin < 0 || a.firstEnd < a.firstBegin)
}

// starts says that a block starts on the line, which begins inside one when in is set: a BEGIN on
// a line outside any block, or a BEGIN after the first END on a line inside one (a BEGIN before
// the END is part of the block that END closes).
func (a armorLines) starts(in bool) bool {
	if in {
		return a.firstEnd >= 0 && a.lastBegin > a.firstEnd
	}
	return a.lastBegin >= 0
}

// inAfter says that a block is open after the line, which begins inside one when in is set: the
// last armor line on it decides, and a line with none changes nothing.
func (a armorLines) inAfter(in bool) bool {
	if !a.has() {
		return in
	}
	return a.lastBegin > a.lastEnd
}

// minKeyBody is how many base64 characters a lone leading line has to have for dropKeyBody to take
// it for the end of a key: far less than any key, and more than a word like "done".
const minKeyBody = 16

// dropKeyBody replaces the base64 lines that s opens with (and the armor headers of a PGP key
// before them) by one redactedKey line. A window cut out of a log can start inside a key whose
// BEGIN line lies before it, with no END in the window either (a body longer than the window, or
// one that never ends), and stripPrivateKeys has no armor line to go by. It reads the text LogTail
// keeps, after the final cap: a line the cap cuts into is gone with it and is not taken for a key.
// s is returned as it is when it does not open with a run (keyBodyHead).
func dropKeyBody(s string) string {
	lines := strings.SplitAfter(s, "\n")
	n := keyBodyHead(lines)
	if n == 0 {
		return s
	}
	return redactedKey + "\n" + strings.Join(lines[n:], "")
}

// keyBodyHead is how many of the first lines are the body of a key whose BEGIN line lies before
// them: the lines up to the first one that is neither blank nor made only of the base64 alphabet
// (indentation ignored). A PGP key's checksum line ("=" and four base64 characters) is that
// alphabet too. They can be of any width (a key wrapped at 64 columns or not wrapped at all, a
// line the size of the whole window included). The run is a key unless it is one lone line of
// fewer than minKeyBody characters: a word like "done" or "whole" is not one, and that single
// short line is all that can stay. 0 when the run is that or empty. A PGP key's armor headers
// and the blank line that ends them come before its body: when the lines open with them
// (armorHeadLen), they count with the run that follows, and stay with it when it is not a key.
func keyBodyHead(lines []string) int {
	total, nonblank := 0, 0
	end := len(lines)
	for i := armorHeadLen(lines); i < len(lines); i++ {
		t := strings.TrimSpace(lines[i])
		if !isBase64(t) {
			end = i
			break
		}
		if t != "" {
			total += len(t)
			nonblank++
		}
	}
	if nonblank >= 2 || total >= minKeyBody {
		return end
	}
	return 0
}

// armorHeader is one PGP armor header, "Key: value" once trimmed. RFC 9580 section 6.2.2 defines
// Version, Comment, Hash and Charset, says unknown keys are to be ignored, and puts no limit on
// what a key is made of, so a key is any text before the first colon. The colon is followed by a
// space (or ends the line, for an empty value): "12:00 started" is no header.
var armorHeader = regexp.MustCompile(`^[^\s:][^:]*:( .*)?$`)

// armorHeadLen is how many of the first lines are PGP armor headers and the blank line that ends
// them: at least one header, then a blank line. 0 when the lines do not open with that (a blank
// line first, a line that is no header, or no blank line after the headers).
func armorHeadLen(lines []string) int {
	for i, l := range lines {
		switch t := strings.TrimSpace(l); {
		case t == "":
			if i == 0 {
				return 0
			}
			return i + 1
		case !armorHeader.MatchString(t):
			return 0
		}
	}
	return 0
}

// isBase64 reports whether s is made only of the standard base64 alphabet and padding.
func isBase64(s string) bool {
	for i := 0; i < len(s); i++ {
		if c := s[i]; !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' || c == '=') {
			return false
		}
	}
	return true
}

// Render executes the capsule template.
func (c Capsule) Render() ([]byte, error) {
	var b bytes.Buffer
	if err := capsuleT.Execute(&b, c); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}
