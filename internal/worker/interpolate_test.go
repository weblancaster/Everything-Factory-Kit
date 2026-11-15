package worker

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestShq(t *testing.T) {
	if got := Shq("it's"); got != `'it'\''s'` {
		t.Fatal(got)
	}
}

func TestInterpolateUnknownUntouched(t *testing.T) {
	got := Interpolate("run {capsule_path} {nope} {model}", Vars{CapsulePath: "/c.md", Model: "m"})
	if got != "run '/c.md' {nope} 'm'" {
		t.Fatal(got)
	}
}

func TestInterpolateInjection(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("sh only")
	}
	dir := t.TempDir()
	sentinel := filepath.Join(dir, "sentinel")
	if err := os.WriteFile(sentinel, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	evil := "'; rm -rf " + sentinel + " #"
	cmd := Interpolate("printf %s {capsule_path}", Vars{CapsulePath: evil})
	out, err := exec.Command("sh", "-c", cmd).Output()
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != evil {
		t.Fatalf("printed %q", out)
	}
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatal("sentinel removed: injection ran")
	}
	if Interpolate("{root}", Vars{Root: "'; rm -rf / #"}) != `''\''; rm -rf / #'` {
		t.Fatal("root not quoted")
	}
}
