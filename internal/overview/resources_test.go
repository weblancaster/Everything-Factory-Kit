package overview

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

func resFile(age time.Duration) *procstat.File {
	cpu, mem, n, ws := 3.4, int64(431996928), 7, int64(1861306100)
	at := now.Add(-age)
	wsAt := now.Add(-time.Hour)
	return &procstat.File{PID: 4100, SampledAt: at, CPUPct: &cpu, MemBytes: &mem, Processes: &n, WorkspacesBytes: &ws, WorkspacesSampledAt: &wsAt}
}

func resJSON(t *testing.T, r *Resources) string {
	t.Helper()
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestResourcesFrom(t *testing.T) {
	cases := []struct {
		name   string
		f      *procstat.File
		folder bool
		want   string
	}{
		{"fresh", resFile(5 * time.Second), false,
			`{"sampled_at":"2026-11-17T11:59:55Z","cpu_pct":3.4,"mem_bytes":431996928,"processes":7,"workspaces_bytes":1861306100,"workspaces_sampled_at":"2026-11-17T11:00:00Z"}`},
		{"15 s is still fresh", resFile(15 * time.Second), false,
			`{"sampled_at":"2026-11-17T11:59:45Z","cpu_pct":3.4,"mem_bytes":431996928,"processes":7,"workspaces_bytes":1861306100,"workspaces_sampled_at":"2026-11-17T11:00:00Z"}`},
		// AC-5: a 16 s old sample nulls the live values; workspaces keep the last walk, any age.
		{"stale", resFile(16 * time.Second), false,
			`{"sampled_at":"2026-11-17T11:59:44Z","cpu_pct":null,"mem_bytes":null,"processes":null,"workspaces_bytes":1861306100,"workspaces_sampled_at":"2026-11-17T11:00:00Z"}`},
		{"folder factory", resFile(time.Second), true,
			`{"sampled_at":"2026-11-17T11:59:59Z","cpu_pct":3.4,"mem_bytes":431996928,"processes":7,"workspaces_bytes":null,"workspaces_sampled_at":null}`},
		{"never sampled", nil, false,
			`{"sampled_at":null,"cpu_pct":null,"mem_bytes":null,"processes":null,"workspaces_bytes":null,"workspaces_sampled_at":null}`},
	}
	for _, c := range cases {
		if got := resJSON(t, ResourcesFrom(c.f, now, c.folder)); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got, c.want)
		}
	}
}

// The field is additive: a Daemon without resources omits it (older efk, Windows).
func TestDaemonResourcesOmitted(t *testing.T) {
	b, _ := json.Marshal(Daemon{Label: "x"})
	if string(b) != `{"installed":false,"label":"x","running":null}` {
		t.Fatal(string(b))
	}
}
