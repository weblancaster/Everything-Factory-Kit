package harness

import "testing"

func TestBuiltinAdaptersHaveNoUnverifiedAuthProbe(t *testing.T) {
	for _, id := range IDs() {
		a, err := Get(id)
		if err != nil {
			t.Fatal(err)
		}
		if p := AuthProbe(a); p != nil {
			t.Errorf("%s: auth probe %v is unverified; it must stay nil until checked against a real binary", id, p.Argv)
		}
	}
}

func TestCheckProbeDenylist(t *testing.T) {
	refused := [][]string{
		{"pi", "auth", "print-api-key"},
		{"pi", "auth", "print-bearer-token"},
		{"/usr/local/bin/pi", "auth", "print-anything"},
		{"/usr/local/bin/PI", "auth", "print-anything"},
		{"pi.exe", "auth", "print-anything"},
		{"pi", "auth", "PRINT-API-KEY"},
		{"other", "print-api-key"},
		{"other", "x", "print-bearer-token"},
		nil,
		{},
		{" "},
	}
	for _, argv := range refused {
		if err := CheckProbe(&ProbeSpec{Argv: argv}); err == nil {
			t.Errorf("%v: allowed", argv)
		}
	}
	if err := CheckProbe(nil); err == nil {
		t.Error("nil probe allowed")
	}
	for _, argv := range [][]string{{"claude", "auth", "status"}, {"pi", "auth", "status"}, {"pi", "--version"}} {
		if err := CheckProbe(&ProbeSpec{Argv: argv}); err != nil {
			t.Errorf("%v: %v", argv, err)
		}
	}
}
