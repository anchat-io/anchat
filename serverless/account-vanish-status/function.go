// account-vanish-status — handler for `account.vanish-status`.
//
// WHO ASKS. A device whose account was vanished from another device. The
// vanish deleted the account's wallets, and every call resolves its caller
// through its wallet — so this device can reach nothing else: the router
// answers it `ACCOUNT_NOT_FOUND`, and this is the one call it may still make.
//
// WHAT IT GETS. The vanish exactly as a device signed it —
//
//	Sign_{I_dev}("anchat-vanish-v4" ∥ suite ∥ user_id ∥ roster_version ∥ nonce ∥ timestamp)
//
// — the signing device's credential, and the roster links after the version
// the asking device already verified, up to the signed one. The asking device
// checks the chain from its own recorded head, that the signer was listed at
// that version under that credential, and the signature. It wipes on that,
// never on this function's word: a server that could make devices wipe
// themselves by saying so would not need the seed to destroy an account.
//
// NO CALLER MAPPING. There is no account left to map a caller to, so nothing
// here depends on one. What it serves is a signed public statement and roster
// links a contact can already read; it is served for any user id, to any
// authenticated wallet — also one with no account (the router lets this one
// op through for exactly that caller). The exposure beyond `roster.chain` is
// only that: reachable without an account. The signer's credential it adds is
// already inside the links it co-signed. (The vanish is no longer announced on a
// shared topic: peers learn it from `account.purged`
// and the gated `users.reconcile`; this statement is the one thing a stranger
// holding an id can still ask.)
package main

import (
	oh "anchat/serverless/oramahost"
)

const maxLinks = 50

type request struct {
	UserID       string `json:"user_id"`
	AfterVersion *int64 `json:"after_version"`
}

type statementRow struct {
	DeviceID       string `json:"device_id"`
	RosterVersion  int64  `json:"roster_version"`
	Nonce          string `json:"nonce"`
	SignedAt       string `json:"signed_at"`
	DeviceSig      string `json:"device_sig"`
	VanishedAt     string `json:"vanished_at"`
	CredSuite      int64  `json:"cred_suite"`
	CredEd25519Pub string `json:"cred_ed25519_pub"`
	CredX25519Pub  string `json:"cred_x25519_pub"`
	CredMlkemPub   string `json:"cred_mlkem_pub"`
	CredAccountSig string `json:"cred_account_sig"`
	// The delivery-key commitment of the stored credential (base64).
	CredDeliveryKeysHash string `json:"cred_delivery_keys_hash"`
	CredCreatedAt        string `json:"cred_created_at"`
	CredExpiresAt        string `json:"cred_expires_at"`
}

type linkRow struct {
	RosterVersion int64   `json:"roster_version"`
	RosterBlob    string  `json:"roster_blob"`
	AccountSig    string  `json:"account_sig"`
	Cosig         *string `json:"cosig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id is required", false)
		return
	}
	// Explicit, never defaulted, as in roster.chain: "from genesis" is 0.
	if req.AfterVersion == nil || *req.AfterVersion < 0 {
		oh.AckError("VALIDATION_FAILED", "after_version must be a non-negative integer", false)
		return
	}

	var statements []statementRow
	var links []linkRow
	err := oh.DBQueryBatchInto(
		[]oh.DBOp{
			oh.Query(
				`SELECT device_id, roster_version, nonce, signed_at, device_sig, vanished_at,
				        cred_ed25519_pub, cred_x25519_pub, cred_mlkem_pub, cred_account_sig,
				        cred_created_at, cred_expires_at, cred_suite, cred_delivery_keys_hash
				   FROM vanished_accounts WHERE user_id = ?`,
				req.UserID,
			),
			// Only links the asking device has not verified, up to the version
			// the vanish was signed over (bounded by the join below).
			oh.Query(
				`SELECT r.roster_version, r.roster_blob, r.account_sig, r.cosig
				   FROM device_rosters r
				   JOIN vanished_accounts v ON v.user_id = r.user_id
				  WHERE r.user_id = ? AND r.roster_version > ? AND r.roster_version <= v.roster_version
				  ORDER BY r.roster_version ASC LIMIT ?`,
				req.UserID, *req.AfterVersion, maxLinks,
			),
		},
		[]interface{}{&statements, &links},
	)
	if err != nil {
		oh.AckDBError("account.vanish-status: lookup failed", err)
		return
	}
	if len(statements) == 0 {
		// Not "not found": the account may simply exist. The asking device
		// learns that nothing was vanished and looks elsewhere for why it
		// was refused — two facts, two answers.
		oh.AckOk(map[string]interface{}{"vanished": false})
		return
	}
	st := statements[0]
	served := make([]map[string]interface{}, 0, len(links))
	for _, l := range links {
		if l.Cosig == nil {
			// A link without its co-signature is one no client can verify.
			oh.AckError("SERVER_ERROR", "stored roster has no co-signature", false)
			return
		}
		served = append(served, map[string]interface{}{
			"roster_version": l.RosterVersion,
			"roster_blob":    l.RosterBlob,
			"account_sig":    l.AccountSig,
			"cosig":          *l.Cosig,
		})
	}
	oh.AckOk(map[string]interface{}{
		"vanished": true,
		"statement": map[string]interface{}{
			"user_id":        req.UserID,
			"device_id":      st.DeviceID,
			"roster_version": st.RosterVersion,
			"nonce":          st.Nonce,
			"timestamp":      st.SignedAt,
			"device_sig":     st.DeviceSig,
			"vanished_at":    st.VanishedAt,
			"credential": map[string]interface{}{
				// The suite the account signed the credential under: part of
				// the signed bytes, so a verifier cannot rebuild them without it.
				"suite":       st.CredSuite,
				"ed25519_pub": st.CredEd25519Pub,
				"x25519_pub":  st.CredX25519Pub,
				"mlkem_pub":   st.CredMlkemPub,
				"account_sig": st.CredAccountSig,
				// Signed inside the credential: without it the
				// account's signature cannot be rebuilt.
				"delivery_keys_hash": st.CredDeliveryKeysHash,
				"created_at":         st.CredCreatedAt,
				"expires_at":         st.CredExpiresAt,
			},
		},
		"links": served,
	})
}
