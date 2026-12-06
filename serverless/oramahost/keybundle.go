package oramahost

import "errors"

// AN ACCOUNT'S KEYS, ONE READ FOR EVERY PATH THAT SERVES THEM.
//
// A sender reaches a recipient's devices with two things: the roster chain
// that says which devices the account vouches for, and
// each device's prekey bundle, a one-time prekey claimed with it for a
// handshake. Two paths serve them: the account plane (`roster.chain`,
// `prekeys.fetch`, gated by the relation statements, for a group co-member)
// and the delivery plane (`door.keys`, gated by the door alone, for a
// contact). Both call these, so a bundle or a chain served one way is the
// bundle or the chain served the other — and the one-time prekey claim, whose
// failure is silent (two handshakes on one key lose its forward secrecy with
// nothing logged), exists once.
//
// The prekey claim's reasoning — read-then-conditional-write, rows_affected
// the only authority, the low-water wake owed in the claim's own commit — is the prekeys-fetch header's, kept there beside its tests.

// ─── the roster chain ────────────────────────────────────────────────────────

// RosterChainMaxLinks bounds one answer: each link carries a co-signer's full
// credential (~1.6 KB of ML-KEM key in base64).
const RosterChainMaxLinks = 50

// RosterLinkRow is one stored roster link.
type RosterLinkRow struct {
	RosterVersion int64   `json:"roster_version"`
	RosterBlob    string  `json:"roster_blob"`
	AccountSig    string  `json:"account_sig"`
	Cosig         *string `json:"cosig"`
}

// servedLinks is the links as an answer carries them; false for a stored link
// without its co-signature, which no client can verify.
func servedLinks(links []RosterLinkRow) ([]map[string]interface{}, bool) {
	served := make([]map[string]interface{}, 0, len(links))
	for _, l := range links {
		if l.Cosig == nil {
			return nil, false
		}
		served = append(served, map[string]interface{}{
			"roster_version": l.RosterVersion,
			"roster_blob":    l.RosterBlob,
			"account_sig":    l.AccountSig,
			"cosig":          *l.Cosig,
		})
	}
	return served, true
}

// The chain's reads.
const (
	rosterLinksSQL = `SELECT roster_version, roster_blob, account_sig, cosig
	   FROM device_rosters WHERE user_id = ? AND roster_version > ?
	  ORDER BY roster_version ASC LIMIT ?`
	rosterLatestSQL = `SELECT COALESCE(MAX(roster_version), 0) AS v FROM device_rosters WHERE user_id = ?`
	rosterAnchorSQL = `SELECT account_public_key, succession_version FROM account_identities WHERE user_id = ?`
	// The database clock: every answer carries it, the refusal
	// included, and the device signs its roster links with the offset it
	// measures from it. A genesis is signed straight after a NOT_FOUND.
	rosterClockSQL = `SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now_ms`
	// When each device JOINED: the registration, which a credential renewal
	// keeps — never the credential's created_at. Owner-only.
	rosterJoinedSQL = `SELECT device_id, strftime('%Y-%m-%dT%H:%M:%fZ', registered_at_ms / 1000.0, 'unixepoch') AS created_at,
	        device_name
	   FROM device_credentials WHERE user_id = ?`
)

