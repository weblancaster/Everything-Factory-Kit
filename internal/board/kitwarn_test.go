package board

import (
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func TestCloneKitWarnings(t *testing.T) {
	b := New()
	b.Kit["k"] = &KitItem{ItemID: "k", Warnings: []string{"a"}}
	c := b.Clone()
	c.Kit["k"].Warnings[0] = "z"
	if b.Kit["k"].Warnings[0] != "a" {
		t.Fatal("clone aliases source")
	}
	got, err := Reduce(New(), ev(1, "kit_installed", eventlog.KitData{ItemID: "k", Warnings: []string{"w"}, Digest: "d"}))
	if err != nil || got.Kit["k"].Digest != "d" || got.Kit["k"].Warnings[0] != "w" {
		t.Fatalf("%v %+v", err, got.Kit["k"])
	}
}
