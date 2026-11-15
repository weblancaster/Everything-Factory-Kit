package store

import (
	"reflect"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

func TestSnapshotRoundTrip(t *testing.T) {
	dir := t.TempDir()
	b := board.New()
	b.Tasks["t1"] = &board.Task{TaskID: "t1", Status: board.StatusQueued}
	b.HeadSeq, b.StateVersion = 3, 3
	want := Snapshot{Seq: 3, Offset: 100, Hash: "abc", Board: b}
	if err := SaveSnapshot(dir, want); err != nil {
		t.Fatal(err)
	}
	got, err := LoadSnapshot(dir, 100)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%v\n%+v\n%+v", err, got, want)
	}
}

func TestSnapshotBeyondLogIsEmpty(t *testing.T) {
	dir := t.TempDir()
	if err := SaveSnapshot(dir, Snapshot{Seq: 3, Offset: 100, Hash: "abc", Board: board.New()}); err != nil {
		t.Fatal(err)
	}
	got, err := LoadSnapshot(dir, 99)
	if err != nil || got.Offset != 0 || got.Seq != 0 || got.Board.Tasks == nil {
		t.Fatalf("%v %+v", err, got)
	}
}

func TestSnapshotMissingIsEmpty(t *testing.T) {
	got, err := LoadSnapshot(t.TempDir(), 0)
	if err != nil || got.Offset != 0 || got.Board.Tasks == nil {
		t.Fatalf("%v %+v", err, got)
	}
}
