package introvoprf

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"
)

// The directory key, the tags and the blind evaluations against
// tests/vectors/directory.json, written by an implementation
// outside this package (tests/specs/directory-vectors.test.ts, over noble)
// that the Rust core finalizes: the tag the server stores is the tag a
// searcher derives.

type directoryFile struct {
	Constants struct {
		SeedInfo    string   `json:"directory_seed_info"`
		KeyInfo     string   `json:"directory_key_info"`
		InputLabel  string   `json:"directory_input_label"`
		TagLabel    string   `json:"directory_tag_label"`
		Forms       []string `json:"forms"`
		PepperBytes int      `json:"pepper_bytes"`
	} `json:"constants"`
	Key struct {
		Pepper string `json:"pepper"`
		Seed   string `json:"seed"`
		SK     string `json:"sk"`
		PK     string `json:"pk"`
	} `json:"key"`
	Names []struct {
		Form              string `json:"form"`
		Normalized        string `json:"normalized"`
		Input             string `json:"input"`
		Y                 string `json:"y"`
		Tag               string `json:"tag"`
		Blinded           string `json:"blinded"`
		Evaluated         string `json:"evaluated"`
		ProofRandomScalar string `json:"proof_random_scalar"`
		Proof             string `json:"proof"`
	} `json:"names"`
	BothForms struct {
		Blinded           []string `json:"blinded"`
		ProofRandomScalar string   `json:"proof_random_scalar"`
		Evaluated         []string `json:"evaluated"`
		Proof             string   `json:"proof"`
	} `json:"both_forms"`
}

func loadDirectory(t *testing.T) directoryFile {
	t.Helper()
	// DIRECTORY_VECTORS: where a TinyGo build of these tests, run under a WASI
	// runtime with its own mounts, finds the file.
	path := os.Getenv("DIRECTORY_VECTORS")
	if path == "" {
		path = "../../tests/vectors/directory.json"
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var f directoryFile
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestDirectory_theLabelsAreTheFilesOwn(t *testing.T) {
	c := loadDirectory(t).Constants
	if c.SeedInfo != DirectorySeedInfo || c.KeyInfo != DirectoryKeyInfo || c.InputLabel != DirectoryInputLabel ||
		c.TagLabel != DirectoryTagLabel ||
		c.PepperBytes != PepperBytes || len(c.Forms) != 2 || c.Forms[0] != FormUsername || c.Forms[1] != FormCode {
		t.Fatalf("constants differ from the file: %+v", c)
	}
}

// MUTATION: another HKDF info or salt, DeriveKeyPair's info, or the pepper used
// as the seed directly, and the key the app pins is not the key that evaluates.
func TestDirectory_theKeyFromThePepper(t *testing.T) {
	f := loadDirectory(t)
	seed, err := DirectorySeed(h(t, f.Key.Pepper))
	if err != nil {
		t.Fatal(err)
	}
	eqHex(t, "dir_seed", seed, f.Key.Seed)
	k, err := DirectoryKey(h(t, f.Key.Pepper))
	if err != nil {
		t.Fatal(err)
	}
	eqHex(t, "skD", k.sk.Bytes(), f.Key.SK)
	eqHex(t, "pkD", k.PublicKey[:], f.Key.PK)
}

// MUTATION: the form dropped from x, the canonical framing changed, or the tag
// hashing y without its label: a writer's tag and a searcher's differ.
func TestDirectory_everyNamesInputOutputAndTag(t *testing.T) {
	f := loadDirectory(t)
	pepper := h(t, f.Key.Pepper)
	k, err := DirectoryKey(pepper)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range f.Names {
		x, err := DirectoryInput(n.Form, n.Normalized)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, n.Normalized+" x", x, n.Input)
		y, err := k.Evaluate(x)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, n.Normalized+" y", y, n.Y)
		if DirectoryTag(y) != n.Tag {
			t.Fatalf("%s %s: tag %s, want %s", n.Form, n.Normalized, DirectoryTag(y), n.Tag)
		}
		tag, err := DirectoryTagOf(pepper, n.Form, n.Normalized)
		if err != nil || tag != n.Tag {
			t.Fatalf("%s %s: DirectoryTagOf %s (%v), want %s", n.Form, n.Normalized, tag, err, n.Tag)
		}
	}
}

// The evaluate the searcher's phone finalizes: the same elements and proofs.
func TestDirectory_theBlindEvaluationsAndTheirProofs(t *testing.T) {
	f := loadDirectory(t)
	k, err := DirectoryKey(h(t, f.Key.Pepper))
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range f.Names {
		ev, proof, err := k.BlindEvaluateBatchDerand([][]byte{h(t, n.Blinded)}, h(t, n.ProofRandomScalar))
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, n.Normalized+" evaluated", ev[0], n.Evaluated)
		eqHex(t, n.Normalized+" proof", proof, n.Proof)
	}
	b := f.BothForms
	ev, proof, err := k.BlindEvaluateBatchDerand(hs(t, b.Blinded), h(t, b.ProofRandomScalar))
	if err != nil {
		t.Fatal(err)
	}
	for i := range ev {
		eqHex(t, "both forms evaluated", ev[i], b.Evaluated[i])
	}
	eqHex(t, "both forms proof", proof, b.Proof)
}

func TestDirectory_refusals(t *testing.T) {
	pepper := bytes.Repeat([]byte{0x5a}, PepperBytes)
	if _, err := DirectoryKey(pepper[:31]); !errors.Is(err, ErrInvalidPepper) {
		t.Fatalf("a short pepper: %v", err)
	}
	if _, err := DirectoryTagOf(pepper, "email", "alice"); !errors.Is(err, ErrInvalidForm) {
		t.Fatalf("another form: %v", err)
	}
	if _, err := DirectoryTagOf(pepper, FormUsername, ""); !errors.Is(err, ErrEmptyName) {
		t.Fatalf("an empty name: %v", err)
	}
	if _, err := DeriveKeyWithInfo(make([]byte, 31), []byte("x")); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("DeriveKeyWithInfo took a short seed: %v", err)
	}
	if _, err := DeriveKeyWithInfo(make([]byte, 32), make([]byte, 0x10000)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeriveKeyWithInfo took an info it cannot frame: %v", err)
	}
	// The canonical framing is canonicalBytes': a length before every field.
	x, _ := DirectoryInput(FormCode, "AB")
	want := "00000013" + hex.EncodeToString([]byte(DirectoryInputLabel)) + "00000004" +
		hex.EncodeToString([]byte("code")) + "00000002" + hex.EncodeToString([]byte("AB"))
	if hex.EncodeToString(x) != want {
		t.Fatalf("framing: %x", x)
	}
}
