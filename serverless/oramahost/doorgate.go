package oramahost

import (
	"crypto/subtle"
	"encoding/base64"
)

// THE DOOR GATE.
//
// Everything a door socket may ask — a deposit (mailbox-deposit) and the three
// reads of the door's account (door-keys, door-profile, door-presence) — is
// judged by the door it came through, and by nothing else: the socket carries
// no account. The router hands each handler the grant the gateway attached to
// the socket (`__cap`: the capability's id and its resource "d1.<door_id>"),
// never one the client wrote. This file is the ONE judgement of that door, so
// the four handlers cannot disagree on what a closed door is:
//
//   - unknown, another capability's, expired, or closed by its owner →
//     DOOR_CLOSED, one name for all four, so a holder cannot tell a block from
//     an expiry (the property the device's AWAITING_DOOR rests on);
//   - closed by its account's vanish (`vanished = 1`) → ACCOUNT_VANISHED with
//     the vanish as the device signed it (the proof), a fact apart: a contact
//     learns the vanish from the door it holds, verifies the statement under
//     the roster chain it pinned, and erases the conversation. Asked on
//     a door whose capability matches: a holder of the door, never a guesser.
//
// THE INTRO DOOR'S TOKEN. A read of an intro door's account (door-keys,
// door-profile) takes an intro token: genuine, and either unspent or
// spent on THIS door within its window. The read binds the token to the door
// (a spend row with no use counted), so the deposits that follow it pay with
// the same token on the same door and nowhere else. The VOPRF evaluation is
// the caller's (`serverless/introvoprf`, a module only the functions that need
// it build against): it hands it in as an IntroCodec.
//
// LOGGING: a refusal logs the function and the step only — no door, capability
// or token (mailbox.go's rule).

// DoorGrant is the grant the router injects as `__cap`.
type DoorGrant struct {
	CapID    string `json:"cap_id"`
	Resource string `json:"resource"`
}

// DoorRowSQL reads one door as the gate judges it.
const DoorRowSQL = `SELECT user_id, kind, cap_id, expires_min, revoked_min, vanished, shows_presence
  FROM mailbox_doors WHERE door_id = ?`

// DoorRow is one door, as DoorRowSQL reads it.
type DoorRow struct {
	UserID        string `json:"user_id"`
	Kind          string `json:"kind"`
	CapID         string `json:"cap_id"`
	ExpiresMin    int64  `json:"expires_min"`
	RevokedMin    *int64 `json:"revoked_min"`
	Vanished      int    `json:"vanished"`
	ShowsPresence int    `json:"shows_presence"`
}

// Door kinds (mailbox_doors.kind). A QR door opens as a contact door
// does — no token, its account's keys and profile, a deposit — and is never in
// the contact pool: one is minted for one friend QR, valid a day.
const (
	DoorKindContact = "contact"
	DoorKindIntro   = "intro"
	DoorKindQR      = "qr"
)

// GrantDoorID is the door a grant opens, "" when the grant is no door of
// ours (the resource is not "d1.<door_id>", or the capability id is not
// 32-hex): such a grant opens nothing, and is answered DOOR_CLOSED.
func GrantDoorID(g DoorGrant) string {
	doorID := DoorIDOfResource(g.Resource)
	if doorID == "" || !IsHex32(g.CapID) {
		return ""
	}
	return doorID
}

// AckDoorClosed answers the one name of a door that does not open.
func AckDoorClosed() {
	AckError("DOOR_CLOSED", "this door does not open", false)
}

// JudgeDoor answers from the rows DoorRowSQL read for `doorID` whether the
// door opens to capability `capID` at `nowMin`. On a refusal it has answered —
// DOOR_CLOSED, ACCOUNT_VANISHED (with the proof, links after
// `proofAfterVersion` when the caller knows its head, VanishProof), or a
// failure to read the proof — and the caller returns.
func JudgeDoor(rows []DoorRow, capID string, nowMin int64, proofAfterVersion *int64, who string) (DoorRow, bool) {
	if len(rows) != 1 || rows[0].CapID != capID {
		AckDoorClosed()
		return DoorRow{}, false
	}
	door := rows[0]
	if door.Vanished == 1 {
		AckAccountVanished(door.UserID, proofAfterVersion, who)
		return DoorRow{}, false
	}
	if door.RevokedMin != nil || door.ExpiresMin <= nowMin {
		AckDoorClosed()
		return DoorRow{}, false
	}
	if door.Kind != DoorKindContact && door.Kind != DoorKindIntro && door.Kind != DoorKindQR {
		LogError(who + ": step:door unknown kind")
		AckError("SERVER_ERROR", "the door row is malformed", false)
		return DoorRow{}, false
	}
	return door, true
}

