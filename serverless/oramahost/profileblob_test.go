package oramahost

// The profile blob, read from the vectors TypeScript writes
// (tests/vectors/profile-v2.json, tests/specs/profile-v2-vectors.test.ts): the
// same signed bytes, the same refusals. The username
// tag is the directory's now (tests/vectors/directory.json, directory_test.go).

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type profileVectorCase struct {
	Name         string `json:"name"`
	UserID       string `json:"user_id"`
	WantTier     int    `json:"want_tier"`
	BlobB64      string `json:"blob_b64"`
	SignerPubB64 string `json:"signer_pub_b64"`
	Reason       string `json:"reason"`
	Epoch        int64  `json:"epoch"`
	Version      int64  `json:"version"`
	RosterVer    int64  `json:"roster_version"`
	SignerDevice string `json:"signer_device_id"`
	SignedHex    string `json:"signed_hex"`
}

type profileVectors struct {
	Accepted []profileVectorCase `json:"accepted"`
	Refused  []profileVectorCase `json:"refused"`
}

func loadProfileVectors(t *testing.T) profileVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "profile-v2.json"))
	if err != nil {
		t.Fatalf("read shared vectors: %v", err)
	}
	var v profileVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("decode shared vectors: %v", err)
	}
	if len(v.Accepted) == 0 || len(v.Refused) == 0 {
		t.Fatal("the vectors hold no accepted or no refused case")
	}
	return v
}

func b64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestProfileBlob_vectorsAccepted(t *testing.T) {
	for _, c := range loadProfileVectors(t).Accepted {
		t.Run(c.Name, func(t *testing.T) {
			blob := b64(t, c.BlobB64)
			h, err := VerifyProfileBlob(c.UserID, c.WantTier, blob, b64(t, c.SignerPubB64))
			if err != nil {
				t.Fatalf("an honest blob was refused: %v", err)
			}
			if h.Epoch != c.Epoch || h.Version != c.Version || h.SignerDeviceID != c.SignerDevice || h.RosterVersion != c.RosterVer {
				t.Fatalf("header %+v, want epoch %d version %d roster %d signer %s", h, c.Epoch, c.Version, c.RosterVer, c.SignerDevice)
			}
			if got := hex.EncodeToString(ProfileSignedBytes(c.UserID, h)); got != c.SignedHex {
				t.Fatalf("signed bytes differ from the client's:\n go %s\n ts %s", got, c.SignedHex)
			}
		})
	}
}

func TestProfileBlob_vectorsRefused(t *testing.T) {
	for _, c := range loadProfileVectors(t).Refused {
		t.Run(c.Name, func(t *testing.T) {
			_, err := VerifyProfileBlob(c.UserID, c.WantTier, b64(t, c.BlobB64), b64(t, c.SignerPubB64))
			if err == nil {
				t.Fatal("a blob no reader would accept was admitted")
			}
			refusal, ok := err.(*ProfileBlobError)
			if !ok {
				t.Fatalf("not a named refusal: %v", err)
			}
			if refusal.Reason != c.Reason {
				t.Fatalf("refused as %q, want %q", refusal.Reason, c.Reason)
			}
		})
	}
}

func TestProfileBlob_pairMustAgree(t *testing.T) {
	v := loadProfileVectors(t)
	full, err := ParseProfileBlob(b64(t, v.Accepted[0].BlobB64))
	if err != nil {
		t.Fatal(err)
	}
	card, err := ParseProfileBlob(b64(t, v.Accepted[1].BlobB64))
	if err != nil {
		t.Fatal(err)
	}
	if err := ProfilePairAgrees(full, card); err != nil {
		t.Fatalf("one publish's two blobs disagree: %v", err)
	}
	other, err := ParseProfileBlob(b64(t, v.Accepted[2].BlobB64))
	if err != nil {
		t.Fatal(err)
	}
	if err := ProfilePairAgrees(other, card); err == nil {
		t.Fatal("blobs of two different versions were taken for one publish")
	}
}
