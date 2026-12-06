//go:build !wasip1

package oramahost

// Signed group state links for function tests: the gateway
// writes only a link a member would accept, so a test of any function that
// writes one needs a link that verifies, and the guard's one read answered.

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
)

// TestGroupAccount is an account whose key signs test links. Role is the role
// a link lists it under; "" takes the role the link before records for it, a
// newcomer's MEMBER, and a genesis author's OWNER — what an honest client signs.
type TestGroupAccount struct {
	UserID  string
	Role    string
	private ed25519.PrivateKey
}

// As is the account listed under `role`.
func (a TestGroupAccount) As(role string) TestGroupAccount {
	a.Role = role
	return a
}

// NewTestGroupAccount derives a deterministic account key from one seed byte.
func NewTestGroupAccount(userID string, seed byte) TestGroupAccount {
	s := make([]byte, ed25519.SeedSize)
	for i := range s {
		s[i] = seed
	}
	return TestGroupAccount{UserID: userID, private: ed25519.NewKeyFromSeed(s)}
}

// PublicKey is the account's published key.
func (a TestGroupAccount) PublicKey() []byte {
	return a.private.Public().(ed25519.PublicKey)
}

// Member is the account as a link lists it, under its role (MEMBER when unset).
func (a TestGroupAccount) Member() GroupStateMember {
	role := a.Role
	if role == "" {
		role = RoleMember
	}
	return GroupStateMember{UserID: a.UserID, AccountPublicKey: a.PublicKey(), Role: role}
}

// roleIn is the role `a` takes in a link signed by `by` extending `prev`.
func (a TestGroupAccount) roleIn(prev *TestGroupLink, by TestGroupAccount) string {
	if a.Role != "" {
		return a.Role
	}
	if prev == nil {
		if a.UserID == by.UserID {
			return RoleOwner
		}
		return RoleMember
	}
	for _, m := range prev.Fields.Members {
		if m.UserID == a.UserID {
			return m.Role
		}
	}
	return RoleMember
}

// TestGroupLink is a signed link in the forms a test needs.
type TestGroupLink struct {
	Fields GroupStateFields
	Link   GroupStateLink
}

// JSON is the link as a request carries it (`group_state_link`).
func (l TestGroupLink) JSON() string {
	b, err := json.Marshal(map[string]interface{}{
		"seq": l.Link.Seq, "link_blob": l.Link.LinkBlob,
		"author_sig": l.Link.AuthorSig, "created_at": l.Link.CreatedAt,
	})
	if err != nil {
		panic(err)
	}
	return string(b)
}

// SignTestGroupLink signs a link as `by`, extending `prev` (nil: genesis), in
// the blob form the client writes (groupStateWire.ts). Each member's role is
// its own, or the one roleIn gives it.
func SignTestGroupLink(conversationID string, prev *TestGroupLink, by TestGroupAccount, createdAt string, members ...TestGroupAccount) TestGroupLink {
	return SignTestGroupLinkWithProof(conversationID, prev, by, createdAt, nil, members...)
}