// DoorGate reads and judges the door of a door-socket op (JudgeDoor). A nil
// grant — the op came on a credential socket, or nobody's router sent it — is
// DOOR_OP_NEEDS_CAP_SOCKET. On a refusal it has answered.
func DoorGate(grant *DoorGrant, nowMin int64, proofAfterVersion *int64, who string) (string, DoorRow, bool) {
	if grant == nil {
		AckError("DOOR_OP_NEEDS_CAP_SOCKET", "a door's account is read on its door socket", false)
		return "", DoorRow{}, false
	}
	doorID := GrantDoorID(*grant)
	if doorID == "" {
		AckDoorClosed()
		return "", DoorRow{}, false
	}
	var rows []DoorRow
	if err := DBQueryV2(DoorRowSQL, []interface{}{doorID}, &rows); err != nil {
		AckDBError(who+": step:door", err)
		return "", DoorRow{}, false
	}
	door, ok := JudgeDoor(rows, grant.CapID, nowMin, proofAfterVersion, who)
	return doorID, door, ok
}

// THE VANISH PROOF. The vanish exactly as the account's device
// signed it, with the signer's credential — what `account.vanish-status`
// serves, read here without any account plane call (a contact asking that
// function would tell the server whom it was in contact with) — and the
// roster links after the version the asker already verified, up to the signed
// one. Only door-keys knows that version (`after_roster_version`); the other
// door ops serve the statement alone, and the device asks door-keys on the
// same door for the links.

const (
	vanishStatementSQL = `SELECT device_id, roster_version, nonce, signed_at, device_sig, vanished_at,
	        cred_ed25519_pub, cred_x25519_pub, cred_mlkem_pub, cred_account_sig,
	        cred_created_at, cred_expires_at, cred_suite, cred_delivery_keys_hash
	   FROM vanished_accounts WHERE user_id = ?`
	vanishLinksSQL = `SELECT r.roster_version, r.roster_blob, r.account_sig, r.cosig
	   FROM device_rosters r
	   JOIN vanished_accounts v ON v.user_id = r.user_id
	  WHERE r.user_id = ? AND r.roster_version > ? AND r.roster_version <= v.roster_version
	  ORDER BY r.roster_version ASC LIMIT ?`
	// vanishProofMaxLinks bounds the links one proof carries (as
	// account.vanish-status does); a device further behind asks again from the
	// last one it verified.
	vanishProofMaxLinks = 50
)

// VanishProofSQL / VanishLinksSQL are the proof's reads, for the vectors.
const (
	VanishStatementSQL = vanishStatementSQL
	VanishLinksSQL     = vanishLinksSQL
)

type vanishStatementRow struct {
	DeviceID             string `json:"device_id"`
	RosterVersion        int64  `json:"roster_version"`
	Nonce                string `json:"nonce"`
	SignedAt             string `json:"signed_at"`
	DeviceSig            string `json:"device_sig"`
	VanishedAt           string `json:"vanished_at"`
	CredSuite            int64  `json:"cred_suite"`
	CredEd25519Pub       string `json:"cred_ed25519_pub"`
	CredX25519Pub        string `json:"cred_x25519_pub"`
	CredMlkemPub         string `json:"cred_mlkem_pub"`
	CredAccountSig       string `json:"cred_account_sig"`
	CredDeliveryKeysHash string `json:"cred_delivery_keys_hash"`
	CredCreatedAt        string `json:"cred_created_at"`
	CredExpiresAt        string `json:"cred_expires_at"`
}

