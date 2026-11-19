package pricing

import "testing"

func TestCost(t *testing.T) {
	tbl := Table{ID: "t", Models: map[string]Price{
		"m": {Input: 3, Output: 15, CacheRead: 0.3, CacheWrite: 3.75},
	}}
	cases := []struct {
		name  string
		model string
		u     Usage
		want  *float64
	}{
		{"all four", "m", Usage{1_000_000, 1_000_000, 1_000_000, 1_000_000}, f(22.05)},
		{"zero tokens priced zero", "m", Usage{}, f(0)},
		{"unknown model", "nope", Usage{InputTokens: 5}, nil},
		{"rounds to 6dp", "m", Usage{InputTokens: 1, OutputTokens: 1}, f(0.000018)},
		{"sub-micro rounds", "m", Usage{CacheReadTokens: 1}, f(0)},
	}
	for _, c := range cases {
		got := tbl.Cost(c.model, c.u)
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("%s: got %v want %v", c.name, deref(got), deref(c.want))
		}
	}
}

func TestEmbeddedTable(t *testing.T) {
	if TableID() == "" || len(Default().Models) == 0 {
		t.Fatal("embedded table empty")
	}
	if Cost("no-such-model", Usage{InputTokens: 1}) != nil {
		t.Fatal("unknown model must be unpriced")
	}
	if c := Cost("claude-sonnet-4", Usage{}); c == nil || *c != 0 {
		t.Fatal("known model, zero tokens must be priced 0")
	}
}

func TestParseRejectsEmptyID(t *testing.T) {
	if _, err := Parse([]byte(`{"models":{}}`)); err == nil {
		t.Fatal("want error")
	}
}

func f(v float64) *float64 { return &v }
func deref(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}
