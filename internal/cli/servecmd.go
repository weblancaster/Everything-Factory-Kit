//go:build !windows

package cli

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"os/user"
	"regexp"
	"strconv"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
	"github.com/weblancaster/Everything-Factory-Kit/internal/serve"
)

const serveUsage = "efk serve [--listen HOST:PORT] [--allow-public] | efk serve pair --name N [--address HOST:PORT] | efk serve clients | efk serve revoke <name>"

// Serve implements `efk serve`: the HTTPS front the desktop app uses from another computer.
func Serve(args []string, out, errw io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot run or pair efk serve")
	}
	if len(args) > 0 {
		switch args[0] {
		case "pair":
			return servePair(args[1:], out, errw)
		case "clients":
			if len(args) != 1 {
				return efkerr.New("USAGE", serveUsage)
			}
			dir, err := serve.Dir()
			if err != nil {
				return err
			}
			cs, err := serve.ListClients(dir)
			if err != nil {
				return err
			}
			rows := make([]map[string]string, 0, len(cs))
			for _, c := range cs {
				rows = append(rows, map[string]string{"name": c.Name, "created_at": c.CreatedAt})
			}
			return writeJSON(out, map[string]any{"clients": rows})
		case "revoke":
			if len(args) != 2 {
				return efkerr.New("USAGE", serveUsage)
			}
			dir, err := serve.Dir()
			if err != nil {
				return err
			}
			if err := serve.RevokeClient(dir, args[1]); err != nil {
				return err
			}
			return writeJSON(out, map[string]any{"ok": true})
		}
	}
	return serveRun(args, out, errw)
}

func servePair(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("serve pair", flag.ContinueOnError)
	fs.SetOutput(errw)
	host, _ := os.Hostname()
	name := fs.String("name", "", "name of the device being paired")
	address := fs.String("address", net.JoinHostPort(host, strconv.Itoa(serve.DefaultPort)), "HOST:PORT the device connects to")
	if err := fs.Parse(args); err != nil || fs.NArg() != 0 || !serve.ValidName(*name) {
		return efkerr.New("USAGE", serveUsage+" (--name: 1-64 of A-Z a-z 0-9 . _ -)")
	}
	h, port, err := net.SplitHostPort(*address)
	if n, perr := strconv.Atoi(port); err != nil || !validPairHost(h) || perr != nil || n < 1 || n > 65535 {
		return efkerr.New("USAGE", "--address must be HOST:PORT: an ASCII host name, IPv4 or [IPv6] and a port 1-65535")
	}
	dir, err := serve.Dir()
	if err != nil {
		return err
	}
	_, _, fp, err := serve.EnsureCert(dir, time.Now())
	if err != nil {
		return err
	}
	tok, err := serve.AddClient(dir, *name, time.Now())
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{
		"name":        *name,
		"fingerprint": fp,
		"connection":  serve.ConnectionString(*address, fp, tok),
		"note":        "Shown once. Paste it into the desktop app's Connection dialog on " + *name + ". `efk serve revoke " + *name + "` cuts it off.",
	})
}

// exposureWarning is the stderr line for a listener other computers can reach; "" on loopback.
func exposureWarning(addr net.Addr, user string) string {
	if t, ok := addr.(*net.TCPAddr); ok && t.IP.IsLoopback() {
		return ""
	}
	return "efk serve: listening on " + addr.String() + ": every paired device can run any command as " + user + " on this computer. Prefer a VPN (e.g. Tailscale) over a router port-forward.\n"
}

// pairHostRe is an ASCII DNS name (labels of letters, digits and inner hyphens), the only
// non-IP host the app's connection-string parser keeps verbatim.
var pairHostRe = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$`)

func validPairHost(h string) bool {
	return net.ParseIP(h) != nil || (len(h) <= 253 && pairHostRe.MatchString(h))
}

func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return "your user"
}

func registryRoots() ([]string, error) {
	f, err := registry.Read()
	if err != nil {
		return nil, err
	}
	roots := make([]string, 0, len(f.Factories))
	for _, e := range f.Factories {
		roots = append(roots, e.Root)
	}
	return roots, nil
}

func serveRun(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(errw)
	listen := fs.String("listen", "127.0.0.1:"+strconv.Itoa(serve.DefaultPort), "HOST:PORT to listen on")
	allowPublic := fs.Bool("allow-public", false, "accept clients from public IP addresses (default: loopback, LAN, link-local, ULA and CGNAT/Tailscale only)")
	if err := fs.Parse(args); err != nil || fs.NArg() != 0 {
		return efkerr.New("USAGE", serveUsage)
	}
	self := efkThisPath()
	if self == "" {
		return efkerr.New("SERVE_STATE_CORRUPT", "cannot resolve this efk's own path")
	}
	dir, err := serve.Dir()
	if err != nil {
		return err
	}
	certPEM, keyPEM, fp, err := serve.EnsureCert(dir, time.Now())
	if err != nil {
		return err
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return efkerr.New("SERVE_STATE_CORRUPT", err.Error())
	}
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return efkerr.New("SERVE_LISTEN_FAILED", err.Error())
	}
	defer ln.Close()
	host, _ := os.Hostname()
	if w := exposureWarning(ln.Addr(), currentUser()); w != "" {
		_, _ = io.WriteString(errw, w)
	}
	srv := &http.Server{
		Handler: serve.Handler(serve.Config{
			Dir:      dir,
			Identity: serve.Identity{V: 1, EfkBin: self, Version: Version, Build: readEfkBuild(self).label, Hostname: host},
			Roots:    registryRoots,
			Exec:     serve.Exec,
			Now:      time.Now,
			Log:      errw,

			AllowPublic: *allowPublic,
		}),
		ReadHeaderTimeout: 10 * time.Second,
		TLSConfig:         serve.TLSConfig(pair),
	}
	if err := writeJSON(out, map[string]any{"listening": ln.Addr().String(), "fingerprint": fp, "dir": dir}); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		// Wait for in-flight commands (they run up to 10 min) so a restart never cuts a write short.
		sctx, cancel := context.WithTimeout(context.Background(), 11*time.Minute)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	if err := srv.ServeTLS(ln, "", ""); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return efkerr.New("SERVE_LISTEN_FAILED", err.Error())
	}
	return nil
}
