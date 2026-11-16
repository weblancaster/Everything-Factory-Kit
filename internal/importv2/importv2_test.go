package importv2

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

const v2log = `{"ts":"2026-11-10T00:00:01.000Z","seq":1,"event":"plan_added","state_version":1,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"op_id":"o1","plan_id":"p1","task_id":null,"plan_body":"# plan","plan_sha256":"x","tier":"HUMAN","status":null,"attempt":null}
{"ts":"2026-11-10T00:00:02.000Z","seq":2,"event":"plan_approved","state_version":2,"v":2,"actor":{"kind":"human","id":"h","session":"s"},"op_id":"o2","plan_id":"p1","task_id":null,"approved_via":"chat","quote_sha256":"q","status":null,"attempt":null}
{"ts":"2026-11-10T00:00:03.000Z","seq":3,"event":"task_queued","state_version":3,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"op_id":"same","plan_id":"p1","task_id":"t1","role":"engineer","tier":"HUMAN","status":"queued","attempt":null}
{"ts":"2026-11-10T00:00:04.000Z","seq":4,"event":"claimed","state_version":4,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"op_id":"same","task_id":"t1","run_id":"t1-a1","status":"claimed","attempt":1}
{"ts":"2026-11-10T00:00:05.000Z","seq":5,"event":"submitted","state_version":5,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"op_id":"same","task_id":"t1","status":"submitted","attempt":1}
{"ts":"2026-11-10T00:00:06.000Z","seq":6,"event":"review_claimed","state_version":6,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"op_id":"same","task_id":"t1","status":"submitted","attempt":1}
{"ts":"2026-11-10T00:00:07.000Z","seq":7,"event":"verified_fail","state_version":7,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"verified_fail","attempt":1}
{"ts":"2026-11-10T00:00:08.000Z","seq":8,"event":"requeued","state_version":8,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"queued","attempt":1}
{"ts":"2026-11-10T00:00:09.000Z","seq":9,"event":"claimed","state_version":9,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"claimed","attempt":2}
{"ts":"2026-11-10T00:00:10.000Z","seq":10,"event":"submitted","state_version":10,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"submitted","attempt":2}
{"ts":"2026-11-10T00:00:11.000Z","seq":11,"event":"verified_fail","state_version":11,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"verified_fail","attempt":2}
{"ts":"2026-11-10T00:00:12.000Z","seq":12,"event":"requeued","state_version":12,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"queued","attempt":2}
{"ts":"2026-11-10T00:00:13.000Z","seq":13,"event":"claimed","state_version":13,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"claimed","attempt":3}
{"ts":"2026-11-10T00:00:14.000Z","seq":14,"event":"submitted","state_version":14,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"submitted","attempt":3}
{"ts":"2026-11-10T00:00:15.000Z","seq":15,"event":"verified_pass","state_version":15,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"verified_pass","attempt":3}
{"ts":"2026-11-10T00:00:16.000Z","seq":16,"event":"blocked","state_version":16,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t1","status":"blocked","error_code":"RELEASE_HOOK_FAILED","attempt":3}
{"ts":"2026-11-10T00:00:17.000Z","seq":17,"event":"unblocked","state_version":17,"v":2,"actor":{"kind":"human","id":"h","session":"s"},"task_id":"t1","status":"verified_pass","attempt":3}
{"ts":"2026-11-10T00:00:18.000Z","seq":18,"event":"released","state_version":18,"v":2,"actor":{"kind":"human","id":"h","session":"s"},"task_id":"t1","status":"released","approved_via":"chat","attempt":3}
{"ts":"2026-11-10T00:00:19.000Z","seq":19,"event":"task_queued","state_version":19,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"plan_id":"p1","task_id":"t2","status":"queued","attempt":null}
{"ts":"2026-11-10T00:00:20.000Z","seq":20,"event":"blocked_founder","state_version":20,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t2","status":"blocked_founder","attempt":null}
{"ts":"2026-11-10T00:00:21.000Z","seq":21,"event":"task_cancelled","state_version":21,"v":2,"actor":{"kind":"human","id":"h","session":"s"},"task_id":"t2","status":"cancelled","attempt":null}
{"ts":"2026-11-10T00:00:22.000Z","seq":22,"event":"requeued","state_version":22,"v":2,"actor":{"kind":"agent","id":"a","session":"s"},"task_id":"t2","status":"queued","attempt":null}
{"ts":"2026-11-10T00:00:23.000Z","seq":23,"event":"role_approved","state_version":23,"v":2,"actor":{"kind":"human","id":"h","session":"s"},"role":"engineer","task_id":null,"status":null,"attempt":null}
`

