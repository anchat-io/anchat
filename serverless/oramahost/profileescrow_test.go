//go:build !wasip1

package oramahost

import (
	"encoding/base64"
	"strings"
	"testing"
)

// The escrow as a request carries it: every refusal by its own name.
func TestEscrowRefusal_eachShapeFaultByName(t *testing.T) {
	seal := func(n int, first byte) string {
		b := make([]byte, n)
		b[0] = first
		return base64.StdEncoding.EncodeToString(b)
	}
	cases := []struct {
		name   string
		suite  int
		sealed string
		want   string
	}{
		{"admissible", ProfileSuiteCurrent, seal(ProfileEscrowSealedBytes, byte(ProfileSuiteCurrent)), ""},
		{"an unknown suite", 9, seal(ProfileEscrowSealedBytes, 9), ProfileRefusedUnsupportedSuite},
		// MUTATION: accept 1535 bytes.
		{"1535 bytes", ProfileSuiteCurrent, seal(ProfileEscrowSealedBytes-1, byte(ProfileSuiteCurrent)), ReasonEscrowSize},
		{"1537 bytes", ProfileSuiteCurrent, seal(ProfileEscrowSealedBytes+1, byte(ProfileSuiteCurrent)), ReasonEscrowSize},
		{"not base64", ProfileSuiteCurrent, strings.Repeat("*", ProfileEscrowSealedBase64), ReasonEscrowSize},
		// MUTATION: accept a suite byte that differs from `suite`.
		{"a first byte that is not the suite", ProfileSuiteCurrent, seal(ProfileEscrowSealedBytes, 0), ReasonEscrowSuiteMismatch},
	}
	for _, c := range cases {
		if got := EscrowRefusal(c.suite, c.sealed); got != c.want {
			t.Errorf("%s: want %q, got %q", c.name, c.want, got)
		}
	}
}

// The writer's strict rule: a chain with a recovery key escrows every epoch.
func TestEscrowRule_theStrictRule(t *testing.T) {
	cases := []struct {
		creates, recovery, carries bool
		want                       string
	}{
		{true, true, true, ""},
		// MUTATION: the requirement dropped.
		{true, true, false, ReasonEscrowRequiredForNewEpoch},
		{false, true, false, ""},
		{false, true, true, ReasonEscrowNotAllowed},
		{true, false, false, ""},
		{false, false, false, ""},
		// MUTATION: NoRecoveryKey read as a key.
		{true, false, true, ReasonEscrowWithoutRecoveryKey},
		{false, false, true, ReasonEscrowWithoutRecoveryKey},
	}
	for _, c := range cases {
		if got := EscrowRule(c.creates, c.recovery, c.carries); got != c.want {
			t.Errorf("creates=%v recovery=%v carries=%v: want %q, got %q", c.creates, c.recovery, c.carries, c.want, got)
		}
	}
}
