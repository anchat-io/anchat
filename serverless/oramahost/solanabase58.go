package oramahost

// SOLANA'S IDENTIFIERS, READ AS WHAT THEY ARE.
//
// A transaction signature is 64 bytes and an account key (a Solana Pay
// reference, an address) is 32, both written in base58. A function that takes
// one as text and compares, stores or forwards that text is trusting a spelling:
// the retired subscription-record-payment did, and a signature with one character written
// as a JSON escape (backslash-u-0035 for `5`) was a new string to every duplicate check
// and the same transaction to the RPC node that read it back — one payment,
// credited once per spelling.
//
// So the text is decoded, its length in bytes is the check, and what the
// function uses from then on is the RE-ENCODING of those bytes: one value per
// signature or key, whatever was sent. Anything that is not base58 (a
// backslash, a quote, a space, a character outside the alphabet) is not one.

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

// base58Index maps a byte to its digit, -1 for a byte outside the alphabet.
var base58Index = func() [256]int8 {
	var t [256]int8
	for i := range t {
		t[i] = -1
	}
	for i := 0; i < len(base58Alphabet); i++ {
		t[base58Alphabet[i]] = int8(i)
	}
	return t
}()

// decodeBase58 decodes s, false when a character is outside the alphabet or s
// is longer than maxLen (the bound keeps the quadratic decode cheap: a caller
// names the longest text its byte length can have).
func decodeBase58(s string, maxLen int) ([]byte, bool) {
	if s == "" || len(s) > maxLen {
		return nil, false
	}
	zeros := 0
	for zeros < len(s) && s[zeros] == '1' {
		zeros++
	}
	// Little-endian magnitude of the number the digits after the leading '1's
	// spell; log(58)/log(256) < 0.733.
	mag := make([]byte, 0, len(s)*733/1000+1)
	for i := zeros; i < len(s); i++ {
		d := base58Index[s[i]]
		if d < 0 {
			return nil, false
		}
		carry := int(d)
		for j := range mag {
			carry += int(mag[j]) * 58
			mag[j] = byte(carry)
			carry >>= 8
		}
		for carry > 0 {
			mag = append(mag, byte(carry))
			carry >>= 8
		}
	}
	out := make([]byte, zeros+len(mag))
	for i, b := range mag {
		out[len(out)-1-i] = b
	}
	return out, true
}

// encodeBase58 is the one spelling of b.
func encodeBase58(b []byte) string {
	zeros := 0
	for zeros < len(b) && b[zeros] == 0 {
		zeros++
	}
	// Little-endian base-58 digits of the number b spells after its leading zeros.
	digits := make([]byte, 0, len(b)*138/100+1)
	for _, v := range b[zeros:] {
		carry := int(v)
		for j := range digits {
			carry += int(digits[j]) << 8
			digits[j] = byte(carry % 58)
			carry /= 58
		}
		for carry > 0 {
			digits = append(digits, byte(carry%58))
			carry /= 58
		}
	}
	out := make([]byte, zeros+len(digits))
	for i := 0; i < zeros; i++ {
		out[i] = '1'
	}
	for i, d := range digits {
		out[len(out)-1-i] = base58Alphabet[d]
	}
	return string(out)
}

// canonicalBase58 decodes s to exactly n bytes and answers their encoding.
// maxLen is the longest base58 text n bytes can have.
func canonicalBase58(s string, n, maxLen int) (string, bool) {
	b, ok := decodeBase58(s, maxLen)
	if !ok || len(b) != n {
		return "", false
	}
	return encodeBase58(b), true
}

// CanonicalSolanaSignature is the one spelling of the transaction signature s:
// false unless s is base58 for exactly 64 bytes. Every duplicate check, stored
// value, id and RPC request uses what it answers, never s.
func CanonicalSolanaSignature(s string) (string, bool) {
	return canonicalBase58(s, 64, 88)
}

// CanonicalSolanaKey is the one spelling of the account key s (an address, a
// Solana Pay reference): false unless s is base58 for exactly 32 bytes.
func CanonicalSolanaKey(s string) (string, bool) {
	return canonicalBase58(s, 32, 44)
}
