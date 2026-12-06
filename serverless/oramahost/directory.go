package oramahost

import "encoding/base64"

// THE PRIVATE DIRECTORY: WHAT ITS FUNCTIONS SHARE.
//
// A stranger is found without the server learning who searched or the name
// searched for. The name is blinded and evaluated under the directory key
// (`directory.evaluate`), the searcher computes the tag itself, and fetches the
// account's SEALED INTRO RECORD by it (`directory.find`); only someone who knows
// the name can open the record. Both calls are anonymous (public, no session)
// and are paid for with a LOOKUP TOKEN, issued blind like the intro tokens
// (`intro.issue` with purpose "lookup"). The account publishes its own records
// (`directory.publish`).
//
// The group arithmetic and the tag (DirectoryTagOf) are serverless/introvoprf's
// (directory.go there): this module builds against the standard library alone.
// This file holds what is configuration and storage: the record's size, the
// lookup budget, the windows, the statements.
//
// LOGGING. No function of the directory logs a tag, a name, a record, a token or
// an account id: a tag beside a minute is "someone looked up B".

// IntroRecordBytes is the size of every sealed intro record, stored or answered: a find answers this many bytes whether or not it found
// anything, so the answer's size says nothing.
const IntroRecordBytes = 2048

// The two forms a record is published and found under (introvoprf.FormUsername,
// FormCode; the migration's CHECK holds the same two).
const (
	DirectoryFormUsername = "username"
	DirectoryFormCode     = "code"
)

// IsDirectoryForm reports whether s is one of the two forms.
func IsDirectoryForm(s string) bool {
	return s == DirectoryFormUsername || s == DirectoryFormCode
}

// LookupTokensPerDevicePerDay is how many lookup tokens each device of an
// account is issued per UTC day, every tier alike: the token is the only limit on searches, so it is the whole budget. A
// device's own figure, not a share of the account's: the account takes at most
// this × WireMaxDevicesPerAccount a day over all its devices, removed ones
// included. Configuration, in one place.
const LookupTokensPerDevicePerDay = 25

// VerifyTokensPerDevicePerDay is how many VERIFY tokens each device is issued
// per UTC day, every tier alike: a background @handle confirmation
// (`verifyHandle`) pays with one, so the checks a screen of members runs never
// spend the person's searches. Issued under the LOOKUP root: spent, it is a
// lookup token (directory-evaluate cannot tell a check from a search). The same
// per-device rule and account cap as the lookup tokens. Configuration, in one
// place.
const VerifyTokensPerDevicePerDay = 30

// LookupFindWindowMin is how long after its evaluate a lookup token's one find
// may come, in minutes (LOOKUP_TOKEN_NOT_EVALUATED past it).
const LookupFindWindowMin = 10

// LookupMaxForms is the most names one lookup asks: a text with both shapes is
// looked up as a username and as a pair code with one token.
const LookupMaxForms = 2

// The purposes `intro.issue` issues tokens for: each its own
// budget and its own row of the day's count; intro, lookup and link each their
// own root, verify the lookup root.
const (
	TokenPurposeIntro  = "intro"
	TokenPurposeLookup = "lookup"
	TokenPurposeVerify = "verify"
)

// LookupRedeemableEpoch reports whether a lookup token of `epoch` may be spent
// at `ms`: issued this month or the last, the intro tokens' rule.
func LookupRedeemableEpoch(epoch uint32, ms int64) bool { return IntroRedeemableEpoch(epoch, ms) }

// DirectoryAccountPurgeOps removes an account's published records with the
// account (account-vanish): a find of its name or code then answers random
// bytes, as for a name nobody holds.
func DirectoryAccountPurgeOps(userID string) []DBOp {
	return []DBOp{Exec(`DELETE FROM directory_records WHERE user_id = ?`, userID)}
}

// LookupToken is a lookup token as a request carries it: the key
// epoch, the nonce t and the output y, both standard base64 — the intro token's
// shape (mailbox-deposit), its own key.
type LookupToken struct {
	E int64  `json:"e"`
	T string `json:"t"`
	Y string `json:"y"`
}

// The sizes of a token's two byte strings (introvoprf NonceBytes, OutputBytes).
const (
	lookupTokenNonceBytes  = 32
	lookupTokenOutputBytes = 64
)

// ParseLookupToken checks a token's shape: the epoch a whole YYYYMM, t 32 and y
// 64 bytes of standard base64. A token of another shape is a malformed request
// (VALIDATION_FAILED lookup_token); whether a well-formed one is genuine is the
// function's judgement (LOOKUP_TOKEN_INVALID).
func ParseLookupToken(tok *LookupToken) (epoch uint32, t, y []byte, ok bool) {
	if tok == nil || tok.E < 202401 || tok.E > 999912 || tok.E%100 < 1 || tok.E%100 > 12 {
		return 0, nil, nil, false
	}
	t, err := base64.StdEncoding.Strict().DecodeString(tok.T)
	if err != nil || len(t) != lookupTokenNonceBytes {
		return 0, nil, nil, false
	}
	y, err = base64.StdEncoding.Strict().DecodeString(tok.Y)
	if err != nil || len(y) != lookupTokenOutputBytes {
		return 0, nil, nil, false
	}
	return uint32(tok.E), t, y, true
}

// IsDirectoryTag reports whether s is a directory tag's form: 64 lowercase hex
// characters (hex of a SHA-256).
func IsDirectoryTag(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
