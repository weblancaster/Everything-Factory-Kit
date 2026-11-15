package effect

import (
	"context"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Runner runs a command and returns its stdout. Injectable so tests never touch a real keychain.
type Runner func(ctx context.Context, name string, args ...string) (string, error)

func execRunner(ctx context.Context, name string, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, name, args...).Output()
	return string(out), err
}

// KeychainSource reads executor secrets from the OS keychain (service "efk"), falling back
// to the daemon's own environment. Secrets are for executors only; workers never get them.
type KeychainSource struct {
	GOOS   string              // default runtime.GOOS
	Run    Runner              // default exec
	Getenv func(string) string // default os.Getenv
}

var secretName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.]*$`)

func (k KeychainSource) Get(name string) (string, error) {
	if !secretName.MatchString(name) {
		return "", efkerr.New("SECRET_NOT_FOUND", "invalid secret name "+strings.TrimSpace(name))
	}
	goos, run, getenv := k.GOOS, k.Run, k.Getenv
	if goos == "" {
		goos = runtime.GOOS
	}
	if run == nil {
		run = execRunner
	}
	if getenv == nil {
		getenv = os.Getenv
	}
	var cmd string
	var args []string
	switch goos {
	case "darwin":
		cmd, args = "security", []string{"find-generic-password", "-s", "efk", "-a", name, "-w"}
	case "linux":
		cmd, args = "secret-tool", []string{"lookup", "service", "efk", "name", name}
	}
	if cmd != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		out, err := run(ctx, cmd, args...)
		cancel()
		if v := strings.TrimRight(out, "\r\n"); err == nil && v != "" {
			return v, nil
		}
	}
	if v := getenv(name); v != "" {
		return v, nil
	}
	return "", efkerr.New("SECRET_NOT_FOUND", "secret "+name+" not in keychain (service efk) or daemon env")
}