// RosterChainFor is `userID`'s roster links after `afterVersion`, at most
// `limit` (1..RosterChainMaxLinks), with the head, the account's anchor and
// the database clock — the answer `roster.chain` and `door.keys` (its
// `roster`) serve. `owner` adds when each device joined and what it is called:
// to anyone else that is a timeline of someone replacing their phone.
//
// On a failure it has answered — NOT_FOUND with the clock for an account that
// published no roster or no identity (never an empty chain: an empty chain
// would be the gateway asserting a membership), SERVER_ERROR for a link
// without its co-signature, a failed read — and the caller returns.
func RosterChainFor(userID string, afterVersion, limit int64, owner bool, who string) (map[string]interface{}, bool) {
	ops := []DBOp{
		Query(rosterLinksSQL, userID, afterVersion, limit),
		Query(rosterLatestSQL, userID),
		Query(rosterAnchorSQL, userID),
		Query(rosterClockSQL),
	}
	if owner {
		// In the same batch: a failed read fails the call rather than returning
		// a device list that silently cannot say when anything joined.
		ops = append(ops, Query(rosterJoinedSQL, userID))
	}
	var links []RosterLinkRow
	var latest []struct {
		V int64 `json:"v"`
	}
	var anchor []struct {
		AccountPublicKey  string `json:"account_public_key"`
		SuccessionVersion int64  `json:"succession_version"`
	}
	var clock []struct {
		NowMs int64 `json:"now_ms"`
	}
	var creds []struct {
		DeviceID   string  `json:"device_id"`
		CreatedAt  string  `json:"created_at"`
		DeviceName *string `json:"device_name"`
	}
	dests := []interface{}{&links, &latest, &anchor, &clock}
	if owner {
		dests = append(dests, &creds)
	}
	if err := DBQueryBatchInto(ops, dests); err != nil {
		AckDBError(who+": roster lookup failed", err)
		return nil, false
	}
	if len(clock) == 0 {
		AckError("STORAGE_ERROR", who+": the clock read returned no row", true)
		return nil, false
	}
	serverNow := map[string]interface{}{"server_now_ms": clock[0].NowMs}
	if len(latest) == 0 || latest[0].V == 0 {
		AckErrorWithDetails("NOT_FOUND", "no roster published for that user", false, serverNow)
		return nil, false
	}
	if len(anchor) == 0 {
		AckErrorWithDetails("NOT_FOUND", "no account identity published for that user", false, serverNow)
		return nil, false
	}
	served, ok := servedLinks(links)
	if !ok {
		AckError("SERVER_ERROR", "stored roster has no co-signature", false)
		return nil, false
	}
	result := map[string]interface{}{
		"user_id":            userID,
		"links":              served,
		"latest_version":     latest[0].V,
		"account_public_key": anchor[0].AccountPublicKey,
		"succession_version": anchor[0].SuccessionVersion,
		"server_now_ms":      clock[0].NowMs,
	}
	if owner {
		joined := map[string]interface{}{}
		names := map[string]interface{}{}
		for _, c := range creds {
			joined[c.DeviceID] = c.CreatedAt
			if c.DeviceName != nil && *c.DeviceName != "" {
				names[c.DeviceID] = *c.DeviceName
			}
		}
		result["device_joined_at"] = joined
		result["device_names"] = names
	}
	return result, true
}

// ─── a device's prekey bundle ────────────────────────────────────────────────

// PrekeyNotPublishedLapsed names a device whose credential lapsed:
// its account no longer vouches for it, so its bundle is handed to nobody. A
// reason beside PrekeyNotPublishedCredential and _SignedPrekey: three facts.
const PrekeyNotPublishedLapsed = "lapsed"

// KeyCredentialRow is the device credential a bundle is served from.
type KeyCredentialRow struct {
	Suite      int64  `json:"suite"`
	Ed25519Pub string `json:"ed25519_pub"`
	X25519Pub  string `json:"x25519_pub"`
	MlkemPub   string `json:"mlkem_pub"`
	AccountSig string `json:"account_sig"`
	CreatedAt  string `json:"created_at"`
	ExpiresAt  string `json:"expires_at"`
	Lapsed     *int64 `json:"lapsed"`
	// The delivery key stored beside the credential.
	DeliveryX25519Pub string `json:"delivery_x25519_pub"`
	DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
}

// SignedPrekeyRow is the current signed prekey, with the mark that names it.
type SignedPrekeyRow struct {
	SpkID      string `json:"spk_id"`
	SpkSeq     int64  `json:"spk_seq"`
	AcceptedAt string `json:"accepted_at"`
	Suite      int64  `json:"suite"`
	// The session suites the device accepts (anchat-prekey-v5, migration 0290): signed after the suite, served as stored.
	SessionSuites int64  `json:"session_suites"`
	X25519SpkPub  string `json:"x25519_spk_pub"`
	MlkemSpkPub   string `json:"mlkem_spk_pub"`
	DeviceSig     string `json:"device_sig"`
	CreatedAt     string `json:"created_at"`
}

// The bundle's reads. `created_at` is served because BOTH signatures cover it:
// the account's over the credential and the device's over the signed
// prekey. The signed prekey is the pair the device's mark names, the
// newest the server accepted.
const (
	keyCredentialSQL = `SELECT suite, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at,
		        delivery_x25519_pub, delivery_mlkem_pub,
		        (expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS lapsed
		   FROM device_credentials WHERE user_id = ? AND device_id = ?
		    AND NOT EXISTS (SELECT 1 FROM users u
		                     WHERE u.user_id = device_credentials.user_id AND u.deleted_at IS NOT NULL)
		  LIMIT 1`
	signedPrekeySQL = `SELECT m.spk_id, m.spk_seq, m.accepted_at, s.suite, s.session_suites, s.x25519_spk_pub, s.mlkem_spk_pub,
		        s.device_sig, s.created_at
		   FROM signed_prekey_marks m
		   JOIN user_signed_prekeys s
		     ON s.user_id = m.user_id AND s.device_id = m.device_id AND s.spk_id = m.spk_id
		  WHERE m.user_id = ? AND m.device_id = ?
		  LIMIT 1`
)