// AckAccountVanished answers ACCOUNT_VANISHED for a door of `userID`, with
// `details.proof` = { statement, links }. A door marked vanished whose account
// has no statement is a broken row, said as SERVER_ERROR (never a bare
// ACCOUNT_VANISHED a device could not verify, nor DOOR_CLOSED, which would
// hide the vanish).
func AckAccountVanished(userID string, afterVersion *int64, who string) {
	var statements []vanishStatementRow
	var links []RosterLinkRow
	ops := []DBOp{Query(vanishStatementSQL, userID)}
	dests := []interface{}{&statements}
	if afterVersion != nil {
		ops = append(ops, Query(vanishLinksSQL, userID, *afterVersion, vanishProofMaxLinks))
		dests = append(dests, &links)
	}
	if err := DBQueryBatchInto(ops, dests); err != nil {
		AckDBError(who+": step:vanish_proof", err)
		return
	}
	if len(statements) != 1 {
		LogError(who + ": step:vanish_proof a vanished door with no statement")
		AckError("SERVER_ERROR", "the vanish of this door's account is not on record", false)
		return
	}
	served, ok := servedLinks(links)
	if !ok {
		AckError("SERVER_ERROR", "stored roster has no co-signature", false)
		return
	}
	st := statements[0]
	AckErrorWithDetails("ACCOUNT_VANISHED", "the account behind this door vanished", false, map[string]interface{}{
		"proof": map[string]interface{}{
			"statement": map[string]interface{}{
				"user_id":        userID,
				"device_id":      st.DeviceID,
				"roster_version": st.RosterVersion,
				"nonce":          st.Nonce,
				"timestamp":      st.SignedAt,
				"device_sig":     st.DeviceSig,
				"vanished_at":    st.VanishedAt,
				"credential": map[string]interface{}{
					"suite":              st.CredSuite,
					"ed25519_pub":        st.CredEd25519Pub,
					"x25519_pub":         st.CredX25519Pub,
					"mlkem_pub":          st.CredMlkemPub,
					"account_sig":        st.CredAccountSig,
					"delivery_keys_hash": st.CredDeliveryKeysHash,
					"created_at":         st.CredCreatedAt,
					"expires_at":         st.CredExpiresAt,
				},
			},
			"links": served,
		},
	})
}

// INTRO TOKENS ON A DOOR.

// IntroTokenWire is an intro token as a request carries it.
type IntroTokenWire struct {
	E int64  `json:"e"`
	T string `json:"t"`
	Y string `json:"y"`
}

// IntroToken is a well-formed token: its epoch, nonce, output and the hash its
// spend is recorded under.
type IntroToken struct {
	Epoch uint32
	T     []byte
	Y     []byte
	Hash  string
}

// IntroCodec is the VOPRF side of a token, from serverless/introvoprf: the
// token's input, its hash, the server's evaluation of an input under an
// epoch's key, and the sizes of a nonce and an output.
type IntroCodec struct {
	Input       func(epoch uint32, t []byte) []byte
	Hash        func(input []byte) string
	Evaluate    func(seed []byte, epoch uint32, input []byte) ([]byte, error)
	NonceBytes  int
	OutputBytes int
}

// ParseIntroToken: the epoch a whole YYYYMM, t and y of the codec's sizes in
// standard base64. A token of another shape is a malformed request; whether a
// well-formed one is genuine is AckUnlessIntroTokenGenuine's.
func ParseIntroToken(w IntroTokenWire, c IntroCodec) (IntroToken, bool) {
	if w.E < 100001 || w.E > 999912 || w.E%100 < 1 || w.E%100 > 12 {
		return IntroToken{}, false
	}
	t, err := base64.StdEncoding.Strict().DecodeString(w.T)
	if err != nil || len(t) != c.NonceBytes {
		return IntroToken{}, false
	}
	y, err := base64.StdEncoding.Strict().DecodeString(w.Y)
	if err != nil || len(y) != c.OutputBytes {
		return IntroToken{}, false
	}
	epoch := uint32(w.E)
	return IntroToken{Epoch: epoch, T: t, Y: y, Hash: c.Hash(c.Input(epoch, t))}, true
}

// AckUnlessIntroTokenGenuine reports whether the token is of a redeemable
// epoch and its output is the server's own evaluation of its input (constant
// time). On a refusal it has answered (INTRO_TOKEN_INVALID, the seed's
// NAMESPACE_MISCONFIGURED, or the evaluation's failure).
func AckUnlessIntroTokenGenuine(tok IntroToken, c IntroCodec, nowMs int64, who string) bool {
	if !IntroRedeemableEpoch(tok.Epoch, nowMs) {
		AckError("INTRO_TOKEN_INVALID", "the intro token is not valid", false)
		return false
	}
	seed, reason := IntroSeed()
	if reason != "" {
		AckIntroSeedRefusal(reason)
		return false
	}
	y, err := c.Evaluate(seed, tok.Epoch, c.Input(tok.Epoch, tok.T))
	if err != nil {
		LogError(who + ": step:evaluate failed")
		AckError("SERVER_ERROR", "the intro token could not be evaluated", false)
		return false
	}
	if subtle.ConstantTimeCompare(y, tok.Y) != 1 {
		AckError("INTRO_TOKEN_INVALID", "the intro token is not valid", false)
		return false
	}
	return true
}

