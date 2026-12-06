package oramahost

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
)

// THE SERVER'S OWN CREDENTIALS FOR THE STORES.
//
// Apple's App Store Server API takes a JWT the caller signs with ES256 (P-256)
// under the In-App Purchase key (.p8, PKCS#8); Google's OAuth token endpoint
// takes a JWT signed with RS256 under the service account's key (PKCS#8 PEM in
// its JSON). Both are signed here, in the function, from namespace secrets.
//
// TinyGo: crypto/x509's PKCS#8 parser, crypto/ecdsa and crypto/rsa were built
// with TinyGo 0.40 for wasi and run under wazero with keys generated for the
// test (plan PAY-02, the part that needs no account): an ES256 signature
// that verifies and an RS256 signature of the right size, in ~0.4 s including
// instantiation. What only the owner's keys can show (Apple and Google
// accepting the tokens) is `store-sync {"action":"probe"}`.
//
// Nothing here logs or returns a key, a token or a signature in an error.

var errStoreKey = errors.New("store key unreadable")

// ParseES256Key reads an Apple .p8 (PEM, PKCS#8, P-256).
func ParseES256Key(pemText string) (*ecdsa.PrivateKey, error) {
	der, err := pemBody(pemText)
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, fmt.Errorf("%w: not PKCS#8", errStoreKey)
	}
	ec, ok := k.(*ecdsa.PrivateKey)
	if !ok || ec.Curve.Params().Name != "P-256" {
		return nil, fmt.Errorf("%w: not a P-256 key", errStoreKey)
	}
	return ec, nil
}

// ParseRS256Key reads a service account's private key (PEM, PKCS#8, RSA).
func ParseRS256Key(pemText string) (*rsa.PrivateKey, error) {
	der, err := pemBody(pemText)
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, fmt.Errorf("%w: not PKCS#8", errStoreKey)
	}
	r, ok := k.(*rsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("%w: not an RSA key", errStoreKey)
	}
	return r, nil
}

func pemBody(pemText string) ([]byte, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(pemText)))
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("%w: not a PEM private key", errStoreKey)
	}
	return block.Bytes, nil
}

func jwtB64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// signingInput is base64url(header) "." base64url(claims).
func signingInput(header, claims interface{}) (string, error) {
	h, err := json.Marshal(header)
	if err != nil {
		return "", err
	}
	c, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	return jwtB64(h) + "." + jwtB64(c), nil
}

// SignES256 is a compact JWS of `claims` under `key`, header {alg ES256, kid,
// typ JWT}: the signature is r||s, 32 bytes each (RFC 7518 §3.4).
func SignES256(key *ecdsa.PrivateKey, kid string, claims interface{}) (string, error) {
	in, err := signingInput(map[string]string{"alg": "ES256", "kid": kid, "typ": "JWT"}, claims)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(in))
	r, s, err := ecdsa.Sign(rand.Reader, key, sum[:])
	if err != nil {
		return "", fmt.Errorf("es256 sign: %w", err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return in + "." + jwtB64(sig), nil
}

// SignRS256 is a compact JWS of `claims` under `key`, header {alg RS256, typ
// JWT} (and kid when given).
func SignRS256(key *rsa.PrivateKey, kid string, claims interface{}) (string, error) {
	header := map[string]string{"alg": "RS256", "typ": "JWT"}
	if kid != "" {
		header["kid"] = kid
	}
	in, err := signingInput(header, claims)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(in))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", fmt.Errorf("rs256 sign: %w", err)
	}
	return in + "." + jwtB64(sig), nil
}

// JWSPayload decodes the payload of a compact JWS WITHOUT verifying it. Used
// only on what Apple's own API answered the server over TLS with the server's
// credentials (a signedTransactionInfo, a notification in the history): the
// authority is who answered, so its x5c chain is not re-verified in WASM. A JWS from anyone else is never read: the client sends ids, not
// signed blobs.
func JWSPayload(jws string, out interface{}) error {
	parts := strings.Split(jws, ".")
	if len(parts) != 3 {
		return fmt.Errorf("%w: a JWS of %d parts", ErrStoreMalformed, len(parts))
	}
	body, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return fmt.Errorf("%w: a JWS payload that is not base64url", ErrStoreMalformed)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("%w: a JWS payload that is not the expected JSON", ErrStoreMalformed)
	}
	return nil
}

// RedactID is the only form of a store id, token or reference a log line may
// carry: the first 12 hex characters of its SHA-256.
func RedactID(s string) string { return RedactIDLong(s)[:12] }

// RedactIDLong is the 32-hex form: a line's id (`sub_<store>_<this>`) and the
// key a store id is deduplicated and audited by (store_events.store_hash).
func RedactIDLong(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:16])
}
