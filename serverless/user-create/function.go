// user-create — handler for `user.create`. Creates the user row and the
// account's addresses in one atomic step during signup — the only writer of
// `wallets`.
//
// Auth model:
//
//	The caller arrives with a JWT issued by the gateway after successful
//	wallet-signature challenge. `oh.GetCallerJwtSubject()` returns the
//	verified wallet address from the JWT `sub` claim — distinct from
//	`oh.GetCallerWallet()` which can be eclipsed by an X-API-Key namespace
//	identity. We require:
//	  - the wallet is a Solana address, equal to the caller's JWT-verified
//	    wallet: it becomes the account's identity (oramahost identity.go)
//	  - that wallet is not already linked to another user (idempotent resume)
//	  - the username is still available (any row — a pending signup reserves
//	    its name)
//
// The account's EVM and Bitcoin addresses come with it as RECEIVE addresses
// (`receive_addresses`): where friends send it transfers. Nothing proves who
// holds them and nothing is decided by them — not identity, not tier, not
// payouts — so they are written as given, not primary, and an address
// another account also lists is no conflict (0109). They used to be added
// afterwards by `wallet.link`, which took any address on any chain, made it
// primary on request, and so let a caller claim a Solana address it did not
// hold.
//
// WHAT IT WRITES OF A PERSON. The username, as its
// keyed TAG (oramahost/usertag.go), and nothing else: no display name, no bio, no
// avatar. The device mints the profile key and publishes the first encrypted
// profile (`profile.publish`) once the account is live. The `user.created` event
// carries ids and the account's addresses and no profile field — the events log
// keeps it for a week.
//
// Idempotent on the wallet: a resubmission is answered as a resume, with the
// account's own ids.
//
// What the server decides, not the client: the account's time — every created_at here is the server's, the
// client sends none; the shape of the ids it chose — lowercase UUIDv4, the
// form the app mints, so no id collides with or passes for a seeded or system
// row; and how many accounts the namespace creates in an hour, in two buckets
// told apart by the device's attestation (`oh.AckSignupBudgetSpent`: a script
// without the genuine app spends only the unattested one).
package main

import (
	"strings"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID          string `json:"user_id"`
	Username        string `json:"username"`
	WalletID        string `json:"wallet_id"`
	WalletAddress   string `json:"wallet_address"`
	ChainType       string `json:"chain_type"`
	WalletSignature string `json:"wallet_signature"`
	// At most one per receive chain (receiveChains).
	ReceiveAddresses []receiveAddress `json:"receive_addresses"`
}

type receiveAddress struct {
	WalletID      string `json:"wallet_id"`
	ChainType     string `json:"chain_type"`
	WalletAddress string `json:"wallet_address"`
}

// The chains an account lists a receive address on, besides its Solana
// identity.
var receiveChains = map[string]bool{"ETH": true, "BTC": true}

// validReceiveAddresses: one per receive chain at most, every field present,
// none naming the Solana identity's chain or a wallet_id already used, and
// each a well-formed address of its chain.
//
// The form is what keeps a receive address from ever reading as an identity,
// however a lookup compares: an EVM address is 0x and hex, a Bitcoin one a
// checksummed bech32 `bc1…`, and a Solana address is base58, which has no `0`
// — so no Solana address, in any case, passes for either, and no account can
// list someone's Solana address as its own receive address.
func validReceiveAddresses(identityWalletID string, list []receiveAddress) bool {
	seenChain := map[string]bool{}
	seenID := map[string]bool{identityWalletID: true}
	for _, a := range list {
		if !oh.IsUUIDv4(a.WalletID) || a.WalletAddress == "" {
			return false
		}
		if !receiveChains[a.ChainType] || seenChain[a.ChainType] || seenID[a.WalletID] {
			return false
		}
		if a.ChainType == "ETH" && !validEVMAddress(a.WalletAddress) {
			return false
		}
		if a.ChainType == "BTC" && !validBitcoinAddress(a.WalletAddress) {
			return false
		}
		seenChain[a.ChainType] = true
		seenID[a.WalletID] = true
	}
	return true
}