const (
	// introBindSQL binds an unspent token to a door with no use counted; a
	// token already spent keeps its row (its door, its uses, its window).
	introBindSQL = `INSERT INTO intro_spent (token_hash, key_epoch, door_id, uses, first_spent_min)
	 VALUES (?, ?, ?, 0, ?) ON CONFLICT(token_hash) DO NOTHING`
	// introSpendRowSQL reads a token's spend.
	introSpendRowSQL = `SELECT door_id, uses, first_spent_min FROM intro_spent WHERE token_hash = ?`
)

// IntroBindSQL / IntroSpendRowSQL, for the vectors.
const (
	IntroBindSQL     = introBindSQL
	IntroSpendRowSQL = introSpendRowSQL
)

// AckUnlessIntroTokenOpensRead is the intro door's half of a door read
// (door-keys, door-profile): no token → INTRO_TOKEN_REQUIRED; a malformed one →
// VALIDATION_FAILED `intro_token`; not genuine → INTRO_TOKEN_INVALID; spent on
// another door, or past its window → INTRO_TOKEN_SPENT. A token that passes is
// bound to the door (its spend row, no use counted). On a refusal it has
// answered.
func AckUnlessIntroTokenOpensRead(raw *IntroTokenWire, doorID string, c IntroCodec, nowMs int64, who string) bool {
	_, ok := IntroTokenOpensRead(raw, doorID, c, nowMs, who)
	return ok
}

// IntroTokenOpensRead is AckUnlessIntroTokenOpensRead, handing back the token
// it bound (for a read that counts itself against the token: door-keys,
// AckIntroTokenKeyReadsSpent).
func IntroTokenOpensRead(raw *IntroTokenWire, doorID string, c IntroCodec, nowMs int64, who string) (IntroToken, bool) {
	if raw == nil {
		AckError("INTRO_TOKEN_REQUIRED", "an intro door takes an intro token", false)
		return IntroToken{}, false
	}
	tok, ok := ParseIntroToken(*raw, c)
	if !ok {
		AckReason("VALIDATION_FAILED", "intro_token", false, nil)
		return IntroToken{}, false
	}
	if !AckUnlessIntroTokenGenuine(tok, c, nowMs, who) {
		return IntroToken{}, false
	}
	nowMin := nowMs / 60000
	if _, err := DBTransaction([]DBOp{Exec(introBindSQL, tok.Hash, tok.Epoch, doorID, nowMin)}); err != nil {
		AckDBError(who+": step:intro_bind", err)
		return IntroToken{}, false
	}
	var spends []struct {
		DoorID        string `json:"door_id"`
		Uses          int    `json:"uses"`
		FirstSpentMin int64  `json:"first_spent_min"`
	}
	if err := DBQueryV2(introSpendRowSQL, []interface{}{tok.Hash}, &spends); err != nil {
		AckDBError(who+": step:intro_spend", err)
		return IntroToken{}, false
	}
	if len(spends) != 1 {
		LogError(who + ": step:intro_spend no row after the bind")
		AckError("STORAGE_ERROR", "the intro token's spend could not be read", true)
		return IntroToken{}, false
	}
	s := spends[0]
	if s.DoorID != doorID || s.FirstSpentMin+IntroTokenWindowMin <= nowMin {
		AckError("INTRO_TOKEN_SPENT", "the intro token is spent", false)
		return IntroToken{}, false
	}
	return tok, true
}