// SignTestGroupLinkWithProof is SignTestGroupLink carrying a succession proof.
func SignTestGroupLinkWithProof(conversationID string, prev *TestGroupLink, by TestGroupAccount, createdAt string, proof []byte, members ...TestGroupAccount) TestGroupLink {
	f := GroupStateFields{
		Proof:          proof,
		Suite:          SuiteCurrent,
		ConversationID: conversationID,
		PrevStateHash:  make([]byte, groupStateHashBytes),
		AuthorUserID:   by.UserID,
		CreatedAt:      createdAt,
	}
	if prev != nil {
		f.Seq = prev.Fields.Seq + 1
		f.PrevStateHash = GroupStateHash(prev.Fields)
	}
	wireMembers := make([]map[string]string, 0, len(members))
	for _, m := range members {
		listed := m.As(m.roleIn(prev, by))
		f.Members = append(f.Members, listed.Member())
		wireMembers = append(wireMembers, map[string]string{
			"user_id":            m.UserID,
			"account_public_key": base64.StdEncoding.EncodeToString(m.PublicKey()),
			"role":               listed.Role,
		})
	}
	var wireProof interface{}
	if proof != nil {
		wireProof = base64.StdEncoding.EncodeToString(proof)
	}
	blob, err := json.Marshal(map[string]interface{}{
		"suite":           f.Suite,
		"conversation_id": f.ConversationID,
		"seq":             f.Seq,
		"prev_state_hash": base64.StdEncoding.EncodeToString(f.PrevStateHash),
		"members":         wireMembers,
		"proof":           wireProof,
		"author_user_id":  f.AuthorUserID,
		"created_at":      f.CreatedAt,
	})
	if err != nil {
		panic(err)
	}
	sig := ed25519.Sign(by.private, CanonicalGroupStateLink(f))
	return TestGroupLink{Fields: f, Link: GroupStateLink{
		Seq:       f.Seq,
		LinkBlob:  string(blob),
		AuthorSig: base64.StdEncoding.EncodeToString(sig),
		CreatedAt: createdAt,
	}}
}

// TestVanishRecord is a vanish of `userID` as the server holds it, the batch
// that answers VanishRecordReads with it, and the proof account.vanish-status
// would serve for it (statement and the one roster link it names).
func TestVanishRecord(userID string) (proof []byte, batch string) {
	statement := map[string]interface{}{
		"device_id": "ios-" + userID, "roster_version": 3, "nonce": "bm9uY2U=",
		"signed_at": "2026-10-04T08:00:00.000Z", "device_sig": "c2ln", "vanished_at": "2026-10-04T08:00:01.000Z",
		"cred_suite": SuiteCurrent, "cred_ed25519_pub": "ZWQ=", "cred_x25519_pub": "eDI1NQ==",
		"cred_mlkem_pub": "bWxrZW0=", "cred_account_sig": "YWNj", "cred_delivery_keys_hash": "aGFzaA==",
		"cred_created_at": "2026-10-01T00:00:00.000Z", "cred_expires_at": "2027-10-01T00:00:00.000Z",
	}
	link := map[string]interface{}{
		"roster_version": 3, "roster_blob": `{"user_id":"` + userID + `"}`, "account_sig": "YQ==", "cosig": "Yw==",
	}
	served := map[string]interface{}{
		"statement": map[string]interface{}{
			"user_id": userID, "device_id": statement["device_id"], "roster_version": 3,
			"nonce": statement["nonce"], "timestamp": statement["signed_at"], "device_sig": statement["device_sig"],
			"vanished_at": statement["vanished_at"],
			"credential": map[string]interface{}{
				"suite": SuiteCurrent, "ed25519_pub": "ZWQ=", "x25519_pub": "eDI1NQ==", "mlkem_pub": "bWxrZW0=",
				"account_sig": "YWNj", "delivery_keys_hash": "aGFzaA==",
				"created_at": "2026-10-01T00:00:00.000Z", "expires_at": "2027-10-01T00:00:00.000Z",
			},
		},
		"links": []interface{}{link},
	}
	raw, err := json.Marshal(served)
	if err != nil {
		panic(err)
	}
	return raw, BatchOf([]interface{}{statement}, []interface{}{link})
}

// GuardReads scripts the answer to the guard's one read batch: the link
// before (nil for genesis) and the published keys of `accounts`.
func GuardReads(prev *TestGroupLink, accounts ...TestGroupAccount) string {
	prevRows := []map[string]interface{}{}
	if prev != nil {
		prevRows = append(prevRows, map[string]interface{}{
			"seq": prev.Fields.Seq, "link_blob": prev.Link.LinkBlob,
		})
	}
	keyRows := make([]map[string]interface{}, 0, len(accounts))
	for _, a := range accounts {
		keyRows = append(keyRows, map[string]interface{}{
			"user_id":            a.UserID,
			"account_public_key": base64.StdEncoding.EncodeToString(a.PublicKey()),
		})
	}
	return BatchOf(prevRows, keyRows)
}
