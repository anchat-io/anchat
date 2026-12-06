//go:build !wasip1

package oramahost

import (
	"bytes"
	"crypto/sha512"
	"strings"
	"testing"
)

// Fixtures computed independently (Python, big-integer base58).
const (
	sigA     = "2JszaUG7fiqamEVcbBuPUik6mzQpfVgLsa99iC816L5HQeXuLyhn6M8XzLP3BoW1ng28CyppSPHst4Qq24JuNL46" // base58(sha512("payment-a"))
	sigZeros = "116QpGL9jjzhv1MkH6duSh5GDn41EByhoB8kNuy5mxitPnNDrFq2BSfwWWWdsuJzYrcqJ8NY6LuNh8fURdvhJWN"  // two leading zero bytes
	refR     = "FU2EyjtT3vbazk95XBr54ijbppMZmKGZew6UqhDVD3x"                                              // base58(sha256("ref-r"))
	keyZero  = "11111111111111111111111111111111"                                                         // 32 zero bytes
)

func TestBase58_decodesWhatAnIndependentEncoderWrote(t *testing.T) {
	sum := sha512.Sum512([]byte("payment-a"))
	got, ok := decodeBase58(sigA, 88)
	if !ok || !bytes.Equal(got, sum[:]) {
		t.Fatalf("decode(sigA) = %x, %v", got, ok)
	}
	if enc := encodeBase58(sum[:]); enc != sigA {
		t.Fatalf("encode = %s, want %s", enc, sigA)
	}
	// MUTATION: the leading zero bytes dropped or doubled.
	z, ok := decodeBase58(sigZeros, 88)
	if !ok || len(z) != 64 || z[0] != 0 || z[1] != 0 || z[2] == 0 {
		t.Fatalf("leading zeros: %x %v", z, ok)
	}
	if encodeBase58(z) != sigZeros {
		t.Fatalf("round trip with leading zeros")
	}
}

func TestCanonicalSolanaSignature_oneSpellingPerSignature(t *testing.T) {
	if c, ok := CanonicalSolanaSignature(sigA); !ok || c != sigA {
		t.Fatalf("a canonical signature is itself: %q %v", c, ok)
	}
	if c, ok := CanonicalSolanaSignature(sigZeros); !ok || c != sigZeros {
		t.Fatalf("leading zeros: %q %v", c, ok)
	}
	// Every other spelling of the same text is no signature.
	// MUTATION: a check on the characters' class or length alone — a JSON escape
	// is pasted to the node, which reads it back as the real signature.
	for _, bad := range []string{
		"\\u0032" + sigA[1:], // the first character as a JSON escape (a literal backslash-u)
		sigA + " ",
		" " + sigA,
		strings.ToLower(sigA),
		sigA[:len(sigA)-1] + "0", // '0' is not base58
		sigA + `","x`,
		refR,            // 32 bytes, not 64
		sigA + sigA[:3], // more than 64 bytes
		"1" + sigA,      // a leading zero byte more: 65 bytes
		"",
		strings.Repeat("z", 200),
	} {
		if c, ok := CanonicalSolanaSignature(bad); ok {
			t.Fatalf("%q accepted as %q", bad, c)
		}
	}
}

func TestCanonicalSolanaKey_exactly32Bytes(t *testing.T) {
	for _, good := range []string{refR, keyZero, "9JEsuEeRpxrJyFVkx1RRXBTG7V6zTeApr33nGrBpcYt3"} {
		if c, ok := CanonicalSolanaKey(good); !ok || c != good {
			t.Fatalf("%s: %q %v", good, c, ok)
		}
	}
	for _, bad := range []string{sigA, keyZero[1:], "1" + keyZero, refR + "!", "\\u0046" + refR[1:]} {
		if _, ok := CanonicalSolanaKey(bad); ok {
			t.Fatalf("%q accepted", bad)
		}
	}
}
