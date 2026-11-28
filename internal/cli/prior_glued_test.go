package cli

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// A key's END line run into the next key's BEGIN line, in the worker log a retry capsule quotes
// (QA551-1). The stripper used to take such a line for the end of a block, so the second key's body
// and END line reached the capsule. The read window is the last 64 KiB of the log, so the glued
// line can lie inside the window while the first key began long before it, can be the window's
// first line, or can be cut by it.
//
// The keys are synthetic. The armor lines are built from halves, so that no whole armor line sits
// in this file; every body line opens with SYNTHETICGLUED and the key's name.

// priorGluedBody is n lines of the synthetic key called name, 64 characters each.
func priorGluedBody(name string, n int) string {
	line := "SYNTHETICGLUED" + name + "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL"[:50-len(name)]
	return strings.Repeat(line+"\n", n)
}

// priorGluedLeft counts what is left of the synthetic keys in got: body lines, and armor lines
// (their dashes).
func priorGluedLeft(got string) (body, armor int) {
	return strings.Count(got, "SYNTHETICGLUED"), strings.Count(got, "-----")
}

func TestPriorLogDropsGluedKeys(t *testing.T) {
	m, om := "[REDACTED PRIVATE KEY]\n", worker.OmittedMarker+"\n"
	b1, e1 := "-----BE"+"GIN RSA PRIVATE KEY-----", "-----EN"+"D RSA PRIVATE KEY-----"
	b2, e2 := "-----BE"+"GIN EC PRIVATE KEY-----", "-----EN"+"D EC PRIVATE KEY-----"
	long1 := priorGluedBody("ONE", 2000) // 130 000 bytes: longer than the 64 KiB window
	if len(long1) <= priorLogRead {
		t.Fatalf("fixture too short: %d", len(long1))
	}
	short1, short2 := priorGluedBody("ONE", 100), priorGluedBody("TWO", 100)
	window := func(head, tail string) string { return padLog(priorLogRead, head, tail) }
	for _, c := range []struct{ name, log, want string }{
		{"the window opens inside the first key and holds the glued line",
			"building\n" + b1 + "\n" + long1 + e1 + b2 + "\n" + short2 + e2 + "\nbuild failed\n", om + m + m + "build failed\n"},
		{"the window starts on the glued line (its first line is whole)",
			"older line\n" + window(e1+b2+"\n"+short2, e2+"\nbuild failed\n"), om + m + m + "build failed\n"},
		{"the window starts inside the glued line (its first line is cut, BEGIN included)",
			"older line\n" + e1[:10] + window(e1[10:]+b2+"\n"+short2, e2+"\nbuild failed\n"), om + m + "build failed\n"},
		{"the window holds both keys, the first one whole",
			strings.Repeat("log line 0123456789\n", 4000) + "building\n" + b1 + "\n" + short1 + e1 + b2 + "\n" + short2 + e2 + "\nbuild failed\n", ""},
		{"the whole log fits: the log ends inside the second key",
			"building\n" + b1 + "\n" + short1 + e1 + b2 + "\n" + short2, "building\n" + m + m},
	} {
		got := priorLog(factoryWithLog(t, c.log), "r1")
		if body, armor := priorGluedLeft(got); body+armor != 0 {
			t.Errorf("%s: %d key body lines and %d armor line marks are left: %.200q", c.name, body, armor, got)
		}
		if c.want != "" && got != c.want {
			t.Errorf("%s: %d bytes, %.200q, want %q", c.name, len(got), got, c.want)
		}
		if c.want == "" && (!strings.HasPrefix(got, om) || !strings.HasSuffix(got, "building\n"+m+m+"build failed\n") || len(got) > priorLogBytes) {
			t.Errorf("%s: %d bytes, %.60q ... %.120q", c.name, len(got), got, got[max(0, len(got)-120):])
		}
	}
}

// The same logs through a real claim: the retry capsule quotes a marker for each key and what
// follows them, and none of either key.
func TestRetryCapsuleDropsGluedKeys(t *testing.T) {
	b1, e1 := "-----BE"+"GIN RSA PRIVATE KEY-----", "-----EN"+"D RSA PRIVATE KEY-----"
	b2, e2 := "-----BE"+"GIN EC PRIVATE KEY-----", "-----EN"+"D EC PRIVATE KEY-----"
	for _, c := range []struct{ name, log, want string }{
		{"the first key began before the window", "building\n" + b1 + "\n" + priorGluedBody("ONE", 2000) + e1 + b2 + "\n" + priorGluedBody("TWO", 100) + e2 + "\nbuild failed\n",
			"[earlier output omitted]\n[REDACTED PRIVATE KEY]\n[REDACTED PRIVATE KEY]\nbuild failed"},
		{"the log ends inside the second key", "building\n" + b1 + "\n" + priorGluedBody("ONE", 100) + e1 + b2 + "\n" + priorGluedBody("TWO", 100),
			"building\n[REDACTED PRIVATE KEY]\n[REDACTED PRIVATE KEY]"},
	} {
		t.Run(c.name, func(t *testing.T) {
			priorSetup(t, "", "gates:\n  commands:\n    t: \"true\"\n")
			noResultRun(t, "r1", []byte(c.log))
			_, capsule := claimRun(t, "engineer")
			m := logBlockRe.FindStringSubmatch(capsule)
			if m == nil || m[2] != c.want {
				t.Fatalf("worker-log block %.200q, want %q in:\n%.600s", m, c.want, capsule)
			}
			if n := strings.Count(capsule, "SYNTHETICGLUED"); n != 0 || strings.Contains(capsule, "-----BE"+"GIN") || strings.Contains(capsule, "-----EN"+"D") {
				t.Errorf("%d key body lines, or an armor line, in the capsule", n)
			}
		})
	}
}
