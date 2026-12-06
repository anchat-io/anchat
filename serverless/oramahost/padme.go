package oramahost

import "math/bits"

// PADMÉ: the padding of a stored file's
// plaintext, so its stored size says only which of a few sizes near it the file
// is. One function in three languages, held to one vector file
// (tests/vectors/padme.json): Rust native/crypto-core/src/padme.rs seals with
// it, TS src/data/crypto/v2/padme.ts shows it, and this one judges the sizes a
// reservation and a claim may carry (SealedFileBytes, PaddedOfSealed).
//
// For x ≥ 2: E = ⌊log2 x⌋, S = ⌊log2 E⌋ + 1, z = E − S, and x is rounded up to a
// multiple of 2^z (for z ≤ 0, x itself). Idempotent: Padme(Padme(x)) = Padme(x).
// The overhead is below 2^-S: under 12.5 % from 16 bytes, 6.25 % from 256
// bytes, 3.125 % from 64 KiB.
//
// A 1 KiB FLOOR: every x up to
// PadmeFloor pads to PadmeFloor. Below it Padmé's buckets are a few bytes
// wide, so a small object's stored size all but named its length (a short
// voice note, a thumbnail); at the floor every object under 1 KiB is one
// size. Still idempotent: Padme(PadmeFloor) = PadmeFloor (a power of two), and
// Padme is the plain function above the floor.

// PadmeFloor is the least padded length: 1 KiB.
const PadmeFloor int64 = 1024

// Padme is x padded to its Padmé size, and never below PadmeFloor.
func Padme(x int64) int64 {
	if x <= PadmeFloor {
		return PadmeFloor
	}
	e := 63 - bits.LeadingZeros64(uint64(x))
	s := (63 - bits.LeadingZeros64(uint64(e))) + 1
	z := e - s
	if z <= 0 {
		return x
	}
	mask := int64(1)<<uint(z) - 1
	return (x + mask) &^ mask
}
