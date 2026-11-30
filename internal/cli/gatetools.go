package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// The gate_tools row of `efk diagnostics` checks that the executable of every applied gate
// command exists. It reads each command with a small, bounded shell grammar and answers "cannot
// analyze" for everything outside it, so it can warn about a gate it does not understand but
// never reports one clean.

// gateExec is one executable a gate command runs.
type gateExec struct {
	Tok     string // the first word of a command segment, quotes removed
	AfterCd bool   // a `cd` segment precedes it in the same gate command
}

// path reports whether Tok is a path (contains a slash) rather than a PATH lookup.
func (g gateExec) path() bool { return strings.Contains(g.Tok, "/") }

var errGateGrammar = errors.New("outside the supported shell grammar")

var gateAssignRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)

// Words that start a compound command, a negation or a function body: never analyzed.
var gateKeywords = map[string]bool{
	"if": true, "then": true, "else": true, "elif": true, "fi": true, "for": true, "while": true,
	"until": true, "do": true, "done": true, "case": true, "esac": true, "select": true,
	"function": true, "!": true, "{": true, "}": true,
}

// gateSegments splits cmd on unquoted `&&`, `||`, `;`, `|`, `&` and newlines (single and double
// quotes honored) into words with their quotes removed. Anything it cannot read exactly is an
// error: an unterminated quote, an unquoted backtick, `$(`, parenthesis or here-document, and a
// command substitution inside double quotes.
func gateSegments(cmd string) ([][]string, error) {
	var segs [][]string
	var words []string
	var cur strings.Builder
	inWord := false
	flushWord := func() {
		if inWord {
			words = append(words, cur.String())
		}
		cur.Reset()
		inWord = false
	}
	flushSeg := func() {
		flushWord()
		if len(words) > 0 {
			segs = append(segs, words)
		}
		words = nil
	}
	rs := []rune(cmd)
	for i := 0; i < len(rs); i++ {
		c := rs[i]
		next := func() rune {
			if i+1 < len(rs) {
				return rs[i+1]
			}
			return 0
		}
		switch {
		case c == '\\':
			if next() == '\n' { // line continuation
				i++
				continue
			}
			inWord = true
			if i+1 < len(rs) {
				i++
				cur.WriteRune(rs[i])
			} else {
				cur.WriteRune(c)
			}
		case c == '\'':
			inWord = true
			j := i + 1
			for j < len(rs) && rs[j] != '\'' {
				cur.WriteRune(rs[j])
				j++
			}
			if j >= len(rs) {
				return nil, fmt.Errorf("%w: unterminated quote", errGateGrammar)
			}
			i = j
		case c == '"':
			inWord = true
			j := i + 1
			for ; j < len(rs) && rs[j] != '"'; j++ {
				switch {
				case rs[j] == '\\' && j+1 < len(rs):
					j++
					cur.WriteRune(rs[j])
				case rs[j] == '`' || (rs[j] == '$' && j+1 < len(rs) && rs[j+1] == '('):
					return nil, fmt.Errorf("%w: command substitution", errGateGrammar)
				default:
					cur.WriteRune(rs[j])
				}
			}
			if j >= len(rs) {
				return nil, fmt.Errorf("%w: unterminated quote", errGateGrammar)
			}
			i = j
		case c == '`' || (c == '$' && next() == '('):
			return nil, fmt.Errorf("%w: command substitution", errGateGrammar)
		case c == '(' || c == ')':
			return nil, fmt.Errorf("%w: subshell or process substitution", errGateGrammar)
		case c == '<' && next() == '<':
			return nil, fmt.Errorf("%w: here-document", errGateGrammar)
		case c == '&' && next() == '&', c == '|' && next() == '|':
			flushSeg()
			i++
		case c == ';' || c == '|' || c == '\n':
			flushSeg()
		case c == '&':
			if inWord && (strings.HasSuffix(cur.String(), ">") || strings.HasSuffix(cur.String(), "<")) {
				cur.WriteRune(c) // a redirect such as 2>&1
				continue
			}
			if next() == '>' { // &> file
				inWord = true
				cur.WriteRune(c)
				continue
			}
			flushSeg()
		case c == ' ' || c == '\t' || c == '\r':
			flushWord()
		default:
			inWord = true
			cur.WriteRune(c)
		}
	}
	flushSeg()
	return segs, nil
}

