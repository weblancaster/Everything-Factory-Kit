package cli

import (
	"bytes"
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