// ServedKeyBundle is the bundle an answer carries: everything a verifier needs
// to rebuild the bytes the account (credential) and the device (signed
// prekey) signed. The two suites are among them, and the session
// suites the signed prekey advertises, from which an initiator selects
// a session's suite; never defaulted: a row that names none is served as none
// (0, which is no set), and the client names it.
func ServedKeyBundle(userID, deviceID, pool string, cred KeyCredentialRow, spk SignedPrekeyRow) map[string]interface{} {
	return map[string]interface{}{
		"user_id":    userID,
		"device_id":  deviceID,
		"pool":       pool,
		"cred_suite": cred.Suite,
		"spk_suite":  spk.Suite,
		// The set the device signed into its prekey: the reader refuses 0 and a
		// set naming no suite it knows by name, as prekeys-publish did before
		// storing it; an unknown bit beside a known one is served as signed.
		"session_suites": spk.SessionSuites,
		"ed25519_pub":    cred.Ed25519Pub,
		"x25519_pub":     cred.X25519Pub,
		"mlkem_pub":      cred.MlkemPub,
		// The commitment the account signed inside the credential, recomputed
		// from the delivery keys stored beside it, and the keys themselves.
		// "" for a row with no delivery key, which no reader verifies.
		"delivery_keys_hash":  ServedDeliveryKeysHash(cred.Suite, cred.DeliveryX25519Pub, cred.DeliveryMlkemPub),
		"delivery_x25519_pub": cred.DeliveryX25519Pub,
		"delivery_mlkem_pub":  cred.DeliveryMlkemPub,
		"account_sig":         cred.AccountSig,
		"cred_created_at":     cred.CreatedAt,
		"expires_at":          cred.ExpiresAt,
		"spk_id":              spk.SpkID,
		"spk_seq":             spk.SpkSeq,
		"x25519_spk_pub":      spk.X25519SpkPub,
		"mlkem_spk_pub":       spk.MlkemSpkPub,
		"device_sig":          spk.DeviceSig,
		"spk_created_at":      spk.CreatedAt,
	}
}

// ErrKeyBundleRead is a failed read of a bundle; the database's own text is
// the caller's to log, never to put on the wire.
var ErrKeyBundleRead = errors.New("key bundle lookup failed")

// KeyBundle is one device's bundle, or why it is not served.
type KeyBundle struct {
	// NotPublished is "" when the bundle is served, else
	// PrekeyNotPublishedCredential (no credential: never registered, or
	// revoked), PrekeyNotPublishedLapsed or PrekeyNotPublishedSignedPrekey.
	NotPublished string
	Bundle       map[string]interface{}
	// SpkAcceptedAt is the moment the server accepted the signed prekey: the
	// device's own fact, for its account alone (prekeys-fetch).
	SpkAcceptedAt string
}

// KeyBundleFor reads `deviceID`'s bundle of `userID` for `pool` ("msg" or
// "call"), without claiming a one-time prekey (ClaimOneTimePrekey). A device
// that is not served is named, never an error: a sender skips that device
// alone (a device its account just admitted publishes a moment after).
//
// A VANISHED ACCOUNT HAS NO CREDENTIAL. Its vanish deletes its
// devices' credentials and prekeys in its own commit; the credential read
// holds the same for an account whose rows outlived its vanish (`deleted_at`
// on its users row: vanished before that), so no path serves its bundle and
// no sender opens a session nobody will read. It is the account's true state,
// so its name is the one a deleted credential has (no_credential).
func KeyBundleFor(userID, deviceID, pool string) (KeyBundle, error) {
	var creds []KeyCredentialRow
	if !DBQueryInto(keyCredentialSQL, []interface{}{userID, deviceID}, &creds) {
		return KeyBundle{}, ErrKeyBundleRead
	}
	if len(creds) == 0 {
		return KeyBundle{NotPublished: PrekeyNotPublishedCredential}, nil
	}
	if creds[0].Lapsed == nil {
		return KeyBundle{}, ErrKeyBundleRead
	}
	if *creds[0].Lapsed != 0 {
		return KeyBundle{NotPublished: PrekeyNotPublishedLapsed}, nil
	}
	var spks []SignedPrekeyRow
	if !DBQueryInto(signedPrekeySQL, []interface{}{userID, deviceID}, &spks) {
		return KeyBundle{}, ErrKeyBundleRead
	}
	if len(spks) == 0 {
		return KeyBundle{NotPublished: PrekeyNotPublishedSignedPrekey}, nil
	}
	return KeyBundle{
		Bundle:        ServedKeyBundle(userID, deviceID, pool, creds[0], spks[0]),
		SpkAcceptedAt: spks[0].AcceptedAt,
	}, nil
}

// ─── the one-time prekey claim ───────────────────────────────────────────────

