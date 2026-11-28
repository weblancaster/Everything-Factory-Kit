package worker

import (
	"strings"
	"testing"
)

// #552 widened the armor expressions to PGP 2.x SECRET, any letter case and runs of spaces.
// TestLogTailGluedArmorLines (logtail_glued_test.go) builds its glued keys in the plain spelling;
// these are the same shapes in the other spellings, with the helpers of that file. The state rules
// do not look at how an armor line is spelled, only at where the expressions find it.
func TestLogTailGluedArmorSpellings(t *testing.T) {
	m, om := "[REDACTED PRIVATE KEY]\n", OmittedMarker+"\n"
	b1, e1 := armor(true, "RSA "), armor(false, "RSA ")
	b2, e2 := armor(true, "EC "), armor(false, "EC ")
	pb, pe := pgpArmor(true, "PRIVATE"), pgpArmor(false, "PRIVATE")
	sb, se := strings.Replace(pb, "PRIVATE", "SECRET", 1), strings.Replace(pe, "PRIVATE", "SECRET", 1)
	one, two := gluedBody("ONE", 3), gluedBody("TWO", 3)
	low := strings.ToLower
	spaced := func(a string) string {
		return strings.Replace(strings.TrimSuffix(a, "-----"), "PRIVATE KEY", "PRIVATE   KEY  ", 1) + "-----"
	}
	secret := func(body string) string { return gluedPEM(sb, se, gluedPGPHead+body+gluedPGPSum) }
	lower1, lower2 := gluedPEM(low(b1), low(e1), one), gluedPEM(low(b2), low(e2), two)
	for _, c := range []struct {
		name, in string
		cut      bool
		want     string
	}{
		{"PGP 2.x SECRET END then SECRET BEGIN", "before\n" + secret(one) + secret(two) + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"lower case armor lines", "before\n" + lower1 + lower2 + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"a lower case END run into an upper case SECRET BEGIN", "before\n" + gluedPEM(b1, low(e1), one) + secret(two) + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"runs of spaces in the armor lines", "before\n" + gluedPEM(spaced(b1), spaced(e1), one) + gluedPEM(spaced(b2), spaced(e2), two) + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"a one-line lower case key, then a SECRET BEGIN", "a\n" + low(b1) + "MIIEvQ" + low(e1) + secret(two) + "\nafter\n", false, "a\n" + m + "after\n"},
		{"cut window opens on a lower case glued line", "ial line\n" + low(e1) + lower2 + "\nafter\n", true, om + m + m + "after\n"},
		{"cut window opens in a SECRET key whose END is run into a SECRET BEGIN", "ial line\n" + gluedPGPHead + one + gluedPGPSum + se + secret(two) + "\nafter\n", true, om + m + m + "after\n"},
	} {
		got := LogTail(c.in, c.cut, 16<<10)
		if got != c.want {
			t.Errorf("%s:\ngot  %.300q\nwant %.300q", c.name, gluedShow(got), gluedShow(c.want))
		}
		if left := gluedLeft(got); len(left) > 0 {
			t.Errorf("%s: survives in the tail: %q", c.name, left)
		}
	}
}