type response struct {
	UserID string `json:"user_id"`
	// The account's time, as the server stamped it.
	CreatedAt string `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" || req.Username == "" || req.WalletID == "" ||
		req.WalletAddress == "" || req.ChainType == "" {
		oh.AckError("VALIDATION_FAILED",
			"user_id, username, wallet_id, wallet_address, chain_type are required",
			false)
		return
	}
	// The username rule, server-side (validators.ts): a letter, then letters,
	// digits or underscore, 1-32 characters. Normalised (lower case) once; every
	// check below and the tag are over the normalised name.
	norm, err := oh.NormalizeUsername(strings.TrimSpace(req.Username))
	if err != nil {
		oh.AckError("VALIDATION_FAILED", "username must be a letter followed by letters, digits or underscores, 1-32 characters", false)
		return
	}
	if !oh.IsUUIDv4(req.UserID) || !oh.IsUUIDv4(req.WalletID) {
		oh.AckError("VALIDATION_FAILED", "user_id and wallet_id must be lowercase UUIDv4", false)
		return
	}
	if req.ChainType != "SOL" {
		oh.AckError("VALIDATION_FAILED", "an account signs up with its Solana address", false)
		return
	}
	if !validReceiveAddresses(req.WalletID, req.ReceiveAddresses) {
		oh.AckError("VALIDATION_FAILED",
			"receive_addresses: at most one ETH and one BTC, each with wallet_id and wallet_address",
			false)
		return
	}

	caller := oh.GetCallerJwtSubject()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// A Solana address: base58 of a 32-byte key. An EVM sign-in JWT names a 0x
	// address, which must not become an account's identity.
	if !validSolanaAddress(req.WalletAddress) {
		oh.AckError("VALIDATION_FAILED", "wallet_address is not a Solana address", false)
		return
	}
	// Strict caller match, exact: a Solana address is case-sensitive base58.
	if caller != req.WalletAddress {
		oh.AckError("AUTH_FORBIDDEN",
			"wallet_address must match the caller's authenticated wallet "+
				"(caller="+caller+", payload="+req.WalletAddress+", chain="+req.ChainType+")",
			false)
		return
	}

	// Resume-or-create: if THIS wallet already has a user, that's the
	// authoritative user — return it instead of creating a duplicate. Lets
	// users recover from incomplete signups without losing their account. It
	// is also the one answer to a retry of this very signup: the same wallet,
	// answered with its real row (a separate idempotency answer
	// was a second, row-less shape of the same fact).
	// A failed read is said: taken for "no account", it would go on to create
	// a second one for this wallet.
	existingUserID, ok := oh.IdentityUserID(req.WalletAddress)
	if !ok {
		oh.AckError("STORAGE_ERROR", "account lookup failed", true)
		return
	}
	if existingUserID != "" {
		// The account it already is — its own ids, never this attempt's
		// fields under its id. No profile field: the device reads its own
		// profile through `profile.fetch`.
		var rows []map[string]interface{}
		if !oh.DBQueryInto(
			`SELECT user_id, is_active, created_at, updated_at
			 FROM users WHERE user_id = ? LIMIT 1`,
			[]interface{}{existingUserID}, &rows,
		) {
			oh.AckError("STORAGE_ERROR", "account lookup failed", true)
			return
		}
		if len(rows) == 0 {
			oh.AckError("SERVER_ERROR", "the account this wallet is has no user row", false)
			return
		}
		oh.AckOk(map[string]interface{}{
			"user_id": existingUserID,
			"resumed": true,
			"user":    rows[0],
		})
		return
	}

	// A NEW account only. The user_id is the caller's to choose and every
	// account's is public (user.search), and the commit below used to update an
	// existing row in place: any caller could sign up "as" someone else's
	// user_id — overwrite the profile and put its own address on the account. A retry of this signup never gets here: the
	// resume above answers it first.
	var taken []struct {
		C int `json:"c"`
	}
	if !oh.DBQueryInto(`SELECT 1 AS c FROM users WHERE user_id = ? LIMIT 1`,
		[]interface{}{req.UserID}, &taken) {
		oh.AckError("STORAGE_ERROR", "account lookup failed", true)
		return
	}
	if len(taken) > 0 {
		oh.AckError("CONFLICT", "this account id is taken", false)
		return
	}

	// The name is looked up as its tag: the namespace's pepper, or a refusal
	// that says it is missing (never "the name is free").
	pepper, ok := oh.AckPepperOrFail("user-create")
	if !ok {
		return
	}
	tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, norm)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not tag the username", false)
		return
	}

	// Reserved names: a name the operator holds (oramahost/reservednames.go) is never taken at signup. A grant is to an
	// account, and a signup has none yet: the account signs up with a free name
	// and takes the held one later with a rename the operator granted it.
	//
	// It runs on the NORMALISED name, before it is hashed, and AFTER the
	// resume above: a retry of a signup is answered as the account it made.
	// A read that failed is said, never "free".
	claim := oh.NameClaim{Name: norm, Key: tag, Kind: oh.NameKindUsername}
	reservation, ok := oh.NameReservation(claim)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read whether the username is reserved", true)
		return
	}
	if reservation != oh.NameFree {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "this username is reserved", false,
			map[string]interface{}{"reason": oh.ReasonNameReserved})
		return
	}

	// Username uniqueness — check ANY row (not just is_active=1), so that
	// a pending signup (mid-mnemonic) reserves the name and a concurrent
	// second signup with the same username can't squat-lock. Filtering by
	// is_active=1 here let two pending users both pass the check. With this
	// stricter check the second signup gets a clean CONFLICT response and the
	// first user's data stays intact.
	var unameRows []struct {
		UserID string `json:"user_id"`
	}
	if !oh.DBQueryInto(
		`SELECT user_id FROM users
		 WHERE username_tag = ?
		 LIMIT 1`,
		[]interface{}{tag},
		&unameRows,
	) {
		// Taken for "free", it would let the INSERT fail on the UNIQUE index —
		// or, without one, hand a name to two accounts.
		oh.AckError("STORAGE_ERROR", "username lookup failed", true)
		return
	}
	if len(unameRows) > 0 {
		oh.AckError("CONFLICT", "username already taken", false)
		return
	}

	// How many accounts the namespace makes, in the bucket the caller's
	// attestation names (oh.AckSignupBudgetSpent): after every
	// check that refuses, so a signup refused for its name spends nothing, and
	// after the resume above, which makes no account. Counted and recorded in
	// one statement: signups in flight at the same moment cannot all take the
	// last slot.
	if !oh.AckSignupBudgetSpent() {
		return
	}

	// Allocate seq + write user + wallet + events_log + idem
	// record inside ONE Raft commit. On devnet the voters are
	// cross-region so each rqlite write pays ~450ms; the legacy multi-call
	// shape paid that 7-9× per signup.
	topic := "user/" + req.UserID + "/account"
	// The account's time is the server's: a client could date its
	// own account into the past or the future.
	createdAt := oh.NowIso()
	// The event is built from the request's own fields, not read back: inside a
	// batched commit a read runs BEFORE the INSERT, so for a brand-new signup it
	// would return no row. It carries NO profile field: the events log
	// keeps it for a week, and the profile reaches a device by `profile.fetch`.
	eventData := map[string]interface{}{
		"user_id":          req.UserID,
		"is_active":        0,
		"status":           "OFFLINE",
		"created_at":       createdAt,
		"updated_at":       createdAt,
		"server_timestamp": oh.NowMillis(),
		// The account's addresses, bundled into the canonical signup event —
		// there is no other event that carries them. Without the identity the
		// signing-in device's applyUserCreated would land the user row but NOT
		// the primary wallet, leaving local `wallets` with no SOL row and
		// breaking reconcileNftTier (it scans chain_type='SOL').
		"wallet_id":      req.WalletID,
		"wallet_address": req.WalletAddress,
		"chain_type":     req.ChainType,
		"is_primary":     1,
		"verified_at":    createdAt,
		// The receive addresses, in the same event: applyUserCreated lands
		// them with the user row.
		"receive_addresses": receiveEventRows(req.ReceiveAddresses, createdAt),
	}
	ids := map[string]string{
		"user_id":    req.UserID,
		"created_at": createdAt,
	}

	ops := []oh.DBOp{}
	ops = append(ops, oh.SeqAllocOps(topic)...)
	// The hold judged again in the commit (oh.NameClaimOps, with no account no
	// grant applies): a name held since the read above fails the whole commit
	// at claimAt.
	claimAt := len(ops)
	ops = append(ops, oh.NameClaimOps(claim, oh.Always())...)
	ops = append(ops,
		// Insert user row in PENDING state (is_active=0). Username is held by
		// the row regardless of is_active so a concurrent signup with the same
		// name gets rejected by the check above. A NEW row only (see the
		// account-id check above): every write of this commit is a plain
		// INSERT, so a race that slips past the reads fails the commit rather
		// than writing into a row that is not this signup's.
		oh.Exec(
			`INSERT INTO users
			    (user_id, username_tag, is_active, status, created_at, updated_at)
			 VALUES (?, ?, 0, 'OFFLINE', ?, ?)`,
			req.UserID, tag, createdAt, createdAt,
		),
		// The Solana identity: the primary.
		oh.Exec(
			`INSERT INTO wallets
			    (wallet_id, user_id, chain_type, wallet_address, is_primary,
			     verified_at, signature, created_at)
			 VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
			req.WalletID, req.UserID, req.ChainType, req.WalletAddress,
			createdAt, req.WalletSignature, createdAt,
		),
	)
	// Receive addresses: not primary, never verified.
	for _, a := range req.ReceiveAddresses {
		ops = append(ops, oh.Exec(
			`INSERT INTO wallets
			    (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at)
			 VALUES (?, ?, ?, ?, 0, ?)`,
			a.WalletID, req.UserID, a.ChainType, a.WalletAddress, createdAt,
		))
	}
	ops = append(ops, oh.AppendEventOp(topic, "user.created", eventData))
	fetchIdx := len(ops)
	ops = append(ops, oh.SeqFetchOp(topic))

	result, err := oh.DBTransaction(ops)
	if err != nil {
		if oh.ConstraintFailedAt(err, claimAt) {
			oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNameReserved, false, nil)
			return
		}
		oh.AckDBError("batched signup commit failed", err)
		return
	}
	seq := oh.ExtractSeq(result.Results[fetchIdx])
	if seq == 0 {
		oh.AckError("STORAGE_ERROR", "no seq allocated for account topic", true)
		return
	}

	// Off-Raft publish — single topic, no fan-out needed.
	oh.PubSubPublish(topic, oh.WrapWake(topic, oh.WakeUp{
		Topic:           topic,
		Seq:             seq,
		Type:            "user.created",
		IDs:             ids,
		ServerTimestamp: oh.NowMillis(),
	}))

	oh.AckOk(response{UserID: req.UserID, CreatedAt: createdAt})
}

