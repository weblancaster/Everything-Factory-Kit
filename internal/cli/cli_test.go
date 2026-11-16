package cli

import (
	"bytes"
	"io"
	"strings"
	"testing"
)

func TestVersion(t *testing.T) {
	var out, errb bytes.Buffer
	if code := Run([]string{"efk", "--version"}, &out, &errb); code != 0 {
		t.Fatalf("exit %d stderr %q", code, errb.String())
	}
	if !strings.HasPrefix(out.String(), "efk ") {
		t.Fatalf("got %q", out.String())
	}
}

func TestUnknownVerbIsJSONError(t *testing.T) {
	var out, errb bytes.Buffer
	if code := Run([]string{"efk", "nope"}, &out, &errb); code != 2 {
		t.Fatalf("exit %d", code)
	}
	if !strings.Contains(errb.String(), `"error_code":"UNKNOWN_VERB"`) {
		t.Fatalf("stderr %q", errb.String())
	}
}

func TestHelpListsVerbs(t *testing.T) {
	Register("zeta-verb", func([]string, io.Writer, io.Writer) error { return nil })
	Register("alpha-verb", func([]string, io.Writer, io.Writer) error { return nil })
	var out, errb bytes.Buffer
	if code := Run([]string{"efk", "--help"}, &out, &errb); code != 0 {
		t.Fatal(code)
	}
	s := out.String()
	a, z := strings.Index(s, "alpha-verb"), strings.Index(s, "zeta-verb")
	if a < 0 || z < a || !strings.Contains(s, "docs/reference.md") {
		t.Fatalf("help: %q", s)
	}
}