func srcDir(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	if err := os.WriteFile(filepath.Join(d, "events.jsonl"), []byte(v2log), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "efk.yaml"), []byte(`{"name":"x"}`), 0o444); err != nil {
		t.Fatal(err)
	}
	return d
}

func boardOf(t *testing.T, dir string) board.Board {
	t.Helper()
	ctx := context.Background()
	s := store.Open(dir, store.Options{VerifySnapshot: true})
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestImportReplaysToTSStatuses(t *testing.T) {
	src, dst := srcDir(t), filepath.Join(t.TempDir(), "v3")
	before, _ := os.ReadFile(filepath.Join(src, "events.jsonl"))
	st0, _ := os.Stat(filepath.Join(src, "events.jsonl"))
	rep, err := Run(context.Background(), Options{From: src, To: dst})
	if err != nil {
		t.Fatal(err)
	}
	b := boardOf(t, dst)
	if b.Tasks["t1"].Status != board.StatusReleased || b.Tasks["t2"].Status != board.StatusCancelled {
		t.Fatalf("t1=%s t2=%s", b.Tasks["t1"].Status, b.Tasks["t2"].Status)
	}
	if b.Tasks["t1"].Attempt != 3 || b.Plans["p1"].Status != "approved" {
		t.Fatalf("%+v %+v", b.Tasks["t1"], b.Plans["p1"])
	}
	if rep.V2Lines != 23 || rep.Skipped["review_claimed"] != 1 || rep.Skipped["role_approved"] != 1 || rep.Skipped["after_cancel"] != 1 {
		t.Fatalf("%+v", rep)
	}
	after, _ := os.ReadFile(filepath.Join(src, "events.jsonl"))
	st1, _ := os.Stat(filepath.Join(src, "events.jsonl"))
	if sha256.Sum256(before) != sha256.Sum256(after) || !st0.ModTime().Equal(st1.ModTime()) {
		t.Fatal("source modified")
	}
	// anchor first, records old head
	first, _ := os.ReadFile(filepath.Join(dst, "events.jsonl"))
	line := strings.SplitN(string(first), "\n", 2)[0]
	if !strings.Contains(line, `"event":"imported_v2"`) || !strings.Contains(line, rep.V2HeadSHA256) || rep.V2HeadSHA256 == "" {
		t.Fatal(line)
	}
	if _, err := os.Stat(filepath.Join(dst, "imported", "v2-efk.yaml")); err != nil {
		t.Fatal("efk.yaml not kept", err)
	}
	// plan body went to a blob
	if _, err := os.Stat(filepath.Join(dst, "blobs", "sha256")); err != nil {
		t.Fatal(err)
	}
}

func TestImportIdempotentAndRefusesOtherLog(t *testing.T) {
	src, dst := srcDir(t), filepath.Join(t.TempDir(), "v3")
	ctx := context.Background()
	if _, err := Run(ctx, Options{From: src, To: dst}); err != nil {
		t.Fatal(err)
	}
	n := boardOf(t, dst).HeadSeq
	rep, err := Run(ctx, Options{From: src, To: dst})
	if err != nil || !rep.AlreadyImported || boardOf(t, dst).HeadSeq != n {
		t.Fatalf("%+v %v", rep, err)
	}
	other := filepath.Join(t.TempDir(), "o")
	_ = os.MkdirAll(other, 0o755)
	_ = os.WriteFile(filepath.Join(src, "..", "x"), nil, 0o644)
	if _, err := Run(ctx, Options{From: srcDir(t), To: other}); err != nil {
		t.Fatal(err)
	}
	// a different v2 source into an already-imported target
	src2 := t.TempDir()
	_ = os.WriteFile(filepath.Join(src2, "events.jsonl"), []byte(strings.SplitN(v2log, "\n", 2)[0]+"\n"), 0o644)
	if _, err := Run(ctx, Options{From: src2, To: dst}); err == nil || !strings.Contains(err.Error(), "IMPORT_TARGET_NOT_EMPTY") {
		t.Fatalf("got %v", err)
	}
}

func TestDryRunWritesNothing(t *testing.T) {
	src, dst := srcDir(t), filepath.Join(t.TempDir(), "v3")
	rep, err := Run(context.Background(), Options{From: src, To: dst, DryRun: true})
	if err != nil || rep.Statuses["released"] != 1 || rep.Statuses["cancelled"] != 1 || rep.Mapped["effect_executed"] != 1 {
		t.Fatalf("%+v %v", rep, err)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatal("dry run wrote target")
	}
}

func TestV1LinesUpcast(t *testing.T) {
	src := t.TempDir()
	v1 := `{"ts":"2024-01-01T00:00:01.000Z","seq":1,"event":"plan_added","state_version":1,"plan_id":"p1","task_id":null,"status":null,"attempt":null}
{"ts":"2024-01-01T00:00:02.000Z","seq":2,"event":"task_queued","state_version":2,"plan_id":"p1","task_id":"t1","status":"queued","attempt":null}
`
	_ = os.WriteFile(filepath.Join(src, "events.jsonl"), []byte(v1), 0o644)
	dst := filepath.Join(t.TempDir(), "v3")
	if _, err := Run(context.Background(), Options{From: src, To: dst}); err != nil {
		t.Fatal(err)
	}
	if boardOf(t, dst).Tasks["t1"].Status != board.StatusQueued {
		t.Fatal("v1 not imported")
	}
}

func TestCorruptSourceRefused(t *testing.T) {
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "events.jsonl"), []byte("{\"seq\":2}\n{\"seq\":1}\n"), 0o644)
	if _, err := Run(context.Background(), Options{From: src, To: filepath.Join(t.TempDir(), "v")}); err == nil || !strings.Contains(err.Error(), "IMPORT_SOURCE_INVALID") {
		t.Fatalf("got %v", err)
	}
}

func TestSkippedApprovalsReported(t *testing.T) {
	for _, dry := range []bool{true, false} {
		rep, err := Run(context.Background(), Options{From: srcDir(t), To: filepath.Join(t.TempDir(), "v3"), DryRun: dry})
		if err != nil {
			t.Fatal(err)
		}
		if len(rep.SkippedApprovals) != 1 {
			t.Fatalf("dry=%v %+v", dry, rep.SkippedApprovals)
		}
		a := rep.SkippedApprovals[0]
		lines := strings.Split(strings.TrimSpace(v2log), "\n")
		sum := sha256.Sum256([]byte(lines[len(lines)-1]))
		if a.Seq != 23 || a.Event != "role_approved" || a.ID != "engineer" || a.SHA256 != hex.EncodeToString(sum[:]) {
			t.Fatalf("%+v", a)
		}
	}
}

func TestStaleTempDirsRemoved(t *testing.T) {
	parent := t.TempDir()
	stale := filepath.Join(parent, ".import-v2-123")
	_ = os.Mkdir(stale, 0o755)
	old := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(stale, old, old)
	if _, err := Run(context.Background(), Options{From: srcDir(t), To: filepath.Join(parent, "v3")}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("stale temp dir kept")
	}
}
