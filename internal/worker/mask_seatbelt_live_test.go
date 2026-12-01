//go:build unix

package worker

import (
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Live Seatbelt tests run /usr/bin/sandbox-exec and so need macOS. They are not run on Linux.
func seatbeltLiveOnly(t *testing.T) {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("sandbox-exec is macOS-only")
	}
}

// runSeatbelt runs script under the profile built from in, with the production prefix.
func runSeatbelt(t *testing.T, in seatbeltInput, env []string, script string) (string, error) {
	t.Helper()
	profile, err := seatbeltProfile(in, canonicalPath)
	if err != nil {
		t.Fatal(err)
	}
	argv := append(seatbeltPrefix(profile), "/bin/sh", "-c", script)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = append([]string{"PATH=/usr/bin:/bin"}, env...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func denied(out string) bool {
	o := strings.ToLower(out)
	return strings.Contains(o, "not permitted") || strings.Contains(o, "permission denied")
}

func TestSeatbeltLiveReadMaskedFileDenied(t *testing.T) {
	seatbeltLiveOnly(t)
	dir := t.TempDir() // /var/folders/... on macOS: a symlink to /private/var/...
	secret := filepath.Join(dir, "secret")
	if err := os.WriteFile(secret, []byte("token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("/bin/cat", secret).CombinedOutput(); err != nil || string(out) != "token" {
		t.Fatalf("control (unmasked) read: %v %q", err, out)
	}
	out, err := runSeatbelt(t, seatbeltInput{CredFiles: []string{secret}}, nil, "/bin/cat "+shq(secret))
	if err == nil || !denied(out) || strings.Contains(out, "token") {
		t.Fatalf("masked read: err=%v out=%q", err, out)
	}
}

func TestSeatbeltLiveControlDirReadOnly(t *testing.T) {
	seatbeltLiveOnly(t)
	ctl := t.TempDir()
	out, err := runSeatbelt(t, seatbeltInput{ControlDirs: []string{ctl}}, nil, "echo x > "+shq(filepath.Join(ctl, "evil")))
	if err == nil || !denied(out) {
		t.Fatalf("write into control dir: err=%v out=%q", err, out)
	}
	if _, err := os.Stat(filepath.Join(ctl, "evil")); err == nil {
		t.Fatal("the file was created")
	}
}

func TestSeatbeltLiveEnvUnset(t *testing.T) {
	seatbeltLiveOnly(t)
	env := []string{"SSH_AUTH_SOCK=/tmp/x", "GH_TOKEN=t", "KEEP=1"}
	out, err := runSeatbelt(t, seatbeltInput{}, env, `echo "[${SSH_AUTH_SOCK-unset}][${GH_TOKEN-unset}][${KEEP-unset}]"`)
	if err != nil || strings.TrimSpace(out) != "[unset][unset][1]" {
		t.Fatalf("err=%v out=%q", err, out)
	}
}

func TestSeatbeltLiveWorkspaceWritable(t *testing.T) {
	seatbeltLiveOnly(t)
	ws, ctl := t.TempDir(), t.TempDir()
	out, err := runSeatbelt(t, seatbeltInput{ControlDirs: []string{ctl}}, nil, "echo ok > "+shq(filepath.Join(ws, "f")))
	if err != nil {
		t.Fatalf("err=%v out=%q", err, out)
	}
	if b, err := os.ReadFile(filepath.Join(ws, "f")); err != nil || strings.TrimSpace(string(b)) != "ok" {
		t.Fatalf("%v %q", err, b)
	}
}

// A control-plane file that does not exist yet (a temp-HOME .gitconfig) cannot be created.
func TestSeatbeltLiveAbsentControlFileCannotBeCreated(t *testing.T) {
	seatbeltLiveOnly(t)
	home := t.TempDir()
	gitconfig := filepath.Join(home, ".gitconfig")
	out, err := runSeatbelt(t, seatbeltInput{ControlFiles: []string{gitconfig}}, nil, "echo '[core]' > "+shq(gitconfig))
	if err == nil || !denied(out) {
		t.Fatalf("create: err=%v out=%q", err, out)
	}
	if _, err := os.Lstat(gitconfig); err == nil {
		t.Fatal(".gitconfig was created")
	}
}

// A file-read/write deny does not stop connect(2); the network rule does.
func TestSeatbeltLiveAgentSocketUnreachable(t *testing.T) {
	seatbeltLiveOnly(t)
	dir, err := os.MkdirTemp("/tmp", "efk-sb-") // short: sun_path is 104 bytes on macOS
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "a.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	accepted := make(chan struct{}, 8)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted <- struct{}{}
			c.Close()
		}
	}()
	connect := "/usr/bin/nc -U " + shq(sock) + " < /dev/null"

	// Control: the same connect works without the profile.
	if out, err := exec.Command("/bin/sh", "-c", connect).CombinedOutput(); err != nil {
		t.Fatalf("control connect: %v %s", err, out)
	}
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("control: the listener saw no connection")
	}

	out, err := runSeatbelt(t, seatbeltInput{AgentSock: sock}, nil, connect)
	if err == nil {
		t.Fatalf("sandboxed connect succeeded: %q", out)
	}
	select {
	case <-accepted:
		t.Fatal("the listener saw a connection from the sandboxed child")
	case <-time.After(500 * time.Millisecond):
	}
}
