package pricing

import "testing"

func TestCost(t *testing.T) {
	tests := []struct {
		name  string
		model string
		u     Usage
		want  *float64
	}{
		{"zero tokens", "claude-sonnet-4-5", Usage{}, f(0)},
		{"in/out", "claude-sonnet-4-5", Usage{In: 1_000_000, Out: 1_000_000}, f(18)},
		{"cache", "claude-sonnet-4-5", Usage{CacheRead: 1_000_000, CacheWrite: 1_000_000}, f(4.05)},
		{"rounding", "claude-sonnet-4-5", Usage{In: 1}, f(0.000003)},
		{"unknown", "no-such-model", Usage{In: 10}, nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := Cost(tc.model, tc.u)
			if (got == nil) != (tc.want == nil) || (got != nil && *got != *tc.want) {
				t.Fatalf("got %v want %v", got, tc.want)
			}
		})
	}
	if TableID() == "" {
		t.Fatal("empty table id")
	}
}

func f(v float64) *float64 { return &v }
