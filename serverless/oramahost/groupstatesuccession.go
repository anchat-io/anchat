package oramahost

import "encoding/json"

// A SUCCESSION IS HELD TO THE SERVER'S OWN RECORD OF THE VANISH.
//
// When a public group's owner vanishes, the vanish hands the group to an admin
// (ResolveOwnedGroups). The admin's device then signs the link that drops the
// owner and crowns itself, carrying the vanish proof: the statement the owner's
// device signed and the roster link it was signed over, as account.vanish-status
// serves them. Every member checks that proof against the key the chain records
// for the owner (vanishProof.ts).
//
// The guard must not store a succession no member would accept — the position
// is claimed for good — so it asks the one thing it can answer without
// re-verifying what it verified when the vanish was recorded: is the proof the
// statement and the roster link this server holds for that account? The
// statement was verified by account-vanish before it was stored, and the roster
// link under the published key by roster-publish; a proof equal to both is the
// proof every member accepts. Anything else — no vanish recorded, another
// statement, another roster — is refused, and with an honest server no admin
// can depose an owner who has not vanished.

// vanishedRosterLinkSQL is the roster link the vanish statement was signed over.
const vanishedRosterLinkSQL = `SELECT r.roster_version, r.roster_blob, r.account_sig, r.cosig
	   FROM device_rosters r
	   JOIN vanished_accounts v ON v.user_id = r.user_id AND r.roster_version = v.roster_version
	  WHERE r.user_id = ?`

// VanishedRosterLinkSQL is the read, for the vectors.
const VanishedRosterLinkSQL = vanishedRosterLinkSQL

// VanishRecord is what this server holds of one account's vanish: the
// statement (none: the account did not vanish) and the roster link it names.
type VanishRecord struct {
	Statements []vanishStatementRow
	Links      []RosterLinkRow
}

// VanishRecordReads is the record's one read batch.
func VanishRecordReads(userID string) []DBOp {
	return []DBOp{Query(vanishStatementSQL, userID), Query(vanishedRosterLinkSQL, userID)}
}

// ReadVanishRecord reads the vanish of `userID`. ok=false when it could not be read.
func ReadVanishRecord(userID string) (VanishRecord, bool) {
	var r VanishRecord
	if err := DBQueryBatchInto(VanishRecordReads(userID), []interface{}{&r.Statements, &r.Links}); err != nil {
		LogError("group-state guard: vanish record of " + userID + " unread: " + err.Error())
		return r, false
	}
	return r, true
}

type vanishProofWire struct {
	Statement *struct {
		UserID        string `json:"user_id"`
		DeviceID      string `json:"device_id"`
		RosterVersion int64  `json:"roster_version"`
		Nonce         string `json:"nonce"`
		Timestamp     string `json:"timestamp"`
		DeviceSig     string `json:"device_sig"`
		Credential    *struct {
			Suite            int64  `json:"suite"`
			Ed25519Pub       string `json:"ed25519_pub"`
			X25519Pub        string `json:"x25519_pub"`
			MlkemPub         string `json:"mlkem_pub"`
			AccountSig       string `json:"account_sig"`
			DeliveryKeysHash string `json:"delivery_keys_hash"`
			CreatedAt        string `json:"created_at"`
			ExpiresAt        string `json:"expires_at"`
		} `json:"credential"`
	} `json:"statement"`
	Links []struct {
		RosterBlob string `json:"roster_blob"`
		AccountSig string `json:"account_sig"`
		Cosig      string `json:"cosig"`
	} `json:"links"`
}

// Holds reports whether `proof` (vanishProofBytes: `{statement, links}` as
// JSON) is this record's vanish of `userID`: the statement field for field,
// and among the links the stored roster link at the statement's version.
func (r VanishRecord) Holds(proof []byte, userID string) bool {
	if len(r.Statements) != 1 || len(r.Links) != 1 || r.Links[0].Cosig == nil {
		return false
	}
	var p vanishProofWire
	if json.Unmarshal(proof, &p) != nil || p.Statement == nil || p.Statement.Credential == nil {
		return false
	}
	st, c, held := p.Statement, p.Statement.Credential, r.Statements[0]
	// MUTATION: the user id not compared — another vanished account's proof crowns the admin.
	if st.UserID != userID || st.DeviceID != held.DeviceID || st.RosterVersion != held.RosterVersion ||
		st.Nonce != held.Nonce || st.Timestamp != held.SignedAt || st.DeviceSig != held.DeviceSig {
		return false
	}
	if c.Suite != held.CredSuite || c.Ed25519Pub != held.CredEd25519Pub || c.X25519Pub != held.CredX25519Pub ||
		c.MlkemPub != held.CredMlkemPub || c.AccountSig != held.CredAccountSig ||
		c.DeliveryKeysHash != held.CredDeliveryKeysHash || c.CreatedAt != held.CredCreatedAt ||
		c.ExpiresAt != held.CredExpiresAt {
		return false
	}
	link := r.Links[0]
	for _, l := range p.Links {
		if l.RosterBlob == link.RosterBlob && l.AccountSig == link.AccountSig && l.Cosig == *link.Cosig {
			return true
		}
	}
	return false
}
