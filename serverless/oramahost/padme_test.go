//go:build !wasip1

// Padmé, held to the vector file the three languages share:
// tests/vectors/padme.json, written by this test with WRITE_PADME_VECTORS=1 and
// read by native/crypto-core/tests/padme_vectors.rs and
// tests/specs/padme.test.ts. The pairs are computed here from the definition,
// written once, and from then on every language — this one included — must
// answer them.
package oramahost

import (
	"bytes"
	"encoding/json"
	"math/bits"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

type padmePair struct {
	X     int64 `json:"x"`
	Padme int64 `json:"padme"`
}

type padmeBand struct {
	// E = ⌊log2 x⌋ of every x in [2^E, 2^(E+1)); S, z and the step 2^z.
	E    int   `json:"e"`
	S    int   `json:"s"`
	Z    int   `json:"z"`
	Step int64 `json:"step"`
	// The band's worst case, x = 2^E + 1 (for z ≥ 1), and its overhead in parts
	// per million, rounded down: (padme − x) · 10^6 / x.
	WorstX        int64 `json:"worst_x"`
	WorstPadme    int64 `json:"worst_padme"`
	WorstOverPPM  int64 `json:"worst_overhead_ppm"`
	BoundOverPPM  int64 `json:"bound_overhead_ppm"` // 10^6 / 2^S, rounded down: the band never exceeds it
	SealedAtWorst int64 `json:"sealed_bytes_at_worst"`
}

type padmeVectors struct {
	Comment  string      `json:"_comment"`
	Function string      `json:"function"`
	Pairs    []padmePair `json:"pairs"`
	Overhead []padmeBand `json:"overhead"`
}

// padmeByDefinition is the spec's formula, written apart from Padme: the 1 KiB
// floor, then E, S, z, mask, (x + mask) & ~mask.
func padmeByDefinition(x int64) int64 {
	if x <= 1024 {
		return 1024
	}
	e := bits.Len64(uint64(x)) - 1
	s := bits.Len64(uint64(e))
	z := e - s
	if z <= 0 {
		return x
	}
	mask := int64(1)<<uint(z) - 1
	return (x + mask) &^ mask
}

func buildPadmeVectors() padmeVectors {
	v := padmeVectors{
		Comment: "Padmé, one function in Rust (native/crypto-core/src/padme.rs), " +
			"Go (serverless/oramahost/padme.go) and TS (src/data/crypto/v2/padme.ts). Written by " +
			"serverless/oramahost/padme_test.go (WRITE_PADME_VECTORS=1). pairs: every power of two ±1 " +
			"from 2 to 2^33, then 200 values drawn with seed 4243 below 2^33. overhead: per band " +
			"E = floor(log2 x), its worst case 2^E + 1 and the bound 2^-S; sealed_bytes_at_worst is the " +
			"ANCHFILE v2 size of a file whose padded stream is that band's worst (65 + P + 16·ceil(P/65536)).",
		Function: "padme(x) = 1024 for x <= 1024 (the 1 KiB floor); else " +
			"E = floor(log2 x); S = floor(log2 E) + 1; z = E - S; mask = 2^z - 1; " +
			"padme(x) = (x + mask) & ~mask for z > 0, else x",
	}
	seen := map[int64]bool{}
	add := func(x int64) {
		if x < 2 || seen[x] {
			return
		}
		seen[x] = true
		v.Pairs = append(v.Pairs, padmePair{X: x, Padme: padmeByDefinition(x)})
	}
	for k := 1; k <= 33; k++ {
		p := int64(1) << uint(k)
		add(p - 1)
		add(p)
		add(p + 1)
	}
	r := rand.New(rand.NewSource(4243))
	for drawn := 0; drawn < 200; {
		x := 2 + r.Int63n(int64(1)<<33-2)
		if !seen[x] {
			add(x)
			drawn++
		}
	}
	for e := 1; e <= 33; e++ {
		s := bits.Len64(uint64(e))
		z := e - s
		step := int64(1)
		if z > 0 {
			step = int64(1) << uint(z)
		}
		worst := int64(1)<<uint(e) + 1
		if z <= 0 {
			worst = int64(1) << uint(e)
		}
		pw := padmeByDefinition(worst)
		v.Overhead = append(v.Overhead, padmeBand{
			E: e, S: s, Z: z, Step: step,
			WorstX: worst, WorstPadme: pw,
			WorstOverPPM:  (pw - worst) * 1_000_000 / worst,
			BoundOverPPM:  1_000_000 >> uint(s),
			SealedAtWorst: sealedOfPadded(pw),
		})
	}
	return v
}

func padmeVectorsPath() string {
	return filepath.Join("..", "..", "tests", "vectors", "padme.json")
}

func TestPadme_vectors(t *testing.T) {
	want := buildPadmeVectors()
	if os.Getenv("WRITE_PADME_VECTORS") == "1" {
		var out bytes.Buffer
		enc := json.NewEncoder(&out)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		if err := enc.Encode(want); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(padmeVectorsPath(), out.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(padmeVectorsPath())
	if err != nil {
		t.Fatal(err)
	}
	var got padmeVectors
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Pairs) != len(want.Pairs) || len(got.Overhead) != len(want.Overhead) {
		t.Fatalf("the vectors drifted from the definition: %d pairs / %d bands, want %d / %d",
			len(got.Pairs), len(got.Overhead), len(want.Pairs), len(want.Overhead))
	}
	for i, p := range got.Pairs {
		if p != want.Pairs[i] {
			t.Fatalf("pair %d: file %+v, definition %+v", i, p, want.Pairs[i])
		}
		// MUTATION: the rounding mask off by one, or z taken as E − S + 1.
		if g := Padme(p.X); g != p.Padme {
			t.Fatalf("Padme(%d) = %d, the vectors say %d", p.X, g, p.Padme)
		}
	}
	for i, b := range got.Overhead {
		if b != want.Overhead[i] {
			t.Fatalf("band %d: file %+v, definition %+v", i, b, want.Overhead[i])
		}
		// At or below the floor a band pads to 1 KiB, whatever its bound.
		if b.WorstX > PadmeFloor && b.WorstOverPPM > b.BoundOverPPM {
			t.Fatalf("band E=%d overhead %d ppm above its bound %d", b.E, b.WorstOverPPM, b.BoundOverPPM)
		}
	}
}

// Idempotent and never smaller, over every x to 2^20 and sampled to 2^33; the
// padded value is a multiple of its step and no further than one step away.
func TestPadme_idempotentAndTight(t *testing.T) {
	check := func(x int64) {
		p := Padme(x)
		if p != padmeByDefinition(x) {
			t.Fatalf("Padme(%d) = %d, the definition says %d", x, p, padmeByDefinition(x))
		}
		if p < x || Padme(p) != p {
			t.Fatalf("Padme(%d) = %d is not a fixed point at or above x", x, p)
		}
		if x <= PadmeFloor {
			// MUTATION: the floor dropped — a small object's size names its length.
			if p != PadmeFloor {
				t.Fatalf("Padme(%d) = %d, under the floor every length is %d", x, p, PadmeFloor)
			}
			return
		}
		e := bits.Len64(uint64(x)) - 1
		z := e - bits.Len64(uint64(e))
		if z > 0 && (p%(int64(1)<<uint(z)) != 0 || p-x >= int64(1)<<uint(z)) {
			t.Fatalf("Padme(%d) = %d is not x rounded up to 2^%d", x, p, z)
		}
	}
	for x := int64(2); x <= 1<<20; x++ {
		check(x)
	}
	r := rand.New(rand.NewSource(7))
	for i := 0; i < 200_000; i++ {
		check(2 + r.Int63n(int64(1)<<33-2))
	}
}