// WHAT ONE INTRO TOKEN READS. A read binds the token
// to the door and counted no use, and the only bounds were the
// door's: 120 key reads and 20 claiming reads an hour, for every reader
// together. So one stranger with one token read the door 120 times an hour,
// 20 of them claiming a one-time prekey of each device: every other first
// contact met `door_keys_budget` around the clock, and the account's prekeys
// drained. Now a token buys a first contact's reads and no more, counted
// before the door's budgets are charged (a token past its count spends none of
// the door's):
//
//   - IntroTokenKeyReads `door.keys` reads in all: a first contact to an
//     account of WireMaxDevicesPerAccount devices reads the device list once
//     and claims once per device (DeliveryTargets: a claim names one device),
//     so twice the devices leaves one retry of each;
//
//   - IntroTokenClaims devices claimed for in all — one one-time prekey per
//     device of the account, once: a claiming read is charged the devices it
//     names (every device when it names none).
//
//   - IntroTokenProfileReads `door.profile` reads (the lookup's
//     reader asks the profile once after the keys; three leaves two retries),
//     so one token cannot spend the door's 60 profile reads an hour.
//
// Past any: INTRO_TOKEN_SPENT (`reason` `intro_token_reads`), the refusal
// the device already answers by drawing a fresh token. The counts are stamps
// under the token's hash in user_lookups (`dep:` keys, so mailbox-prune's pass
// over that range ends them past the day; a token is dead ten minutes after its
// first spend anyway). They name no reader; the hash is the one intro_spent
// already holds.
const (
	IntroTokenKeyReads     = 2 * WireMaxDevicesPerAccount
	IntroTokenClaims       = WireMaxDevicesPerAccount
	IntroTokenProfileReads = 3
)

// ReasonIntroTokenReads — the reason of an INTRO_TOKEN_SPENT read: the token
// has read what one first contact reads.
const ReasonIntroTokenReads = "intro_token_reads"

// The token-bound counts' keys. Token hashes are hex.
func IntroTokenKeyReadsKey(tokenHash string) string { return "dep:tokr:" + tokenHash }
func IntroTokenClaimsKey(tokenHash string) string   { return "dep:tokc:" + tokenHash }
func IntroTokenProfileKey(tokenHash string) string  { return "dep:tokp:" + tokenHash }

// AckIntroTokenProfileReadSpent charges one `door.profile` read to the token
// (IntroTokenProfileReads), as AckIntroTokenKeyReadsSpent charges a key read.
func AckIntroTokenProfileReadSpent(tokenHash, who string) bool {
	_, allowed, err := spendUnits(IntroTokenProfileKey(tokenHash), 1, IntroTokenProfileReads, IntroTokenProfileReads)
	return ackIntroTokenReads(allowed, err, who)
}

// ackIntroTokenReads answers a token's read count: a failure as one, past the
// count INTRO_TOKEN_SPENT (ReasonIntroTokenReads). true: the read goes on.
func ackIntroTokenReads(allowed bool, err error, who string) bool {
	if err != nil {
		AckDBError(who+": step:token_reads", err)
		return false
	}
	if !allowed {
		AckReason("INTRO_TOKEN_SPENT", ReasonIntroTokenReads, false, nil)
		return false
	}
	return true
}

// AckIntroTokenKeyReadsSpent charges one `door.keys` read to the token and,
// when `claims` > 0, that many claimed devices, and reports true when the read
// may go on. Past either count it has answered INTRO_TOKEN_SPENT
// (ReasonIntroTokenReads); a host failure as one.
func AckIntroTokenKeyReadsSpent(tokenHash string, claims int, who string) bool {
	if claims < 0 || claims > IntroTokenClaims {
		AckReason("VALIDATION_FAILED", "device_ids", false, nil)
		return false
	}
	_, allowed, err := spendUnits(IntroTokenKeyReadsKey(tokenHash), 1, IntroTokenKeyReads, IntroTokenKeyReads)
	if err == nil && allowed && claims > 0 {
		_, allowed, err = spendUnits(IntroTokenClaimsKey(tokenHash), claims, IntroTokenClaims, IntroTokenClaims)
	}
	return ackIntroTokenReads(allowed, err, who)
}

// AckIfIntroTokenOnContactDoor refuses a token sent to a contact door
// (INTRO_TOKEN_UNEXPECTED), as a deposit does.
func AckIfIntroTokenOnContactDoor(raw *IntroTokenWire) bool {
	if raw != nil {
		AckError("INTRO_TOKEN_UNEXPECTED", "a contact door takes no intro token", false)
		return true
	}
	return false
}

// THE DOOR READS' BUDGETS: per door, never per reader (the server
// knows none), in the lookups' table like a deposit's (`dep:<door_id>`), under
// keys of their own. Configuration, here and nowhere else.
const (
	DoorKeysPerHour      = 120
	DoorKeyClaimsPerHour = 20
	DoorProfilesPerHour  = 60
	DoorPresencePerHour  = 240
)

