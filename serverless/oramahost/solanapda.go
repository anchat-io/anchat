package oramahost

// SOLANA'S DERIVED ADDRESSES, COMPUTED HERE.
//
// The receiving address of the APK's crypto payment is a namespace secret the
// owner can change (CRYPTO_TREASURY_WALLET), so its token accounts cannot be
// written down: a USDC or ANCHAT payment lands on the receiving address's
// ASSOCIATED TOKEN ACCOUNT for that mint, and that address is derived.
//
// The rule is Solana's `find_program_address`: for bump = 255 down to 0, the
// candidate is sha256(seeds… ‖ bump ‖ program id ‖ "ProgramDerivedAddress"),
// and the first candidate that is NOT a point of the ed25519 curve is the
// address. An associated token account's seeds are (owner, token program, mint)
// under the Associated Token Account program; the token program is the classic
// SPL one for USDC and Token-2022 for ANCHAT.
//
// "Not a point of the curve" is what curve25519-dalek's
// `CompressedEdwardsY::decompress` refuses: the 32 bytes, the top bit cleared,
// read as y (mod p); x² = (y² − 1) / (d·y² + 1) has no square root mod p.

import (
	"crypto/sha256"
	"math/big"
)

const (
	splTokenProgram        = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
	token2022Program       = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
	associatedTokenProgram = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
)

var (
	edP = func() *big.Int {
		p := new(big.Int).Lsh(big.NewInt(1), 255)
		return p.Sub(p, big.NewInt(19))
	}()
	// d = -121665 / 121666 mod p
	edD = func() *big.Int {
		inv := new(big.Int).ModInverse(big.NewInt(121666), edP)
		d := new(big.Int).Mul(big.NewInt(-121665), inv)
		return d.Mod(d, edP)
	}()
	edHalf = new(big.Int).Rsh(new(big.Int).Sub(edP, big.NewInt(1)), 1) // (p-1)/2
)

// onEd25519Curve reports whether the 32 bytes decompress to a curve point.
func onEd25519Curve(b []byte) bool {
	le := make([]byte, 32)
	copy(le, b)
	le[31] &= 0x7f
	for i, j := 0, 31; i < j; i, j = i+1, j-1 {
		le[i], le[j] = le[j], le[i]
	}
	y := new(big.Int).SetBytes(le)
	y.Mod(y, edP)
	y2 := new(big.Int).Mul(y, y)
	y2.Mod(y2, edP)
	u := new(big.Int).Sub(y2, big.NewInt(1))
	u.Mod(u, edP)
	v := new(big.Int).Mul(edD, y2)
	v.Add(v, big.NewInt(1))
	v.Mod(v, edP)
	if u.Sign() == 0 {
		return true // x = 0
	}
	vInv := new(big.Int).ModInverse(v, edP)
	if vInv == nil {
		return false
	}
	w := new(big.Int).Mul(u, vInv)
	w.Mod(w, edP)
	// Euler's criterion: w is a square mod p iff w^((p-1)/2) = 1.
	return new(big.Int).Exp(w, edHalf, edP).Cmp(big.NewInt(1)) == 0
}

// findProgramAddress is Solana's derivation of an address of `program` from
// `seeds`. ok=false when no bump gives an address off the curve (never, in
// practice) or a key does not decode.
func findProgramAddress(seeds [][]byte, program string) (string, bool) {
	pid, ok := decodeBase58(program, 44)
	if !ok || len(pid) != 32 {
		return "", false
	}
	for bump := 255; bump >= 0; bump-- {
		h := sha256.New()
		for _, s := range seeds {
			h.Write(s)
		}
		h.Write([]byte{byte(bump)})
		h.Write(pid)
		h.Write([]byte("ProgramDerivedAddress"))
		sum := h.Sum(nil)
		if !onEd25519Curve(sum) {
			return encodeBase58(sum), true
		}
	}
	return "", false
}

// AssociatedTokenAddress is the associated token account of `owner` for
// `mint` under `tokenProgram` (classic SPL or Token-2022). ok=false when a key
// is not base58 for 32 bytes.
func AssociatedTokenAddress(owner, mint, tokenProgram string) (string, bool) {
	o, ok1 := decodeBase58(owner, 44)
	m, ok2 := decodeBase58(mint, 44)
	t, ok3 := decodeBase58(tokenProgram, 44)
	if !ok1 || !ok2 || !ok3 || len(o) != 32 || len(m) != 32 || len(t) != 32 {
		return "", false
	}
	return findProgramAddress([][]byte{o, t, m}, associatedTokenProgram)
}
