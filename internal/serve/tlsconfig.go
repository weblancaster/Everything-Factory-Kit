//go:build !windows

package serve

import "crypto/tls"

// TLSConfig is the server's TLS settings: TLS 1.3 only, with the pinned self-signed pair.
func TLSConfig(pair tls.Certificate) *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{pair}}
}
