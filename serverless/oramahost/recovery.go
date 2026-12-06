package oramahost

// The recovery vault and the pending recovery (migration 0074), as the recovery functions read them.

import (
	"bytes"
	"encoding/json"
)

// RecoveryDelayMs — a recovery waits 24 hours of SERVER time, always: the server cannot tell a device that is offline from one that is
// lost, and a lost phone is exactly the case where waiting costs nothing.
const RecoveryDelayMs = 24 * 60 * 60 * 1000

// RecoveryVault is one `recovery_vaults` row. Binary fields are base64;
// `KdfParams` is the JSON the client sent, stored as text.
type RecoveryVault struct {
	RecoveryPub  string  `json:"recovery_pub"`
	Vault        string  `json:"vault"`
	Nonce        string  `json:"nonce"`
	KdfParams    string  `json:"kdf_params"`
	VerifierHash string  `json:"verifier_hash"`
	CreatedAt    string  `json:"created_at"`
	ConfirmedAt  *string `json:"confirmed_at"`
}

// RecoveryVaultQuery — the read of an account's vault, for a caller batching
// its reads.
func RecoveryVaultQuery(userID string) DBOp {
	return Query(
		`SELECT recovery_pub, vault, nonce, kdf_params, verifier_hash, created_at, confirmed_at
		   FROM recovery_vaults WHERE user_id = ?`,
		userID,
	)
}

// KdfParamsJSON — the stored parameters as JSON, to serve back exactly as the
// client sent them: unlock runs on another device, which must derive with
// the same ones.
func (v *RecoveryVault) KdfParamsJSON() json.RawMessage { return json.RawMessage(v.KdfParams) }

// CompactJSON is the canonical text of a JSON value for comparison — the same
// parameters re-sent with different whitespace are the same parameters.
// ok is false when the text is not JSON.
func CompactJSON(raw []byte) (string, bool) {
	var out bytes.Buffer
	if err := json.Compact(&out, raw); err != nil {
		return "", false
	}
	return out.String(), true
}

// PendingRecovery is one `pending_recoveries` row.
type PendingRecovery struct {
	RosterVersion  int64   `json:"roster_version"`
	RosterBlob     string  `json:"roster_blob"`
	AccountSig     string  `json:"account_sig"`
	Cosig          string  `json:"cosig"`
	Credential     string  `json:"credential"`
	DeviceID       string  `json:"device_id"`
	PendingHash    string  `json:"pending_hash"`
	RequestedAtMs  int64   `json:"requested_at_ms"`
	ExecuteAfterMs int64   `json:"execute_after_ms"`
	CancelledAtMs  *int64  `json:"cancelled_at_ms"`
	CancelledBy    *string `json:"cancelled_by"`
	CompletedAtMs  *int64  `json:"completed_at_ms"`
	// The gateway session the recovery was started through, as the gateway
	// proved it then (migration 0155): the session its completion admits at
	// the gateway.
	SessionSubject       string `json:"session_subject"`
	SessionDeviceID      string `json:"session_device_id"`
	SessionDevicePending int64  `json:"session_device_pending"`
	// The binding of that session to the recovering device, proved by both
	// keys at the start (migration 0163): written by the completion's commit.
	BindingSig    string `json:"binding_sig"`
	SessionKeySig string `json:"session_key_sig"`
	SessionKeyJwk string `json:"session_key_jwk"`
	// The delivery keys the recovering device's credential commits to
	// (migration 0204), held until the completion writes them onto the
	// credential row (HeldDeliveryKeys); "" once the recovery is closed.
	DeliveryX25519Pub string `json:"delivery_x25519_pub"`
	DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
}

// HeldDeliveryKeys — the delivery keys the recovery holds, judged against the
// credential the completion registers (ReadDeliveryKeys, as a genesis): the
// reason is "" when they are the keys it commits to.
func (p *PendingRecovery) HeldDeliveryKeys(c DeviceCredential) (DeliveryKeys, string) {
	return ReadDeliveryKeys(p.DeliveryX25519Pub, p.DeliveryMlkemPub, c)
}

// BindingProof is the proof the recovery carried that its session is its device's.
func (p *PendingRecovery) BindingProof() SessionBindingProof {
	return SessionBindingProof{BindingSig: p.BindingSig, SessionKeySig: p.SessionKeySig, SessionKeyJwk: p.SessionKeyJwk}
}

// GatewaySession is the session the recovery was started through.
func (p *PendingRecovery) GatewaySession() GatewaySession {
	return RecordedGatewaySession(p.SessionSubject, p.SessionDeviceID, p.SessionDevicePending)
}

// Open reports whether the recovery is neither cancelled nor completed.
func (p *PendingRecovery) Open() bool { return p.CancelledAtMs == nil && p.CompletedAtMs == nil }

// RecoveryClosedStale — the `cancelled_by` of a recovery recovery.complete
// closed because its roster no longer extends the chain. Not a device
// id: no device cancelled it. It is closed like a
// cancel, so recovery.start may replace it.
const RecoveryClosedStale = "stale"

// Stale reports whether the recovery was closed as stale.
func (p *PendingRecovery) Stale() bool {
	return p.CancelledAtMs != nil && p.CancelledBy != nil && *p.CancelledBy == RecoveryClosedStale
}

// LoadPendingRecovery reads the account's recovery row; nil when there is
// none. A leader read: every caller goes on to judge or change it.
func LoadPendingRecovery(userID string) (*PendingRecovery, error) {
	var rows []PendingRecovery
	if err := DBQueryBatchInto([]DBOp{Query(
		`SELECT roster_version, roster_blob, account_sig, cosig, credential, device_id, pending_hash,
		        requested_at_ms, execute_after_ms, cancelled_at_ms, cancelled_by, completed_at_ms,
		        session_subject, session_device_id, session_device_pending,
		        binding_sig, session_key_sig, session_key_jwk,
		        delivery_x25519_pub, delivery_mlkem_pub
		   FROM pending_recoveries WHERE user_id = ?`,
		userID,
	)}, []interface{}{&rows}); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

// Link parses the held roster.
func (p *PendingRecovery) Link() (RosterLink, error) {
	link, err := ParseRosterBlob(p.RosterBlob, p.AccountSig, p.Cosig)
	if err != nil {
		return link, &CorruptChainError{Msg: "pending recovery roster: " + err.Error()}
	}
	return link, nil
}

// RecoveryOpen — the SQL condition "this account's recovery with this hash is
// neither cancelled nor completed", for writes that must not land after a
// cancel.
const RecoveryOpen = `EXISTS (SELECT 1 FROM pending_recoveries
                  WHERE user_id = ? AND pending_hash = ?
                    AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL)`
