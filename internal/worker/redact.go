package worker

import (
	"bufio"
	"io"
	"regexp"
	"strings"
	"sync"
)

// Secret patterns redacted from worker logs. Port of src/scrub.ts SECRET_* patterns (PEM blocks
// are matched per line: a BEGIN line and everything after it on that line). The BEGIN pattern is
// upper case only, and stays so for Redact's other callers: LogTail leaves a lower-case BEGIN line
// of a certificate or a public key as it is (TestLogTailLeavesOtherArmorBlocks). The worker.log
// writer spells the marker in upper case before it calls Redact (redactLogLine).
var (
	secretPlain = []*regexp.Regexp{
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}`),
		regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
		regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}`), // every GitHub token prefix: ghp_ gho_ ghu_ ghs_ ghr_
		regexp.MustCompile(`\bgithub_pat_[A-Za-z0-9_]{20,}`),
		regexp.MustCompile(`-----BEGIN.*`),
		regexp.MustCompile(`\bxox[bp]-[A-Za-z0-9-]{10,}`),
	}
	// secretKV also reads a JSON-escaped value (TOKEN: \"<value>\") and a JSON field ("password":"<value>").
	secretKV = regexp.MustCompile(`(?i)\b(api[_-]?key|key|token|secret|password|passwd)(\\?["']?\s*[=:]\s*)(?:\\?["'])?[A-Za-z0-9+/=_-]{32,}(?:\\?["'])?`)
)

// Redact replaces known secret shapes in s with [REDACTED].
func Redact(s string) string {
	s = secretKV.ReplaceAllString(s, "${1}${2}[REDACTED]")
	for _, p := range secretPlain {
		s = p.ReplaceAllString(s, "[REDACTED]")
	}
	return s
}

// StripPrivateKeys replaces each PEM, OpenSSH or PGP private-key block in s, from its BEGIN line
// through its END line, with one "[REDACTED PRIVATE KEY]" line. Redact works one line at a time,
// so alone it takes out only a key's BEGIN line and leaves the body and the END line: text that
// can hold a whole key (the PR body's What, Why and list items) goes through this first. It is the
// stripper LogTail uses, with the same rules. A BEGIN with no END strips to the end of s, an END
// before any BEGIN strips from the start of s, and an armor line is replaced as a whole line, with
// whatever else stands on it. A PGP PUBLIC KEY BLOCK or a certificate is no private key and stays.
func StripPrivateKeys(s string) string { return stripPrivateKeys(s) }

// lockedWriter serialises line writes from stdout and stderr pumps.
type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) line(s string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, _ = io.WriteString(l.w, redactLogLine(s))
}

// What pump takes for the armor lines of a block: where a BEGIN line and an END line start, of any
// label (a certificate or a public key block is blanked as well) and in any letter case, as the
// stripper reads a private key's armor lines. That is wider than the stripper's pemKeyBegin and
// pemKeyEnd, which match a private key's armor lines and nothing else; armorMatching reads either
// pair alike.
var (
	pumpBegin = regexp.MustCompile(`(?i)-----BEGIN`)
	pumpEnd   = regexp.MustCompile(`(?i)-----END`)
)

// redactLogLine is Redact for a line of worker.log. Redact replaces a BEGIN armor line from its
// upper-case marker to the end of the line, and pump opens a block on a marker of any letter case,
// so the marker is spelled in upper case first: the line that opens a block is written the way an
// upper-case one is, whatever its case. A BEGIN line left in the log beside a blanked END line
// would make LogTail read a key with no end and drop the rest of the retry capsule's tail. A line
// with no BEGIN marker, or with upper-case ones, comes out as Redact writes it.
func redactLogLine(s string) string {
	if strings.Contains(s, "-----") { // every marker holds five dashes
		s = pumpBegin.ReplaceAllLiteralString(s, "-----BEGIN")
	}
	return Redact(s)
}

// pump copies r to w line by line, redacting each line. Inside a PEM block (BEGIN … END) every
// line is replaced, including the END line. The armor lines on a line are read in the order they
// stand, as the stripper reads them (armorLines.inAfter): the last one decides whether a block is
// open after the line, so an END run into the next key's BEGIN ends the first block and opens the
// second, and a line with none leaves the state as it was. The markers are read in any letter
// case: a key whose armor lines a tool or a model rewrote in lower case is blanked as well.
func pump(r io.Reader, w *lockedWriter, done func()) {
	defer done()
	br := bufio.NewReaderSize(r, 64*1024)
	inPEM := false
	for {
		s, err := br.ReadString('\n')
		open := armorMatching(s, pumpBegin, pumpEnd).inAfter(inPEM)
		switch {
		case s == "":
		case inPEM:
			nl := ""
			if strings.HasSuffix(s, "\n") {
				nl = "\n"
			}
			w.line("[REDACTED]" + nl)
		default:
			w.line(s)
		}
		inPEM = open
		if err != nil {
			return
		}
	}
}
