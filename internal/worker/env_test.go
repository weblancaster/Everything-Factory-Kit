package worker

import (
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestEnv(t *testing.T) {
	parent := []string{"PATH=/bin", "HOME=/h", "GH_TOKEN=x", "EFK_RUN_ID=parent", "MALFORMED"}
	got, err := Env(parent, []string{"PATH", "HOME", "MISSING", "EFK_RUN_ID"}, nil, map[string]string{"EFK_RUN_ID": "r1", "GH_CONFIG_DIR": "/run/gh"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"EFK_RUN_ID=r1", "GH_CONFIG_DIR=/run/gh", "HOME=/h", "PATH=/bin"}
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

// Workers never get GH_* (even when allowlisted) and gh inside a worker sees an empty config dir,
// so it cannot reach the user's ambient gh login.
func TestEnvIsolatesGH(t *testing.T) {
	parent := []string{"PATH=/bin", "GH_TOKEN=x", "GH_HOST=h", "GITHUB_TOKEN=y", "GH_CONFIG_DIR=/real"}
	got, err := Env(parent, []string{"PATH", "GH_TOKEN", "GH_HOST", "GITHUB_TOKEN", "GH_CONFIG_DIR"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	var cfg string
	for _, kv := range got {
		k, v, _ := strings.Cut(kv, "=")
		switch {
		case k == "GH_CONFIG_DIR":
			cfg = v
		case strings.HasPrefix(k, "GH_") || k == "GITHUB_TOKEN":
			t.Fatalf("worker got %s", kv)
		}
	}
	if cfg == "" || cfg == "/real" {
		t.Fatalf("GH_CONFIG_DIR=%q", cfg)
	}
	if ents, err := os.ReadDir(cfg); err != nil || len(ents) != 0 {
		t.Fatalf("config dir not an empty dir: %v %v", ents, err)
	}
}
