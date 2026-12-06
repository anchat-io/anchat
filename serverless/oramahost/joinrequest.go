package oramahost

// A device's request to join its account (migration
// 0073), as the join functions read it. One shape, one read, one answer to
// "is this request still open?" — the six functions that touch a request ask
// it the same way.

// JoinRequestTTLMs — a request is open for ten minutes of SERVER time.
const JoinRequestTTLMs = 10 * 60 * 1000

// JoinRequest is one `device_join_requests` row.
type JoinRequest struct {
	DeviceID    string  `json:"device_id"`
	Credential  string  `json:"credential"`
	RequestSig  string  `json:"request_sig"`
	Platform    string  `json:"platform"`
	DisplayName string  `json:"display_name"`
	Commit      string  `json:"commit_value"`
	NonceA      *string `json:"nonce_a"`
	NonceD      *string `json:"nonce_d"`
	Status      string  `json:"status"`
	CreatedAt   string  `json:"created_at"`
	ExpiresAtMs int64   `json:"expires_at_ms"`
	AnsweredAt  *string `json:"answered_at"`
	// The gateway session the request was made through, as the gateway proved
	// it then (migration 0155): the session the approval admits at the gateway.
	SessionSubject       string `json:"session_subject"`
	SessionDeviceID      string `json:"session_device_id"`
	SessionDevicePending int64  `json:"session_device_pending"`
	// The binding of that session to the requesting device, proved by both
	// keys when the request was made (migration 0163): written by the commit
	// that approves the device, so no admitted device is without one.
	BindingSig    string `json:"binding_sig"`
	SessionKeySig string `json:"session_key_sig"`
	SessionKeyJwk string `json:"session_key_jwk"`
	// The delivery keys the request's credential commits to (migration
	// 0204), held here until the approval writes them onto the credential row
	// (HeldDeliveryKeys); "" once the request is closed.
	DeliveryX25519Pub string `json:"delivery_x25519_pub"`
	DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
}

const joinRequestColumns = `device_id, credential, request_sig, platform, display_name, commit_value,
	nonce_a, nonce_d, status, created_at, expires_at_ms, answered_at,
	session_subject, session_device_id, session_device_pending,
	binding_sig, session_key_sig, session_key_jwk,
	delivery_x25519_pub, delivery_mlkem_pub`

// HeldDeliveryKeys — the delivery keys the request holds, judged against the
// credential the approval registers, exactly as a genesis judges the keys its
// request carries (ReadDeliveryKeys): the reason is "" when they are the keys
// it commits to. The row was checked when it was stored; it is checked again
// because a credential row is about to be written with them, and a row is not
// a promise.
func (r *JoinRequest) HeldDeliveryKeys(c DeviceCredential) (DeliveryKeys, string) {
	return ReadDeliveryKeys(r.DeliveryX25519Pub, r.DeliveryMlkemPub, c)
}

// ClearHeldDeliveryKeys — the SET fragment that empties a request row's held
// delivery keys, written with every status that closes the row (an approval,
// a completion, a denial, an expiry, a withdrawal, a cancel): a request row
// holds keys only while it may still admit its device.
const ClearHeldDeliveryKeys = `delivery_x25519_pub = '', delivery_mlkem_pub = ''` // gitleaks:allow

// GatewaySession is the session the request was made through.
func (r *JoinRequest) GatewaySession() GatewaySession {
	return RecordedGatewaySession(r.SessionSubject, r.SessionDeviceID, r.SessionDevicePending)
}

// BindingProof is the proof the request carried that its session is its device's.
func (r *JoinRequest) BindingProof() SessionBindingProof {
	return SessionBindingProof{BindingSig: r.BindingSig, SessionKeySig: r.SessionKeySig, SessionKeyJwk: r.SessionKeyJwk}
}

// JoinRequestQuery — the read of one device's request, for a caller batching
// its reads.
func JoinRequestQuery(userID, deviceID string) DBOp {
	return Query(
		`SELECT `+joinRequestColumns+` FROM device_join_requests WHERE user_id = ? AND device_id = ? LIMIT 1`,
		userID, deviceID,
	)
}

// LoadJoinRequest reads one device's request; nil when there is none. A
// leader read: every caller goes on to change the row, and must judge the
// state it is changing.
func LoadJoinRequest(userID, deviceID string) (*JoinRequest, error) {
	var rows []JoinRequest
	if err := DBQueryBatchInto([]DBOp{JoinRequestQuery(userID, deviceID)}, []interface{}{&rows}); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

// Open reports whether the request is pending and not yet expired.
func (r *JoinRequest) Open(nowMs int64) bool {
	return r.Status == "pending" && r.ExpiresAtMs > nowMs
}

// ReportedStatus — the status a reader is told. A pending request past its
// window is reported "expired": "still waiting" and "must ask again" are two
// facts, and the new device polling its request acts differently on each.
func (r *JoinRequest) ReportedStatus(nowMs int64) string {
	if r.Status == "pending" && r.ExpiresAtMs <= nowMs {
		return "expired"
	}
	return r.Status
}

// AckUnlessOpen answers a request that cannot be acted on — missing, answered,
// or past its window — and reports whether the caller may go on.
func AckUnlessOpen(r *JoinRequest, nowMs int64) bool {
	switch {
	case r == nil:
		AckReason("NOT_FOUND", "no_join_request", false, nil)
	case r.ReportedStatus(nowMs) == "expired":
		AckReason("CONFLICT", "join_expired", false, nil)
	case r.Status != "pending":
		AckReason("CONFLICT", "join_not_pending", false, map[string]interface{}{"status": r.Status})
	default:
		return true
	}
	return false
}

// DecodedCredential — the request's credential, parsed. It was checked when
// the request was stored; it is parsed again here because it is about to be
// hashed, compared or registered, and a row is not a promise.
func (r *JoinRequest) DecodedCredential() (SignedDeviceCredential, error) {
	b, ok := DecodeB64(r.Credential, -1)
	if !ok {
		return SignedDeviceCredential{}, &CorruptChainError{Msg: "stored join credential is not base64"}
	}
	c, err := DecodeCredential(b)
	if err != nil {
		return SignedDeviceCredential{}, &CorruptChainError{Msg: "stored join credential: " + err.Error()}
	}
	return c, nil
}

// JoinCommit — SHA-256(canonicalBytes(["anchat-join-commit-v3", user_id,
// credHash, nonce_d])): what a request commits to before the approver's nonce
// exists.
func JoinCommit(userID string, credHash, nonceD []byte) []byte {
	return sha256Sum(CanonicalBytes(LabelJoinCommit, userID, credHash, nonceD))
}
