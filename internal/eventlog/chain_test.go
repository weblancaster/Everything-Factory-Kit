package eventlog

import (
	"testing"
	"time"
)

func chain3(t *testing.T) []Event {
	t.Helper()
	var es []Event
	prev := ""
	for i := 1; i <= 3; i++ {
		e := Event{V: 3, Seq: uint64(i), TS: time.Unix(int64(i), 0).UTC(), Type: "task_queued", Actor: Actor{Kind: "human", ID: "u"}}
		if err := Seal(&e, prev); err != nil {
			t.Fatal(err)
		}
		prev = e.Hash
		es = append(es, e)
	}
	return es
}

func TestChainVerifies(t *testing.T) {
	es := chain3(t)
	prev := ""
	for _, e := range es {
		if !VerifyLink(e, prev) {
			t.Fatalf("seq %d did not verify", e.Seq)
		}
		prev = e.Hash
	}
}

func TestEditBreaksChain(t *testing.T) {
	es := chain3(t)
	es[1].Actor.ID = "mallory"
	if VerifyLink(es[1], es[0].Hash) {
		t.Fatal("edited event verified")
	}
}

func TestDropBreaksChain(t *testing.T) {
	es := chain3(t)
	if VerifyLink(es[2], es[0].Hash) {
		t.Fatal("dropped event not detected")
	}
}
