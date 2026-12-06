//go:build !wasip1

package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The directory's configuration and the normalisation every name goes through
// before it is tagged, against tests/vectors/directory.json: the
// tag (serverless/introvoprf) is of the NORMALISED name, so a writer and a
// searcher must normalise alike, and the record size here is the size the
// client seals.

type directoryVectors struct {
	Constants struct {
		Forms       []string `json:"forms"`
		PepperBytes int      `json:"pepper_bytes"`
		RecordBytes int      `json:"record_bytes"`
	} `json:"constants"`
	Normalization struct {
		Usernames []struct {
			Typed      string `json:"typed"`
			Normalized string `json:"normalized"`
		} `json:"usernames"`
		InvalidUsernames []string `json:"invalid_usernames"`
		Codes            []struct {
			Typed      string `json:"typed"`
			Normalized string `json:"normalized"`
		} `json:"codes"`
		InvalidCodes []string `json:"invalid_codes"`
	} `json:"normalization"`
}

func loadDirectoryVectors(t *testing.T) directoryVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "directory.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v directoryVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestDirectory_theSizesAndFormsAreTheVectors(t *testing.T) {
	c := loadDirectoryVectors(t).Constants
	// MUTATION: a record size other than the client's — every publish refused,
	// or a find's answer a size apart from a record's.
	if c.RecordBytes != IntroRecordBytes || c.PepperBytes != UsernamePepperBytes {
		t.Fatalf("record %d / pepper %d, the vectors say %d / %d", IntroRecordBytes, UsernamePepperBytes, c.RecordBytes, c.PepperBytes)
	}
	for _, f := range c.Forms {
		if !IsDirectoryForm(f) {
			t.Fatalf("%q is a form", f)
		}
	}
	if IsDirectoryForm("email") || IsDirectoryForm("Username") {
		t.Fatal("only the two forms")
	}
	if DirectoryFormUsername != c.Forms[0] || DirectoryFormCode != c.Forms[1] {
		t.Fatal("the forms' spelling")
	}
}

func TestDirectory_namesAreNormalisedAsTheSearcherNormalisesThem(t *testing.T) {
	v := loadDirectoryVectors(t).Normalization
	for _, u := range v.Usernames {
		// MUTATION: the lower-casing dropped — "Alice" and "alice" are two tags.
		if got, err := NormalizeUsername(u.Typed); err != nil || got != u.Normalized {
			t.Fatalf("%q normalised to %q (%v), want %q", u.Typed, got, err, u.Normalized)
		}
	}
	for _, name := range v.InvalidUsernames {
		if _, err := NormalizeUsername(name); err == nil {
			t.Fatalf("%q is no username", name)
		}
	}
	for _, c := range v.Codes {
		if got, ok := NormalizePairCode(c.Typed); !ok || got != c.Normalized {
			t.Fatalf("%q normalised to %q (%v), want %q", c.Typed, got, ok, c.Normalized)
		}
	}
	for _, code := range v.InvalidCodes {
		if _, ok := NormalizePairCode(code); ok {
			t.Fatalf("%q is no pair code", code)
		}
	}
}

func TestDirectory_aLookupTokensShape(t *testing.T) {
	t32 := base64.StdEncoding.EncodeToString(make([]byte, 32))
	y64 := base64.StdEncoding.EncodeToString(make([]byte, 64))
	if e, tt, y, ok := ParseLookupToken(&LookupToken{E: 202611, T: t32, Y: y64}); !ok || e != 202611 || len(tt) != 32 || len(y) != 64 {
		t.Fatal("a token of the right shape")
	}
	for name, tok := range map[string]*LookupToken{
		"none":            nil,
		"no month":        {E: 202600, T: t32, Y: y64},
		"a year too old":  {E: 202312, T: t32, Y: y64},
		"a short nonce":   {E: 202611, T: base64.StdEncoding.EncodeToString(make([]byte, 31)), Y: y64},
		"a short output":  {E: 202611, T: t32, Y: t32},
		"not base64":      {E: 202611, T: "!" + t32[1:], Y: y64},
		"url-safe base64": {E: 202611, T: strings.Repeat("_", 43) + "=", Y: y64},
	} {
		if _, _, _, ok := ParseLookupToken(tok); ok {
			t.Fatalf("%s: a token of another shape is malformed", name)
		}
	}
	if !IsDirectoryTag(strings.Repeat("0f", 32)) || IsDirectoryTag(strings.Repeat("0F", 32)) || IsDirectoryTag("0f") {
		t.Fatal("a tag is 64 lowercase hex characters")
	}
}
