package eventlog

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

// FormatVersion is the event-log format this binary reads and writes.
const FormatVersion = 3

// ErrFormatNewer means the log was written by a newer efk; nothing is read past it or written.
var ErrFormatNewer = errors.New("FORMAT_NEWER")

// migrations maps a format version to the step that upgrades the log file at path to the next
// version. Steps must be additive and are only run after the log has been backed up.
var migrations = map[int]func(path string) error{}

// Format returns the format version recorded on the first line of the log (0 for a missing or
// empty log). A torn first line is treated as empty; Append repairs it.
func Format(path string) (int, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer f.Close()
	b, err := bufio.NewReaderSize(f, 64*1024).ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return 0, err
	}
	if len(b) == 0 || b[len(b)-1] != '\n' {
		return 0, nil
	}
	var h struct {
		V int `json:"v"`
	}
	if json.Unmarshal(b, &h) != nil {
		return 0, fmt.Errorf("%w: first line", ErrCorrupt)
	}
	return h.V, nil
}

// CheckFormat returns an error wrapping ErrFormatNewer when the log is newer than this binary.
func CheckFormat(path string) error {
	v, err := Format(path)
	if err != nil {
		return err
	}
	if v > FormatVersion {
		return fmt.Errorf("%w: log format v%d, this efk understands up to v%d", ErrFormatNewer, v, FormatVersion)
	}
	return nil
}

// Migrate upgrades an older log to FormatVersion. Before any change it copies the log to
// backupRoot/<ts>/events.jsonl and returns that directory. A current or missing log is a no-op
// (empty backup); a newer log returns ErrFormatNewer without writing anything.
func Migrate(path, backupRoot string, now time.Time) (backup string, err error) {
	v, err := Format(path)
	if err != nil || v == 0 || v == FormatVersion {
		return "", err
	}
	if v > FormatVersion {
		return "", CheckFormat(path)
	}
	for i := v; i < FormatVersion; i++ {
		if migrations[i] == nil {
			return "", fmt.Errorf("%w: no migration from log format v%d", ErrCorrupt, i)
		}
	}
	backup = filepath.Join(backupRoot, now.UTC().Format("20060102T150405Z"))
	if err := os.MkdirAll(backup, 0o755); err != nil {
		return "", err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(backup, filepath.Base(path)), b, 0o644); err != nil {
		return "", err
	}
	for i := v; i < FormatVersion; i++ {
		if err := migrations[i](path); err != nil {
			return backup, fmt.Errorf("migrate log v%d: %w (backup in %s)", i, err, backup)
		}
	}
	return backup, nil
}
