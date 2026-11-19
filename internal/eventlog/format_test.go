package eventlog

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeV(t *testing.T, p string, v int) []byte {
	t.Helper()
	b := []byte(`{"v":` + string(rune('0'+v)) + `,"seq":1}` + "\n")
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestMigrateOlderBacksUp(t *testing.T) {
	old := migrations
	defer func() { migrations = old }()
	migrations = map[int]func(string) error{2: func(p string) error {
		return os.WriteFile(p, []byte("migrated\n"), 0o644)
	}}
	dir := t.TempDir()
	p := filepath.Join(dir, "events.jsonl")
	orig := writeV(t, p, 2)
	bk, err := Migrate(p, filepath.Join(dir, "backups"), time.Unix(0, 0))
	if err != nil || bk == "" {
		t.Fatalf("%q %v", bk, err)
	}
	got, _ := os.ReadFile(filepath.Join(bk, "events.jsonl"))
	if string(got) != string(orig) {
		t.Fatalf("backup %q", got)
	}
	if b, _ := os.ReadFile(p); string(b) != "migrated\n" {
		t.Fatalf("log %q", b)
	}
}

func TestMigrateMissingStepLeavesLog(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "events.jsonl")
	orig := writeV(t, p, 1)
	if _, err := Migrate(p, filepath.Join(dir, "backups"), time.Now()); err == nil {
		t.Fatal("want error")
	}
	if b, _ := os.ReadFile(p); string(b) != string(orig) {
		t.Fatal("log changed")
	}
	if _, err := os.Stat(filepath.Join(dir, "backups")); err == nil {
		t.Fatal("backup made without migration")
	}
}

func TestNewerFormatRefusedNoWrite(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "events.jsonl")
	orig := writeV(t, p, FormatVersion+1)
	if _, err := Migrate(p, filepath.Join(dir, "backups"), time.Now()); !errors.Is(err, ErrFormatNewer) {
		t.Fatalf("migrate %v", err)
	}
	e := Event{V: FormatVersion, Seq: 2, Type: "task_queued"}
	if _, err := Append(context.Background(), p, &e, ""); !errors.Is(err, ErrFormatNewer) || !strings.Contains(err.Error(), "FORMAT_NEWER") {
		t.Fatalf("append %v", err)
	}
	if err := ReadFrom(context.Background(), p, 0, "", 0, func(Event, int64) error { return nil }); !errors.Is(err, ErrFormatNewer) {
		t.Fatalf("read %v", err)
	}
	if b, _ := os.ReadFile(p); string(b) != string(orig) {
		t.Fatal("log written")
	}
	if _, err := os.Stat(filepath.Join(dir, "backups")); err == nil {
		t.Fatal("backup dir created")
	}
}
