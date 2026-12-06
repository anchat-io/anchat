//go:build !wasip1

// The per-file caps of the tiers and the size of an encrypted file. The caps are mirrored by the client's MAX_FILE_BYTES
// (src/features/subscription/constants.ts; tests/specs/tier-file-caps.test.ts
// holds the two equal); the sealed size by the native core, through the vectors
// both are pinned to.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestMaxFileBytes_isTheOwnersCapPerTier(t *testing.T) {
	const mb = 1024 * 1024
	for tier, want := range map[string]int64{"FREE": 50 * mb, "PREMIUM": 100 * mb, "VIP": 500 * mb, "": 50 * mb} {
		if got := MaxFileBytes(tier); got != want {
			t.Fatalf("%q: %d, want %d", tier, got, want)
		}
	}
}

func TestCanUploadAttachment_judgesTheFileBeforeTheQuota(t *testing.T) {
	const mb = 1024 * 1024
	cases := []struct {
		tier       string
		used, file int64
		want       string
	}{
		{"FREE", 0, MaxSealedBytes("FREE"), ""},
		// MUTATION: the cap checked after the quota, or not at all.
		{"FREE", 0, MaxSealedBytes("FREE") + 1, UploadFileTooLarge},
		{"FREE", 499 * mb, MaxSealedBytes("FREE") + 1, UploadFileTooLarge},
		{"PREMIUM", 0, MaxSealedBytes("PREMIUM") + 1, UploadFileTooLarge},
		{"VIP", 0, MaxSealedBytes("VIP"), ""},
		{"VIP", 0, MaxSealedBytes("VIP") + 1, UploadFileTooLarge},
		// The quota counts sealed bytes, the object's own size.
		{"FREE", 460 * mb, 41 * mb, UploadQuotaFull},
		{"FREE", 450 * mb, 50 * mb, ""},
		{"FREE", 450*mb + 1, 50 * mb, UploadQuotaFull},
	}
	for _, c := range cases {
		if got := CanUploadAttachment(c.tier, c.used, c.file); got != c.want {
			t.Fatalf("%s used %d file %d: %q, want %q", c.tier, c.used, c.file, got, c.want)
		}
	}
}

// Every file within its tier's cap passes, whatever its padding: the sealed size
// of a file AT the cap is MaxSealedBytes, and no file above it fits under it
// once its padding reaches the next step.
func TestMaxSealedBytes_admitsTheCap(t *testing.T) {
	for _, tier := range []string{"FREE", "PREMIUM", "VIP"} {
		limit := MaxFileBytes(tier)
		// MUTATION: the cap's plaintext taken as the sealed limit (every file
		// near the cap refused for its own padding and tags).
		if got := SealedFileBytes(limit); got > MaxSealedBytes(tier) || got <= limit {
			t.Fatalf("%s: a file at the cap seals to %d, the limit is %d", tier, got, MaxSealedBytes(tier))
		}
		if CanUploadAttachment(tier, 0, SealedFileBytes(limit)) != "" {
			t.Fatalf("%s: a file at the cap is refused", tier)
		}
		p, ok := PaddedOfSealed(MaxSealedBytes(tier))
		if !ok || p != Padme(limit+8) {
			t.Fatalf("%s: the limit %d is not an ANCHFILE v2 size (%d, %v)", tier, MaxSealedBytes(tier), p, ok)
		}
	}
	// A pin of the largest object any tier sends, as the storage receives it:
	// P = Padme(500 MiB + 8) = 63 · 2^23, 8064 chunks.
	if got := MaxSealedBytes("VIP"); got != 65+528482304+8064*16 {
		t.Fatalf("a VIP file at the cap seals to %d", got)
	}
}

// PaddedOfSealed inverts SealedFileBytes exactly: every size SealedFileBytes
// makes is accepted with its padded length, and every other size is refused —
// the reservation's `sealed_size_not_padded`.
func TestPaddedOfSealed_isTheInverse(t *testing.T) {
	valid := map[int64]int64{}
	for l := int64(0); l <= 3*65536+4096; l++ {
		s := SealedFileBytes(l)
		valid[s] = Padme(l + 8)
	}
	for s := int64(-1); s <= SealedFileBytes(3*65536+4096); s++ {
		p, ok := PaddedOfSealed(s)
		want, isValid := valid[s]
		// MUTATION: the Padmé check dropped (any length accepted), or the chunk
		// count not re-derived from P (a size with a tag too many accepted).
		if ok != isValid || (ok && p != want) {
			t.Fatalf("PaddedOfSealed(%d) = %d, %v; want %d, %v", s, p, ok, want, isValid)
		}
		if ok && SealedFileBytes(p-8) != s {
			t.Fatalf("PaddedOfSealed(%d) = %d does not seal back", s, p)
		}
	}
	for _, l := range []int64{1 << 20, 30 << 20, 64<<20 + 1, 500 << 20, 1 << 33} {
		s := SealedFileBytes(l)
		if p, ok := PaddedOfSealed(s); !ok || p != Padme(l+8) {
			t.Fatalf("L=%d: PaddedOfSealed(%d) = %d, %v", l, s, p, ok)
		}
		if _, ok := PaddedOfSealed(s + 1); ok {
			t.Fatalf("L=%d: %d accepted", l, s+1)
		}
	}
}

// A padded stream of P ≥ 65536 leaves its last chunk at least the 8-byte
// trailer: P mod 65536 is 0 or at least 2048.
func TestPadme_lastChunkHoldsTheLength(t *testing.T) {
	for x := int64(65536); x < 1<<26; x += 977 {
		p := Padme(x)
		if r := p % sealedFileChunkBytes; r != 0 && r < 2048 {
			t.Fatalf("P=%d leaves %d bytes in its last chunk", p, r)
		}
	}
}

func TestSealedFileBytes_isTheFormatsSize(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "crypto-core-stream.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Format struct {
			Version     int   `json:"version"`
			HeaderBytes int64 `json:"header_bytes"`
			ChunkBytes  int64 `json:"chunk_bytes"`
			TagBytes    int64 `json:"tag_bytes"`
		} `json:"format"`
		Seal []struct {
			Name        string `json:"name"`
			PlainBytes  int64  `json:"plain_bytes"`
			SealedBytes int64  `json:"sealed_bytes"`
		} `json:"seal"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if v.Format.Version != 2 || v.Format.HeaderBytes != sealedFileHeaderBytes ||
		v.Format.ChunkBytes != sealedFileChunkBytes || v.Format.TagBytes != sealedFileTagBytes {
		t.Fatalf("the format's sizes drifted from the vectors (ANCHFILE v2 expected): %+v", v.Format)
	}
	if len(v.Seal) == 0 {
		t.Fatal("the vectors carry no seal case")
	}
	for _, c := range v.Seal {
		if got := SealedFileBytes(c.PlainBytes); got != c.SealedBytes {
			t.Fatalf("%s: %d, the vectors say %d", c.Name, got, c.SealedBytes)
		}
		if p, ok := PaddedOfSealed(c.SealedBytes); !ok || p != Padme(c.PlainBytes+8) {
			t.Fatalf("%s: the reader's inversion of %d is %d, %v", c.Name, c.SealedBytes, p, ok)
		}
	}
}
