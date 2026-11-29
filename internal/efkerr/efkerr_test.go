package efkerr

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestKnownCode(t *testing.T) {
	var b bytes.Buffer
	if Write(&b, New("BOARD_LOCKED", "busy")) != 75 {
		t.Fatal("want 75")
	}
	var got map[string]string
	if err := json.Unmarshal(b.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["error_code"] != "BOARD_LOCKED" || got["remediation"] == "" {
		t.Fatalf("%v", got)
	}
}

func TestPlainErrorIsInternal(t *testing.T) {
	var b bytes.Buffer
	if Write(&b, errors.New("boom")) != 1 {
		t.Fatal("want 1")
	}
}

// guardRoots are the source trees the remediation guard scans (relative to this package).
var guardRoots = []string{"..", "../../cmd"}

func TestGuardScansCmd(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "cmd"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "cmd", "x.go"), []byte("efkerr"+`.New("FAKE_CODE_X", "")`), 0o644); err != nil {
		t.Fatal(err)
	}
	missing, err := missingRemediations([]string{filepath.Join(dir, "cmd")})
	if err != nil || len(missing) != 1 {
		t.Fatalf("missing=%v err=%v", missing, err)
	}
	found := false
	for _, r := range guardRoots {
		if filepath.Clean(r) == filepath.Clean("../../cmd") {
			found = true
		}
	}
	if !found {
		t.Fatalf("guard roots %v do not include cmd/", guardRoots)
	}
}

func missingRemediations(roots []string) ([]string, error) {
	re := regexp.MustCompile(`efkerr\.New\("([A-Z_]+)"`)
	var out []string
	for _, root := range roots {
		err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, ".go") {
				return err
			}
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			for _, m := range re.FindAllSubmatch(b, -1) {
				if remediations[string(m[1])] == "" {
					out = append(out, p+": "+string(m[1]))
				}
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func TestAllCodesHaveRemediation(t *testing.T) {
	missing, err := missingRemediations(guardRoots)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range missing {
		t.Errorf("%s has no remediation", m)
	}
}

func TestFormatNewerHasRemediation(t *testing.T) {
	if remediations["FORMAT_NEWER"] == "" || remediations["UPGRADE_BLOCKED"] == "" {
		t.Fatal("missing remediation")
	}
}

// SANDBOX_UNAVAILABLE tells how to make masking work or how to turn it off, and docs/reference.md
// carries the same remediation.
func TestSandboxUnavailableRemediation(t *testing.T) {
	r := remediations["SANDBOX_UNAVAILABLE"]
	for _, want := range []string{"bubblewrap", "bwrap --bind / / --dev /dev --proc /proc -- true", "sandbox.mask_credentials: false", "efk apply"} {
		if !strings.Contains(r, want) {
			t.Errorf("remediation lacks %q: %s", want, r)
		}
	}
	doc, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(doc), "| `SANDBOX_UNAVAILABLE` |") || !strings.Contains(string(doc), r+" |") {
		t.Fatal("docs/reference.md error table lacks the SANDBOX_UNAVAILABLE row with its remediation")
	}
}

// PACK_NOT_AVAILABLE now comes from init alone, for an intent an older efk wrote (the interview no
// longer asks for packs). Its remediation names the way out, the interview's own verbs and then
// discover and init again, never a packs question, and docs/reference.md's error table carries the
// same text.
func TestPackNotAvailableRemediation(t *testing.T) {
	r := remediations["PACK_NOT_AVAILABLE"]
	for _, want := range []string{"efk interview next", "efk interview done", "efk discover", "efk init"} {
		if !strings.Contains(r, want) {
			t.Errorf("remediation lacks %q: %s", want, r)
		}
	}
	if strings.Contains(r, "answer packs") {
		t.Errorf("remediation still sends the human to a packs question: %s", r)
	}
	doc, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	if row := "| `PACK_NOT_AVAILABLE` | " + r + " |"; !strings.Contains(string(doc), row) {
		t.Fatalf("docs/reference.md lacks the row %q", row)
	}
}

// INTENT_INVALID no longer asks for a pack (an intent names none), and docs/reference.md's error
// table carries the same text.
func TestIntentInvalidRemediation(t *testing.T) {
	r := remediations["INTENT_INVALID"]
	if strings.Contains(r, "at least one pack") {
		t.Errorf("remediation still requires a pack: %s", r)
	}
	doc, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	if row := "| `INTENT_INVALID` | " + r + " |"; !strings.Contains(string(doc), row) {
		t.Fatalf("docs/reference.md lacks the row %q", row)
	}
}

// efk wait exits 124 on WAIT_TIMEOUT (as timeout(1) does), 3 on WAIT_UNREACHABLE and 4 on
// WAIT_NEEDS_HUMAN, and the reference's error table carries all three remediations verbatim.
func TestWaitCodes(t *testing.T) {
	doc, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		code string
		exit int
	}{{"WAIT_TIMEOUT", 124}, {"WAIT_UNREACHABLE", 3}, {"WAIT_NEEDS_HUMAN", 4}} {
		if got := Write(&bytes.Buffer{}, New(c.code, "x")); got != c.exit || remediations[c.code] == "" {
			t.Errorf("%s: exit %d remediation %q", c.code, got, remediations[c.code])
		}
		if row := "| `" + c.code + "` | " + remediations[c.code] + " |"; !strings.Contains(string(doc), row) {
			t.Errorf("docs/reference.md lacks the row %q", row)
		}
	}
}
