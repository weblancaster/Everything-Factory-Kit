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
}

// CapsuleFolder is what a folder factory's worker is told about its folders.
type CapsuleFolder struct {
	Root   string // the factory folder: the human's own files, read but never changed
	Reused bool   // an earlier attempt ran in the same run folder, so it may hold that attempt's files
}

// PriorAttempt is what the run right before this one left, shown to the retry.
type PriorAttempt struct {
	Attempt int
	RunID   string
	Gate    bool           // the run failed its gates: Failed, Codes and Output are rendered
	Failed  []string       // gate names with a non-zero exit code, sorted
	Codes   map[string]int // every gate's exit code
	Output  string         // SanitizeOutput of the gate receipt, or "(gate output unavailable: <error>)"
	Log     string         // LogTail of the run's worker.log; "" = no log block
	Nonce   string         // frames Output and Log; drawn once per claim (NewNonce)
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

// redactedKey replaces a whole PEM private-key block in a worker-log tail.
const redactedKey = "[REDACTED PRIVATE KEY]"

var (
	pemKeyBegin = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	pemKeyEnd   = regexp.MustCompile(`-----END [A-Z0-9 ]*PRIVATE KEY-----`)
)

// LogTail makes the end of a worker log safe to quote in a capsule. cut says raw is a window that
// does not start at the log's first byte. Steps: drop the window's partial first line when whole
// lines with content follow it; SanitizeOutput (no line limit); stripPrivateKeys; Redact; then,
// when anything was left out (cut, or the text is over maxBytes), keep at most the last
// maxBytes-len(OmittedMarker)-1 bytes behind an OmittedMarker line, so the result is never over
// maxBytes. That tail starts after a newline when whole lines with content follow it; otherwise
// (one long line) it starts at a rune boundary inside the line. "" when only whitespace is left,
// or when maxBytes cannot hold the marker line plus one byte.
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
	if budget := maxBytes - len(OmittedMarker) - 1; len(s) > budget {
		s = dropPartialLine(s[len(s)-budget:])
		for len(s) > 0 && !utf8.RuneStart(s[0]) {
			s = s[1:]
		}
	}
	return OmittedMarker + "\n" + s
}

// dropPartialLine drops s's first line when a line with content follows it; otherwise s is kept.
func dropPartialLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 && strings.TrimSpace(s[i+1:]) != "" {
		return s[i+1:]
	}
	return s
}

// stripPrivateKeys replaces each PEM private-key block in s, from its BEGIN line through the next
// END line, with one redactedKey line. Redact alone only catches the BEGIN line. A BEGIN with no
// END strips to the end of s; an END before any BEGIN (a window that starts inside a key) strips
// from the start of s.
func stripPrivateKeys(s string) string {
	if !strings.Contains(s, "PRIVATE KEY-----") {
		return s
	}
	lines := strings.SplitAfter(s, "\n")
	in := false
	for _, l := range lines {
		if begin, end := pemKeyBegin.MatchString(l), pemKeyEnd.MatchString(l); begin || end {
			in = end && !begin
			break
		}
	}
	var b strings.Builder
	if in {
		b.WriteString(redactedKey + "\n")
	}
	for _, l := range lines {
		begin, end := pemKeyBegin.MatchString(l), pemKeyEnd.MatchString(l)
		switch {
		case in:
			in = !end
		case begin:
			b.WriteString(redactedKey + "\n")
			in = !end
		default:
			b.WriteString(l)
		}
	}
	return b.String()
}

// Render executes the capsule template.
func (c Capsule) Render() ([]byte, error) {
	var b bytes.Buffer
	if err := capsuleT.Execute(&b, c); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}
