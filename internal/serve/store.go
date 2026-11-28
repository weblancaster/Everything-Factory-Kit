//go:build !windows

// Package serve is `efk serve`: an HTTPS front, behind per-device bearer tokens, for the efk verbs
// the desktop app runs. It holds no factory logic: it checks a request and runs this efk.
package serve

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io/fs"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// DefaultPort is the port `efk serve` listens on and `efk serve pair` writes by default.
const DefaultPort = 7643

const (
	certFile    = "cert.pem"
	keyFile     = "key.pem"
	clientsFile = "clients.json"
)

// Client is one paired device. Only the sha256 of its token is kept.
type Client struct {
	Name      string `json:"name"`
	SHA256    string `json:"sha256"`
	CreatedAt string `json:"created_at"`
}

type clientsDoc struct {
	Version int      `json:"version"`
	Clients []Client `json:"clients"`
}

var nameRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// ValidName reports whether s can name a paired device.
func ValidName(s string) bool { return nameRe.MatchString(s) }

// Dir is $EFK_SERVE_DIR, else ~/.efk/serve. It never falls back to a relative path.
func Dir() (string, error) {
	if v := strings.TrimSpace(os.Getenv("EFK_SERVE_DIR")); v != "" {
		return filepath.Abs(v)
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", efkerr.New("SERVE_STATE_CORRUPT", "HOME is not set; set HOME or EFK_SERVE_DIR")
	}
	return filepath.Join(home, ".efk", "serve"), nil
}

// lockDir takes an exclusive advisory lock on <dir>/serve.lock (Linux/macOS hosts only), so
// `serve`, `pair` and `revoke` never interleave certificate or clients.json writes.
func lockDir(dir string) (func(), error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "serve.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN); f.Close() }, nil
}

// Fingerprint is the lowercase hex sha256 of a certificate's DER bytes.
func Fingerprint(der []byte) string {
	s := sha256.Sum256(der)
	return hex.EncodeToString(s[:])
}

// ConnectionString is the one line a device pastes into the desktop app.
func ConnectionString(address, fp, token string) string {
	return "efk://" + address + "?fp=" + fp + "&token=" + token
}

func writePrivate(path string, b []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	if err := f.Chmod(0o600); err == nil {
		_, err = f.Write(b)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

// EnsureCert returns the server certificate and key PEM, creating a self-signed ECDSA P-256 pair
// (valid 10 years) when both files are missing. Exactly one present is SERVE_STATE_CORRUPT: a silent
// new pair would change the fingerprint and every device would see a possible interception.
// Clients pin Fingerprint; hostnames are not checked.
func EnsureCert(dir string, now time.Time) (certPEM, keyPEM []byte, fp string, err error) {
	unlock, err := lockDir(dir)
	if err != nil {
		return nil, nil, "", err
	}
	defer unlock()
	cp, kp := filepath.Join(dir, certFile), filepath.Join(dir, keyFile)
	c, cerr := os.ReadFile(cp)
	k, kerr := os.ReadFile(kp)
	if cerr == nil && kerr == nil {
		b, _ := pem.Decode(c)
		if b == nil || b.Type != "CERTIFICATE" {
			return nil, nil, "", efkerr.New("SERVE_STATE_CORRUPT", cp+" is not a PEM certificate")
		}
		if _, err := tls.X509KeyPair(c, k); err != nil {
			return nil, nil, "", efkerr.New("SERVE_STATE_CORRUPT", cp+" and "+kp+" do not match: "+err.Error())
		}
		return c, k, Fingerprint(b.Bytes), nil
	}
	cMissing, kMissing := errors.Is(cerr, fs.ErrNotExist), errors.Is(kerr, fs.ErrNotExist)
	if !(cMissing && kMissing) {
		// Exactly one exists, or a read failed for another reason (permissions): never regenerate.
		return nil, nil, "", efkerr.New("SERVE_STATE_CORRUPT", "cannot read "+cp+" and "+kp+" as a pair (one missing or unreadable)")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, nil, "", err
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "efk-serve"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.AddDate(10, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, "", err
	}
	kder, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, nil, "", err
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kder})
	if err = writePrivate(kp, keyPEM); err != nil {
		return nil, nil, "", err
	}
	if err = writePrivate(cp, certPEM); err != nil {
		return nil, nil, "", err
	}
	return certPEM, keyPEM, Fingerprint(der), nil
}

// ListClients reads clients.json; a missing file is no clients.
func ListClients(dir string) ([]Client, error) {
	b, err := os.ReadFile(filepath.Join(dir, clientsFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var d clientsDoc
	if err := json.Unmarshal(b, &d); err != nil || d.Version != 1 {
		return nil, efkerr.New("SERVE_STATE_CORRUPT", filepath.Join(dir, clientsFile)+" is not a version 1 clients file")
	}
	return d.Clients, nil
}

func saveClients(dir string, cs []Client) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(clientsDoc{Version: 1, Clients: cs}, "", "  ")
	if err != nil {
		return err
	}
	return writePrivate(filepath.Join(dir, clientsFile), append(b, '\n'))
}

func hashToken(tok string) string {
	s := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(s[:])
}

// AddClient pairs a new device and returns its token (shown once; only its hash is stored).
func AddClient(dir, name string, now time.Time) (string, error) {
	unlock, err := lockDir(dir)
	if err != nil {
		return "", err
	}
	defer unlock()
	cs, err := ListClients(dir)
	if err != nil {
		return "", err
	}
	for _, c := range cs {
		if c.Name == name {
			return "", efkerr.New("SERVE_CLIENT_EXISTS", "a device named "+name+" is already paired")
		}
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	tok := hex.EncodeToString(raw)
	cs = append(cs, Client{Name: name, SHA256: hashToken(tok), CreatedAt: now.UTC().Format(time.RFC3339)})
	return tok, saveClients(dir, cs)
}

// RevokeClient removes a paired device; its token stops working on the next request.
func RevokeClient(dir, name string) error {
	unlock, err := lockDir(dir)
	if err != nil {
		return err
	}
	defer unlock()
	cs, err := ListClients(dir)
	if err != nil {
		return err
	}
	out := cs[:0]
	found := false
	for _, c := range cs {
		if c.Name == name {
			found = true
			continue
		}
		out = append(out, c)
	}
	if !found {
		return efkerr.New("SERVE_CLIENT_UNKNOWN", "no paired device named "+name)
	}
	return saveClients(dir, out)
}

// Authorized returns the device name for token, comparing every stored hash in constant time.
// A corrupt clients.json is an error (500), never a failed sign-in.
func Authorized(dir, token string) (string, bool, error) {
	cs, err := ListClients(dir)
	if err != nil {
		return "", false, err
	}
	if len(token) != 64 {
		return "", false, nil
	}
	got := []byte(hashToken(token))
	name, ok := "", false
	for _, c := range cs {
		if subtle.ConstantTimeCompare([]byte(c.SHA256), got) == 1 {
			name, ok = c.Name, true
		}
	}
	return name, ok, nil
}