// The reasons of a RATE_LIMITED door read, with `retry_after` (seconds).
const (
	ReasonDoorKeysBudget     = "door_keys_budget"
	ReasonDoorKeyClaimBudget = "door_key_claim_budget"
	ReasonDoorProfileBudget  = "door_profile_budget"
	ReasonDoorPresenceBudget = "door_presence_budget"
)

// The budget keys of the door reads. All of them begin with the deposit
// budget's `dep:`, so mailbox-prune's pass over that prefix range removes
// their stamps too once they are past the day window (a door that stops being
// read is never spent on again). Door ids are hex, so no id spells a prefix.
const (
	doorKeysBudgetPrefix     = "dep:keys:"
	doorKeyClaimBudgetPrefix = "dep:claim:"
	doorProfileBudgetPrefix  = "dep:prof:"
	doorPresenceBudgetPrefix = "dep:pres:"
)

// THE CALL KEY CLAIM BUDGET. A call's handshake claims one one-time prekey of
// the call pool of the device it rings, through the door the caller holds. It is
// charged where the ring is (RingDoorBudgetKey): per (door, mailbox), so a
// person is called DoorCallKeyClaimsPerHour times an hour through one contact
// whatever their devices, and the worst a door can take of one device's pool in
// an hour is the pool's target less its low-water mark
// (PrekeyClaimsPerCallPoolHour). Charged just before the key is spent, so a
// device that is not published is not charged and a made-up device id leaves no
// stamp. The stamps say what a ring stamp says, so they live as long:
// prune-ring-stamps takes the `ringk:` range, and each claim's own commit prunes
// its key at the hour. The message pool keeps DoorKeyClaimBudgetKey, now spent
// by messages alone.
const DoorCallKeyClaimsPerHour = PrekeyClaimsPerCallPoolHour

// DoorCallKeyClaimBudgetKey is the call-key claim budget of a door into one mailbox.
func DoorCallKeyClaimBudgetKey(doorID, mailboxID string) string {
	return "ringk:" + doorID + ":" + mailboxID
}

// AckDoorCallKeyClaimSpent charges one call-key claim through `doorID` into
// `mailboxID` and reports true when it may go on; over budget it has answered
// RATE_LIMITED `door_key_claim_budget` with `retry_after`.
func AckDoorCallKeyClaimSpent(doorID, mailboxID, who string) bool {
	retryAfter, allowed, err := spendUnitsKept(DoorCallKeyClaimBudgetKey(doorID, mailboxID), 1,
		DoorCallKeyClaimsPerHour, DoorCallKeyClaimsPerHour, RingStampsKeep)
	return ackBudget(who+": step:budget_failed", ReasonDoorKeyClaimBudget, retryAfter, allowed, err)
}

func DoorKeysBudgetKey(doorID string) string     { return doorKeysBudgetPrefix + doorID }
func DoorKeyClaimBudgetKey(doorID string) string { return doorKeyClaimBudgetPrefix + doorID }
func DoorProfileBudgetKey(doorID string) string  { return doorProfileBudgetPrefix + doorID }
func DoorPresenceBudgetKey(doorID string) string { return doorPresenceBudgetPrefix + doorID }

// AckDoorReadBudgetSpent charges one read of `doorID` against `key`'s hourly
// `perHour` (the day's figure is 24 of them, which never binds more) and
// reports true when it may go on; over budget it has answered RATE_LIMITED
// `reason` with `retry_after`, a host failure as one.
func AckDoorReadBudgetSpent(key, reason string, perHour int, who string) bool {
	retryAfter, allowed, err := spendUnits(key, 1, perHour, perHour*24)
	return ackBudget(who+": step:budget_failed", reason, retryAfter, allowed, err)
}

// ReasonDoorFlagsBudget — the reason of a RATE_LIMITED `door.presence-flags`.
const ReasonDoorFlagsBudget = "door_flags_budget"

// DoorFlagsBudgetKey is the account's presence-flag budget in user_lookups.
func DoorFlagsBudgetKey(userID string) string { return "doorflags:" + userID }

// AckDoorFlagsBudgetSpent charges one `door.presence-flags` call to the
// account (as AckDoorRevokeBudgetSpent does).
func AckDoorFlagsBudgetSpent(userID string, perHour, perDay int) bool {
	retryAfter, allowed, err := spendUnits(DoorFlagsBudgetKey(userID), 1, perHour, perDay)
	return ackBudget("door-presence-flags: step:budget_failed", ReasonDoorFlagsBudget, retryAfter, allowed, err)
}
