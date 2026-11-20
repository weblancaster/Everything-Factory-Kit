package plan

import (
	"encoding/json"
	"os"
	"testing"
	"unicode/utf8"
)

// The case table is shared with desktop/ui/src/request.test.ts so both sides agree.
func TestRequestTitle(t *testing.T) {
	raw, err := os.ReadFile("testdata/request_titles.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct{ Name, In, Want string }
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		got := RequestTitle(c.In)
		if got != c.Want {
			t.Errorf("%s: RequestTitle(%q) = %q, want %q", c.Name, c.In, got, c.Want)
		}
		if n := utf8.RuneCountInString(got); n > RequestTitleRunes {
			t.Errorf("%s: %d runes", c.Name, n)
		}
	}
}
