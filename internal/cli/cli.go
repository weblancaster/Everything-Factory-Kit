// Package cli dispatches efk verbs.
package cli

import (
	"errors"
	"io"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

var Version = "2.0.0-dev"

type VerbFunc func(args []string, out, errw io.Writer) error

var verbs = map[string]VerbFunc{}

// Register adds a verb. Called from cmd/efk/main.go only.
func Register(name string, fn VerbFunc) { verbs[name] = fn }

func Run(argv []string, out, errw io.Writer) int {
	if len(argv) < 2 || argv[1] == "-h" || argv[1] == "--help" {
		names := make([]string, 0, len(verbs))
		for n := range verbs {
			names = append(names, n)
		}
		sort.Strings(names)
		_, _ = io.WriteString(out, "efk <verb> [args] [flags]\n\nverbs:\n  "+strings.Join(names, "\n  ")+
			"\n\nEach verb takes --help. Full reference: docs/reference.md\n")
		return 0
	}
	if argv[1] == "-v" || argv[1] == "--version" {
		_, _ = io.WriteString(out, "efk "+Version+"\n")
		return 0
	}
	fn, ok := verbs[argv[1]]
	if !ok {
		return efkerr.Write(errw, efkerr.New("UNKNOWN_VERB", "unknown verb "+argv[1]))
	}
	if err := fn(argv[2:], out, errw); err != nil {
		var es exitStatus
		if errors.As(err, &es) {
			return int(es)
		}
		return efkerr.Write(errw, err)
	}
	return 0
}