// gateExecutables lists the executables cmd runs. Per segment it skips leading KEY=VAL
// assignments, then `env` with its `-i` and KEY=VAL arguments; the builtins `cd <dir>`, `export`,
// `set`, `:` and `true` run nothing (a `cd` is remembered for the rest of the command); the first
// remaining word is the executable. A segment that starts with `(`, `{`, `!` or a compound
// keyword, an executable named by a variable, an `env` option other than `-i`, and everything
// gateSegments refuses is errGateGrammar.
func gateExecutables(cmd string) ([]gateExec, error) {
	segs, err := gateSegments(cmd)
	if err != nil {
		return nil, err
	}
	var out []gateExec
	cd := false
	for _, seg := range segs {
		i := 0
		for i < len(seg) {
			w := seg[i]
			if gateAssignRe.MatchString(w) {
				i++
				continue
			}
			if w == "env" {
				i++
				for i < len(seg) && (seg[i] == "-i" || gateAssignRe.MatchString(seg[i])) {
					i++
				}
				if i < len(seg) && strings.HasPrefix(seg[i], "-") {
					return nil, fmt.Errorf("%w: env option %s", errGateGrammar, seg[i])
				}
				continue
			}
			break
		}
		if i >= len(seg) {
			continue // only assignments (or a bare env)
		}
		w := seg[i]
		switch {
		case w == "cd":
			cd = true
			continue
		case w == "export", w == "set", w == ":", w == "true":
			continue
		case gateKeywords[w] || strings.HasPrefix(w, "(") || strings.HasPrefix(w, "{"):
			return nil, fmt.Errorf("%w: %s", errGateGrammar, w)
		case w == "" || strings.ContainsAny(w, "$*?[") || strings.HasPrefix(w, "~") && !strings.HasPrefix(w, "~/"):
			return nil, fmt.Errorf("%w: executable %q is not a literal", errGateGrammar, w)
		}
		out = append(out, gateExec{Tok: w, AfterCd: cd})
	}
	return out, nil
}

// lookPathIn resolves bin against the PATH list path (a regular file with an execute bit), or "".
// A relative or empty PATH entry is skipped: the daemon's own working directory is no tool dir.
func lookPathIn(bin, path string) string {
	for _, d := range filepath.SplitList(path) {
		if d == "" || !filepath.IsAbs(d) {
			continue
		}
		if p := filepath.Join(d, bin); isExecFile(p) {
			return p
		}
	}
	return ""
}

func isExecFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}

// gateToolProblems checks every gate command's executables: PATH lookups against path, slash
// paths against root. It returns one message per problem, sorted by gate name.
func gateToolProblems(commands map[string]string, path, root string) []string {
	names := make([]string, 0, len(commands))
	for n := range commands {
		names = append(names, n)
	}
	sort.Strings(names)
	var out []string
	for _, n := range names {
		execs, err := gateExecutables(commands[n])
		if err != nil {
			out = append(out, "cannot analyze gate command "+n)
			continue
		}
		for _, x := range execs {
			switch {
			case !x.path():
				if lookPathIn(x.Tok, path) == "" {
					out = append(out, fmt.Sprintf("gate %s: %s not on the daemon PATH", n, x.Tok))
				}
			case x.AfterCd:
				out = append(out, fmt.Sprintf("cannot analyze gate command %s: %s runs after a cd", n, x.Tok))
			default:
				p := x.Tok
				if strings.HasPrefix(p, "~/") {
					p = filepath.Join(os.Getenv("HOME"), p[2:])
				} else if !filepath.IsAbs(p) {
					p = filepath.Join(root, p)
				}
				if !isExecFile(p) {
					out = append(out, fmt.Sprintf("gate %s: %s is not an executable file", n, x.Tok))
				}
			}
		}
	}
	return out
}
