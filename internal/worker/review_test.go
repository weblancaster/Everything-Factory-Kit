package worker

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"
)

// review #298-3: every line of a PEM block is redacted, not just BEGIN.
func TestRunRedactsWholePEM(t *testing.T) {
	skipWindows(t)
	var log bytes.Buffer
	sh := "printf -- '-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\\nQUJDREVGR0hJSktM\\n-----END PRIVATE KEY-----\\nafter\\n'"
	if _, err := Run(context.Background(), Spec{Shell: sh, Log: &log, Timeout: 10 * time.Second}); err != nil {
		t.Fatal(err)
	}
	s := log.String()
	if strings.Contains(s, "MIIEvQ") || strings.Contains(s, "QUJDREVG") || strings.Contains(s, "END PRIVATE") || !strings.Contains(s, "after\n") {
		t.Fatalf("%q", s)
	}
}
