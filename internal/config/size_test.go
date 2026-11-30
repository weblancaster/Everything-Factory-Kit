package config

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestParseSize(t *testing.T) {
	for in, want := range map[string]int64{"0": 0, "512": 512, "1K": 1 << 10, "256M": 256 << 20, "2G": 2 << 30, "1T": 1 << 40} {
		if got, err := ParseSize(in); err != nil || got != want {
			t.Errorf("ParseSize(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	for _, in := range []string{"", "M", "1.5G", "-1G", "1g", "1MB", " 1G", "99999999999T", "99999999999999999999"} {
		if _, err := ParseSize(in); err == nil {
			t.Errorf("ParseSize(%q) succeeded", in)
		}
	}
}

func TestDaemonLimitsValidation(t *testing.T) {
	for _, tc := range []struct{ yaml, code, msg string }{
		{"limits: {daemon_memory_max: 256M}\n", "", ""},
		{`limits: {daemon_memory_max: "268435456"}
`, "", ""},
		{"limits: {daemon_memory_max: 4G, daemon_tasks_max: 32}\n", "", ""},
		{"limits: {}\n", "", ""},
		{"limits: {daemon_memory_max: 255M}\n", "CONFIG_INVALID", "256M minimum"},
		{`limits: {daemon_memory_max: "1G1"}
`, "CONFIG_INVALID", "daemon_memory_max"},
		{`limits: {daemon_memory_max: "1.5G"}
`, "CONFIG_INVALID", "daemon_memory_max"},
		{"limits: {daemon_tasks_max: 31}\n", "CONFIG_INVALID", "daemon_tasks_max"},
		{"limits: {daemon_tasks_max: 0}\n", "CONFIG_INVALID", "daemon_tasks_max"},
		{"limits: {worker_stall_timeout: 1m}\n", "", ""},
		{"limits: {worker_stall_timeout: 90m}\n", "", ""},
		{"limits: {worker_stall_timeout: 59s}\n", "CONFIG_INVALID", "1m minimum"},
		{"limits: {worker_stall_timeout: 10}\n", "CONFIG_INVALID", "worker_stall_timeout"},
		{"limits: {worker_stall_timeout: soon}\n", "CONFIG_INVALID", "worker_stall_timeout"},
	} {
		_, err := Parse("efk.yaml", []byte(tc.yaml), Options{})
		if tc.code == "" {
			if err != nil {
				t.Errorf("%q: %v", tc.yaml, err)
			}
			continue
		}
		e, ok := err.(*efkerr.Error)
		if !ok || e.Code != tc.code || !strings.Contains(e.Message, tc.msg) {
			t.Errorf("%q: got %v; want %s containing %q", tc.yaml, err, tc.code, tc.msg)
		}
	}
}