// receiveEventRows is the receive addresses as user.created carries them.
func receiveEventRows(list []receiveAddress, createdAt string) []map[string]interface{} {
	rows := make([]map[string]interface{}, 0, len(list))
	for _, a := range list {
		rows = append(rows, map[string]interface{}{
			"wallet_id":      a.WalletID,
			"chain_type":     a.ChainType,
			"wallet_address": a.WalletAddress,
			"created_at":     createdAt,
		})
	}
	return rows
}

// validEVMAddress: 0x and 40 hex digits, in any case (checksum or not).
func validEVMAddress(a string) bool {
	if len(a) != 42 || a[0] != '0' || (a[1] != 'x' && a[1] != 'X') {
		return false
	}
	for i := 2; i < len(a); i++ {
		c := a[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

const bech32Charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

// validBitcoinAddress: a mainnet segwit address (BIP-173 bech32 for version
// 0, BIP-350 bech32m for 1-16), lower case, checksum verified — what the
// account's seed derives (BIP-84 P2WPKH, `bc1q…`).
func validBitcoinAddress(a string) bool {
	if !strings.HasPrefix(a, "bc1") {
		return false
	}
	data := make([]byte, 0, len(a)-3)
	for i := 3; i < len(a); i++ {
		v := strings.IndexByte(bech32Charset, a[i])
		if v < 0 {
			return false
		}
		data = append(data, byte(v))
	}
	if len(data) < 8 || data[0] > 16 {
		return false
	}
	// The witness program: the 5-bit groups between the version and the
	// 6-group checksum, as bytes, with no more than 4 zero padding bits.
	groups := data[1 : len(data)-6]
	bits := len(groups) * 5
	if pad := bits % 8; pad > 4 || groups[len(groups)-1]&(1<<uint(pad)-1) != 0 {
		return false
	}
	program := bits / 8
	if data[0] == 0 && program != 20 && program != 32 || program < 2 || program > 40 {
		return false
	}
	// hrp "bc", expanded: high bits, 0, low bits.
	values := append([]byte{'b' >> 5, 'c' >> 5, 0, 'b' & 31, 'c' & 31}, data...)
	check := bech32Polymod(values)
	if data[0] == 0 {
		return check == 1
	}
	return check == 0x2bc830a3
}

func bech32Polymod(values []byte) uint32 {
	gen := [5]uint32{0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3}
	chk := uint32(1)
	for _, v := range values {
		top := chk >> 25
		chk = (chk&0x1ffffff)<<5 ^ uint32(v)
		for i := 0; i < 5; i++ {
			if (top>>uint(i))&1 == 1 {
				chk ^= gen[i]
			}
		}
	}
	return chk
}

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

// validSolanaAddress: base58 that decodes to exactly 32 bytes (an Ed25519
// public key), as the Solana address the gateway verified at sign-in is.
func validSolanaAddress(a string) bool {
	if len(a) < 32 || len(a) > 44 {
		return false
	}
	// Big-endian base-256 accumulator.
	num := []byte{}
	for i := 0; i < len(a); i++ {
		d := strings.IndexByte(base58Alphabet, a[i])
		if d < 0 {
			return false
		}
		carry := d
		for j := len(num) - 1; j >= 0; j-- {
			carry += int(num[j]) * 58
			num[j] = byte(carry & 0xff)
			carry >>= 8
		}
		for carry > 0 {
			num = append([]byte{byte(carry & 0xff)}, num...)
			carry >>= 8
		}
	}
	zeros := 0
	for zeros < len(a) && a[zeros] == '1' {
		zeros++
	}
	return zeros+len(num) == 32
}
