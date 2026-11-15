package worker

import (
	"errors"
	"reflect"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestEnv(t *testing.T) {
	parent := []string{"PATH=/bin", "HOME=/h", "GH_TOKEN=x", "EFK_RUN_ID=parent", "MALFORMED"}
	got, err := Env(parent, []string{"PATH", "HOME", "MISSING", "EFK_RUN_ID"}, nil, map[string]string{"EFK_RUN_ID": "r1"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"EFK_RUN_ID=r1", "HOME=/h", "PATH=/bin"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestEnvRejectsSecret(t *testing.T) {
	_, err := Env([]string{"MERGE_TOKEN=s"}, []string{"PATH", "MERGE_TOKEN"}, map[string]string{"MERGE_TOKEN": "git.merge_pr"}, nil)
	var e *efkerr.Error
	if !errors.As(err, &e) || e.Code != "EFFECT_SECRET_IN_WORKER_ENV" {
		t.Fatalf("got %v", err)
	}
}