const (
	// PrekeyCandidatesPerRound: small, so under no contention the first one
	// wins and the candidates have little time to go stale.
	PrekeyCandidatesPerRound = 5
	// PrekeyClaimRounds: two rounds tell "genuinely empty" from "briefly
	// contended"; one would push callers onto the signed-prekey-only path
	// during an ordinary burst.
	PrekeyClaimRounds = 2
	// prekeyClaimStatements is where the wake's statements begin in the
	// claim's commit: after the UPDATE.
	prekeyClaimStatements = 1
)

const (
	prekeyCandidatesSQL = `SELECT opk_id, x25519_opk_pub, mlkem_opk_pub
			   FROM user_one_time_prekeys
			  WHERE user_id = ? AND device_id = ? AND pool = ? AND used = 0
			  ORDER BY created_at LIMIT ?`
	// THE CLAIM. `used = 0` in the WHERE clause is what makes it exclusive;
	// rows_affected is the only thing that may be believed.
	prekeyClaimSQL = `UPDATE user_one_time_prekeys SET used = 1
				  WHERE user_id = ? AND device_id = ? AND opk_id = ? AND used = 0`
)

// ClaimedPrekey is the one-time prekey a claim actually took. The JSON tags are
// the wire shape the client reads.
type ClaimedPrekey struct {
	OpkID        string `json:"opk_id"`
	X25519OpkPub string `json:"x25519_opk_pub"`
	MlkemOpkPub  string `json:"mlkem_opk_pub"`
}

// errCandidateLookup is a read failure, distinct from the write failures the
// caller reports with the database's own error text.
var errCandidateLookup = errors.New("prekey candidate lookup failed")

// ClaimOneTimePrekey takes exactly one unused one-time prekey of the device's
// pool, or reports exhaustion (nil, nil): the pool may be genuinely empty, or
// every candidate taken by a concurrent claim. Both leave the caller with a
// valid signed-prekey-only bundle. The caller charged the claim first.
//
// The SELECT proposes candidates; it does not reserve them. The UPDATE
// re-checks `used = 0` itself and its row count is the entire result, so two
// claims racing for one key see exactly one non-zero rows_affected.
func ClaimOneTimePrekey(userID, deviceID, pool string) (*ClaimedPrekey, error) {
	for round := 0; round < PrekeyClaimRounds; round++ {
		var cands []ClaimedPrekey
		if !DBQueryInto(prekeyCandidatesSQL, []interface{}{userID, deviceID, pool, PrekeyCandidatesPerRound}, &cands) {
			return nil, errCandidateLookup
		}
		if len(cands) == 0 {
			// Genuinely empty, not contended. An empty pool is below any mark:
			// the device is owed its wake if it has not had it.
			oweLowWake(userID, deviceID, pool)
			return nil, nil
		}
		for i := range cands {
			// The wake the pool may now be owed is in the claim's commit.
			ops := append([]DBOp{Exec(prekeyClaimSQL, userID, deviceID, cands[i].OpkID)},
				PrekeyLowWakeOps(userID, deviceID, pool)...)
			res, err := DBTransaction(ops)
			if err != nil {
				return nil, err
			}
			// Sent whether or not this claim won the key: the pool is what it
			// is, and a loser that found it low owed the same wake.
			if PrekeyLowOwed(res, prekeyClaimStatements) {
				SendPrekeyLowWake(userID, deviceID)
			}
			if res.At(0).RowsAffected == 1 {
				return &cands[i], nil
			}
			// 0: another claim took it between our read and our write.
		}
	}
	// Every candidate in every round was taken by someone else: to the caller
	// the same as an empty pool, which is correct — this claim got no key.
	return nil, nil
}

// oweLowWake owes the wake of a pool found empty, in a commit of its own,
// skipped when the device is already known to have been woken. It never fails
// the claim, and says so when it could not do its work: a note that could not
// be read is neither "woken" nor "not woken", and nothing is written.
func oweLowWake(userID, deviceID, pool string) {
	marked, ok := PrekeyLowMarked(userID, deviceID)
	if !ok {
		LogError("prekeys.low_wake_unchecked pool=" + pool + ": the note of a wake could not be read; none was owed")
		return
	}
	if marked {
		return
	}
	res, err := DBTransaction(PrekeyLowWakeOps(userID, deviceID, pool))
	if err != nil {
		LogError("prekeys.low_wake_not_owed pool=" + pool + ": " + err.Error())
		return
	}
	if PrekeyLowOwed(res, 0) {
		SendPrekeyLowWake(userID, deviceID)
	}
}

// The statements, for the vectors.
const (
	RosterLinksSQL      = rosterLinksSQL
	KeyCredentialSQL    = keyCredentialSQL
	SignedPrekeySQL     = signedPrekeySQL
	PrekeyCandidatesSQL = prekeyCandidatesSQL
	PrekeyClaimSQL      = prekeyClaimSQL
)
