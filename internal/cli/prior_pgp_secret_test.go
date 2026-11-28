package cli

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// PGP 2.x labels the armor of a private key block SECRET (RFC 4880 section 15). These tests use
// the synthetic key of prior_pgp_test.go with the label swapped at run time, so that no whole
// armor line sits in this file.
func pgpSecretBegin() string { return strings.Replace(pgpBegin(), "PRIVATE", "SECRET", 1) }
func pgpSecretEnd() string   { return strings.Replace(pgpEnd(), "PRIVATE", "SECRET", 1) }

// noPGPSecretLeft fails when any part of the synthetic key survives in got, its armor lines too.
func noPGPSecretLeft(t *testing.T, name, got string) {
	t.Helper()
	noPGPLeft(t, name, got)
	if strings.Contains(got, "PGP SECRET KEY BLOCK") {
		t.Errorf("%s: an armor line survives in the tail: %.120q", name, got)
	}
}

// A PGP 2.x SECRET KEY BLOCK written straight into worker.log, longer than the read window, does
// not reach the quoted tail: not its body, its checksum line, its headers or either armor line.
// Whichever of its armor lines the window holds, the tail has one [REDACTED PRIVATE KEY] line for
// it, and the text around it is kept.
func TestPriorLogDropsPGPSecretKey(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := worker.OmittedMarker + "\n"
	wrapped := strings.Repeat(pgpBodyLine+"\n", 2000)       // 130 000 bytes: longer than the 64 KiB window
	filler := strings.Repeat("log line 0123456789\n", 4000) // 80 000 bytes
	short := strings.Repeat(pgpBodyLine+"\n", 100)          // 6 500 bytes
	for _, c := range []struct {
		name, log string
		want      string // "" = check the shape below instead of the whole tail
		suffix    string
	}{
		{name: "the key ends inside the window", log: "building\n" + pgpSecretBegin() + pgpHeaders + wrapped + pgpSumLine + pgpSecretEnd() + "build failed\n", want: om + key + "build failed\n"},
		{name: "no checksum line", log: "building\n" + pgpSecretBegin() + "\n" + wrapped + pgpSecretEnd() + "build failed\n", want: om + key + "build failed\n"},
		{name: "the log ends inside the key", log: "building\n" + pgpSecretBegin() + pgpHeaders + wrapped, want: om + key},
		{name: "BEGIN inside the window, no END", log: filler + "building\n" + pgpSecretBegin() + pgpHeaders + strings.Repeat(pgpBodyLine+"\n", 100), suffix: "building\n" + key},
		{name: "the window holds the whole key", log: filler + "building\n" + pgpSecretBegin() + pgpHeaders + short + pgpSumLine + pgpSecretEnd() + "build failed\n", suffix: "building\n" + key + "build failed\n"},
	} {
		got := priorLog(factoryWithLog(t, c.log), "r1")
		noPGPSecretLeft(t, c.name, got)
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
func TestRetryCapsuleDropsPGPSecretKey(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]"
	wrapped := strings.Repeat(pgpBodyLine+"\n", 2000)
	for _, c := range []struct{ name, log, want string }{
		{"ends inside the window", "building\n" + pgpSecretBegin() + pgpHeaders + wrapped + pgpSumLine + pgpSecretEnd() + "build failed\n", "[earlier output omitted]\n" + key + "\nbuild failed"},
		{"whole key in the window", "building\n" + pgpSecretBegin() + pgpHeaders + wrapped[:6500] + pgpSumLine + pgpSecretEnd() + "build failed\n", "building\n" + key + "\nbuild failed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			priorSetup(t, "", "gates:\n  commands:\n    t: \"true\"\n")
			noResultRun(t, "r1", []byte(c.log))
			_, capsule := claimRun(t, "engineer")
			m := logBlockRe.FindStringSubmatch(capsule)
			if m == nil || m[2] != c.want {
				t.Fatalf("worker-log block %.200q, want %q in:\n%.600s", m, c.want, capsule)
			}
			noPGPSecretLeft(t, c.name, capsule)
		})
	}
}
