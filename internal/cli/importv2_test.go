package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestImportV2Verb(t *testing.T) {
	Register("import-v2", ImportV2)
	Register("board", Board)
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "events.jsonl"), []byte(`{"ts":"2024-01-01T00:00:01.000Z","seq":1,"event":"plan_added","state_version":1,"plan_id":"p1","task_id":null}
{"ts":"2024-01-01T00:00:02.000Z","seq":2,"event":"task_queued","state_version":2,"plan_id":"p1","task_id":"t1","status":"queued"}
{"ts":"2024-01-01T00:00:03.000Z","seq":3,"event":"role_approved","state_version":3,"role":"engineer","task_id":null}
`), 0o644)
	dst := filepath.Join(t.TempDir(), "v3")
	if c, _, e := run(t, nil, "import-v2", "--from", src); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
	c, out, e := run(t, nil, "import-v2", "--from", src, "--to", dst, "--dry-run")
	if c != 0 || !strings.Contains(out, `"dry_run":true`) || !strings.Contains(out, `"skipped_approvals":[{"seq":3,"event":"role_approved","id":"engineer"`) || !strings.Contains(e, "skipped approvals") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatal("dry run wrote")
	}
	if c, out, e = run(t, nil, "import-v2", "--from", src, "--to", dst); c != 0 || !strings.Contains(out, `"v3_events":3`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, out, _ = run(t, nil, "import-v2", "--from", src, "--to", dst); c != 0 || !strings.Contains(out, `"already_imported":true`) {
		t.Fatalf("%d %s", c, out)
	}
	if c, out, e = run(t, nil, "board", "--dir", dst); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
}
