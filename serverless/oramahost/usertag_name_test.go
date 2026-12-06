package oramahost

import (
	"os"
	"strings"
	"testing"
)

// The pepper is read by its literal name so scripts/secrets-sync.mjs sees it;
// the literal and the constant the tests use must be the same secret.
func TestUsernamePepper_isReadByTheConstantsName(t *testing.T) {
	src, err := os.ReadFile("usertag.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), `GetSecret("`+UsernamePepperSecret+`")`) {
		t.Fatalf("UsernamePepper must read GetSecret(%q) by its literal name", UsernamePepperSecret)
	}
}
