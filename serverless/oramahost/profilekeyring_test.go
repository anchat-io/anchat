package oramahost

import (
	"encoding/base64"
	"strings"
	"testing"
)

// What a gateway can see of a keyring it cannot read (profilekeyring.go).
func TestKeyringRefusal_isWhatAGatewayCanSee(t *testing.T) {
	ok := base64.StdEncoding.EncodeToString(make([]byte, 64))
	cases := []struct {
		name  string
		suite int
		ct    string
		want  string
	}{
		{"an honest keyring", ProfileSuiteCurrent, ok, ""},
		{"an unknown suite is refused by name", 9, ok, ProfileRefusedUnsupportedSuite},
		// MUTATION: the registry not asked — suite 2 named as unknown, the client says wrong scope.
		{"a session suite is the wrong scope", SuiteSparsePQ, ok, ReasonWrongScope},
		{"no suite is refused by name too", 0, ok, ProfileRefusedUnsupportedSuite},
		{"not base64", ProfileSuiteCurrent, "!!!", ReasonKeyringUnreadable},
		{"too short to be a box", ProfileSuiteCurrent, base64.StdEncoding.EncodeToString([]byte("short")), ReasonKeyringUnreadable},
		{"past the bound", ProfileSuiteCurrent, strings.Repeat("A", MaxKeyringBase64+4), ReasonKeyringTooLarge},
		{"at the bound is still read", ProfileSuiteCurrent, strings.Repeat("A", MaxKeyringBase64), ""},
	}
	for _, c := range cases {
		if got := KeyringRefusal(c.suite, c.ct); got != c.want {
			t.Errorf("%s: refused as %q, want %q", c.name, got, c.want)
		}
	}
}
