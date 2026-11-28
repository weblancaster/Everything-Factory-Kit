package worker

import "testing"

// armor builds the BEGIN or END line of a private key of the given kind ("" for PKCS#8, which has
// no algorithm word) from halves, so that no whole armor line sits in this file.
func armor(begin bool, kind string) string {
	w := "-----BE" + "GIN "
	if !begin {
		w = "-----EN" + "D "
	}
	return w + kind + "PRIVATE KEY-----"
}

// Every kind of PEM private key is replaced as a block, with or without an algorithm word in its
// armor lines (PKCS#8 and encrypted PKCS#8 have none).
func TestLogTailStripsEveryPrivateKeyKind(t *testing.T) {
	for _, kind := range []string{"", "ENCRYPTED ", "RSA ", "EC ", "DSA ", "OPENSSH "} {
		in := "x\n" + armor(true, kind) + "\nMIIEvQIBADAN\n" + armor(false, kind) + "\nafter\n"
		if got := LogTail(in, false, 16<<10); got != "x\n[REDACTED PRIVATE KEY]\nafter\n" {
			t.Errorf("%q kind: %q -> %q", kind, in, got)
		}
	}
}

// A key flattened onto one line (a JSON log prints it so) becomes one redacted line; it does not
// open a block that swallows what follows.
func TestLogTailOneLineKey(t *testing.T) {
	in := "a\n{\"k\":\"" + armor(true, "") + "\\nMIIEvQ\\n" + armor(false, "") + "\\n\"}\nafter\n"
	if got := LogTail(in, false, 16<<10); got != "a\n[REDACTED PRIVATE KEY]\nafter\n" {
		t.Errorf("%q", got)
	}
}

// A maxBytes that cannot hold the marker line plus one byte gives no tail; one byte more lets a
// short log through whole.
func TestLogTailTinyMax(t *testing.T) {
	if got := LogTail("abc\n", false, len(OmittedMarker)+1); got != "" {
		t.Errorf("%q", got)
	}
	if got := LogTail("abc\n", false, len(OmittedMarker)+2); got != "abc\n" {
		t.Errorf("%q", got)
	}
}
