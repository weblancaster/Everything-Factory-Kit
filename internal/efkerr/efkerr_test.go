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

func TestAllCodesHaveRemediation(t *testing.T) {
	re := regexp.MustCompile(`efkerr\.New\("([A-Z_]+)"`)
	err := filepath.WalkDir("..", func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".go") {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for _, m := range re.FindAllSubmatch(b, -1) {
			if remediations[string(m[1])] == "" {
				t.Errorf("%s: code %s has no remediation", p, m[1])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
