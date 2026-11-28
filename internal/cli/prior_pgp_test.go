package cli

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// The synthetic PGP private key these tests use; none of it is a real key. The armor lines are
// built from halves so that no whole armor line sits in this file.
const (
	pgpBodyLine = "SYNTHETICPGPKEYBODY0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHI"
	pgpSumLine  = "=Ab1C\n"
	pgpHeaders  = "Version: GnuPG v2\nComment: synthetic test key\n\n"
)

func pgpBegin() string { return "-----BE" + "GIN PGP PRIVATE KEY BLOCK-----\n" }
func pgpEnd() string   { return "-----EN" + "D PGP PRIVATE KEY BLOCK-----\n" }

// noPGPLeft fails when any part of the synthetic key survives in got.
func noPGPLeft(t *testing.T, name, got string) {
	t.Helper()
	var left []string
	for _, s := range []string{"SYNTHETICPGPKEYBODY", "=Ab1C", "Version: GnuPG", "Comment: synthetic", "PGP PRIVATE KEY BLOCK"} {
		if strings.Contains(got, s) {
			left = append(left, s)
		}
	}
	if len(left) > 0 {
		t.Errorf("%s: survives in the tail: %q", name, left)
	}
}

// An armored PGP private key written straight into worker.log, longer than the read window, does
// not reach the quoted tail: not its body, its checksum line, its headers or its END line.
// Whichever of its armor lines the window holds, the tail has one [REDACTED PRIVATE KEY] line for
// it, and the text around it is kept.
func TestPriorLogDropsPGPKey(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := worker.OmittedMarker + "\n"
	wrapped := strings.Repeat(pgpBodyLine+"\n", 2000)       // 130 000 bytes: longer than the 64 KiB window
	unwrapped := strings.Repeat(pgpBodyLine, 2000) + "\n"   // the same key as one line
	filler := strings.Repeat("log line 0123456789\n", 4000) // 80 000 bytes
	short := strings.Repeat(pgpBodyLine+"\n", 100)          // 6 500 bytes
	for _, c := range []struct {
		name, log string
		want      string // "" = check the shape below instead of the whole tail
		suffix    string
	}{
		{name: "the key ends inside the window", log: "building\n" + pgpBegin() + pgpHeaders + wrapped + pgpSumLine + pgpEnd() + "build failed\n", want: om + key + "build failed\n"},
		{name: "no checksum line", log: "building\n" + pgpBegin() + "\n" + wrapped + pgpEnd() + "build failed\n", want: om + key + "build failed\n"},
		{name: "one unwrapped body line", log: "building\n" + pgpBegin() + "\n" + unwrapped + pgpSumLine + pgpEnd() + "done now\n", want: om + key + "done now\n"},
		{name: "the log ends inside the key", log: "building\n" + pgpBegin() + pgpHeaders + wrapped, want: om + key},
		{name: "the log ends inside the checksum", log: "building\n" + pgpBegin() + pgpHeaders + wrapped + pgpSumLine, want: om + key},
		{name: "BEGIN inside the window, no END", log: filler + "building\n" + pgpBegin() + pgpHeaders + strings.Repeat(pgpBodyLine+"\n", 100), suffix: "building\n" + key},
		{name: "the window holds the whole key", log: filler + "building\n" + pgpBegin() + pgpHeaders + short + pgpSumLine + pgpEnd() + "build failed\n", suffix: "building\n" + key + "build failed\n"},
	} {
		got := priorLog(factoryWithLog(t, c.log), "r1")
		noPGPLeft(t, c.name, got)
		if c.want != "" && got != c.want {
			t.Errorf("%s: %d bytes, %.120q, want %q", c.name, len(got), got, c.want)
		}
		if c.suffix != "" && (!strings.HasPrefix(got, om) || !strings.HasSuffix(got, c.suffix) || strings.Count(got, key) != 1 || len(got) > priorLogBytes) {
			t.Errorf("%s: %d bytes, %.60q ... %.120q, want ... %q", c.name, len(got), got, got[max(0, len(got)-120):], c.suffix)
		}
	}
}

// The same logs through a real claim: the retry capsule quotes the marker line, the redacted line
// and what follows it, and none of the key.
func TestRetryCapsuleDropsPGPKey(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]"
	wrapped := strings.Repeat(pgpBodyLine+"\n", 2000)
	for _, c := range []struct{ name, log, want string }{
		{"ends inside the window", "building\n" + pgpBegin() + pgpHeaders + wrapped + pgpSumLine + pgpEnd() + "build failed\n", "[earlier output omitted]\n" + key + "\nbuild failed"},
		{"log ends inside the key", "building\n" + pgpBegin() + pgpHeaders + wrapped, "[earlier output omitted]\n" + key},
		{"whole key in the window", "building\n" + pgpBegin() + pgpHeaders + wrapped[:6500] + pgpSumLine + pgpEnd() + "build failed\n", "building\n" + key + "\nbuild failed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			priorSetup(t, "", "gates:\n  commands:\n    t: \"true\"\n")
			noResultRun(t, "r1", []byte(c.log))
			_, capsule := claimRun(t, "engineer")
			m := logBlockRe.FindStringSubmatch(capsule)
			if m == nil || m[2] != c.want {
				t.Fatalf("worker-log block %.200q, want %q in:\n%.600s", m, c.want, capsule)
			}
			noPGPLeft(t, c.name, capsule)
		})
	}
}
