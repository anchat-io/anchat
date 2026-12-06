//go:build !wasip1

package oramahost

import "strings"

// TestPepperHex is the USERNAME_PEPPER the function tests install: 32 bytes of
// 0x5a, the pepper of the shared vectors (tests/vectors/profile-v2.json), so a
// tag a Go test computes is the tag the TypeScript side computes.
var TestPepperHex = strings.Repeat("5a", UsernamePepperBytes)

// SetTestPepper installs the test pepper in the mock host's secrets. Call it
// after ResetHost, which empties them.
func SetTestPepper() { Host.Secrets[UsernamePepperSecret] = TestPepperHex }

// TestPepper is the pepper as the function reads it.
func TestPepper() []byte {
	p, err := ParseUsernamePepper(TestPepperHex)
	if err != nil {
		panic(err)
	}
	return p
}
