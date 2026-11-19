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
