//go:build !wasip1

// The code's spelling and hash are the admin script's and the phone's
// (tests/vectors/gift-code.json, held by tests/specs/gift-codes-script.test.ts
// and gift-code-entry.test.ts): the server accepts the canonical form and hashes
// it the way the script did when it created the row.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestHash_theServerHashesACanonicalCodeAsTheScriptDid(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "gift-code.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Drawn []struct{ Canonical, Shown, Hash string } `json:"drawn"`
		Typed []struct {
			Input     string  `json:"input"`
			Canonical *string `json:"canonical"`
		} `json:"typed"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Drawn) == 0 {
		t.Fatal("no vectors")
	}
	for _, d := range v.Drawn {
		// MUTATION: another alphabet, length or hash input on either side.
		if !canonicalCode(d.Canonical) || hashOf(d.Canonical) != d.Hash {
			t.Fatalf("%s: canonical %v, hash %s want %s", d.Canonical, canonicalCode(d.Canonical), hashOf(d.Canonical), d.Hash)
		}
		// The shown spelling is not one the server accepts: the phone canonicalises.
		if canonicalCode(d.Shown) {
			t.Fatalf("%s is the grouped spelling, not canonical", d.Shown)
		}
	}
	for _, c := range v.Typed {
		// Only a canonical entry is accepted as it is; a spelling the phone maps
		// is not the server's to map.
		if c.Canonical != nil && canonicalCode(c.Input) && *c.Canonical != c.Input {
			t.Fatalf("%q is accepted as written but is not canonical", c.Input)
		}
		if c.Canonical == nil && canonicalCode(c.Input) {
			t.Fatalf("%q is no code and was accepted", c.Input)
		}
	}
}
