// device-join-request — handler for `device.join-request`.
//
// A device that holds the seed asks to become a device of the account. The
// seed alone no longer makes one: `I_acct` comes from the seed, and the seed is
// exactly what a phisher has. So the new device publishes its credential and a
// commitment, signed by its own `I_dev`, and waits for a device the account
// already has to approve it (device-approve) — or to deny it.
//
// NOTHING IS REGISTERED HERE. No credential is written and no roster: the
// request is a row, `DeviceStanding` reads it as "pending", and the router
// refuses the device everything but its own request, the roster chain, and the
// recovery path (oh.OpOpenToPendingDevice).
//
// THE CHECKS ARE THE APPROVER'S TOO. The approving device verifies the
// credential under `I_acct` and the request signature itself before it shows
// anything; the server checks them so it never alerts an owner
// about a request that could not be approved.
//
// TWO QUOTAS:
//   - one open request per account — a request cannot be substituted or raced
//     while the owner is looking at it;
//   - at most 3 requests per account per 24 hours — every request raises an
//     alert, and this bounds how often the owner can be alerted.
//
// Both are exhaustible by a seed holder: the owner's new phone then waits
// until an approved device denies the pending request.
//
// NO DEVICE, NO REQUEST. When the head lists no device at all —
// every one revoked, the only one Forgotten — nobody can approve: the answer
// is NOT_FOUND `no_approver`, and nothing is stored, spent or announced. The
// phone says so and offers the recovery instead of a wait.
//
// THE REQUEST NAMES ITS GATEWAY SESSION. Under the namespace's
// device policy `function` this device is in a restricted session at the
// gateway, and an approval is two admissions: the roster that lists it
// (device-approve) and the gateway's (`approve_device`), made later by a
// different session. The session to admit is recorded here from the gateway's
// own word — its `did`, its subject and whether it is held pending — which the
// client cannot state, and the approval admits exactly that one
// (oramahost/gatewaysession.go).
//
// AND IT PROVES THAT SESSION IS THIS DEVICE'S (migration 0163). The request's
// own signature does not cover the session, so a
// holder of the request's bytes could re-send them from a session of its own
// once the original ran out, and the approval would admit THAT session at the
// gateway — an active device of the account, holding none of the device's
// keys. The request carries the binding proof both keys make over
// (user, device, did): the device's I_dev and the session's own hardware key
// (oramahost/sessionbinding.go). Only the install holding the `did` can make
// it, so re-sent bytes from any other session are refused; and the approval
// writes it as the device's binding in its own commit (device-approve), so a
// device approved and then removed before its first bind still has its
// session on file, proved, for the account to end.
//
// BOTH QUOTAS ARE HELD BY THE WRITE ITSELF. The
// reads below decide the answer a caller gets; the INSERT decides what is
// stored, conditional in SQL on "no other open request" and "fewer than 3 in
// 24 hours" as the database holds them at the moment of the write. Commits
// are applied one at a time, so requests racing each other cannot all pass:
// the second finds the first. The log row that spends a quota slot and the
// event that alerts the owner are conditional on THIS request being the one
// stored, so a request refused by the write spends nothing and alerts no one.
//
// ONE PHONE, ONE WAY IN. While the account holds an open recovery
// for THIS device id (not cancelled, not completed) the request is refused,
// not retryable: `CONFLICT recovery_pending`. recovery.start withdraws the
// phone's request; a request asked again meanwhile would reopen the second way
// in the recovery closed, and the owner who cancels the recovery would be asked
// to review the same phone at once. It comes after the final answers (a removed
// device, a denied one) and before no_approver, the quotas and the pending ones,
// none of which would send the phone anywhere useful.
//
// THE REQUEST CARRIES ITS DELIVERY KEYS. The credential
// commits to the device's delivery key by hash; the keys travel beside it, and
// are held to that hash here, before anything is stored (refused
// `delivery_keys_missing` / `delivery_keys_mismatch`, as a genesis is). They
// wait in the request row until device-approve writes them onto the credential
// row in the commit that registers it: without them the approved device would
// be served with no delivery key, every bundle of it refused, and no session to
// it could be made. A retry carries the same keys, since the same credential
// commits to them.
//
// Our own retry of a request still open — the same credential and commit —
// is answered from the read and writes nothing: no second slot, no second
// alert.
package main

import (
	"unicode"
	"unicode/utf8"

	oh "anchat/serverless/oramahost"
)

// maxDisplayNameRunes — a device name is a label on the owner's device list
// and in the approval screen, never an essay.
const maxDisplayNameRunes = 64

// platforms — the only platforms a request may name.
var platforms = map[string]bool{"ios": true, "android": true, "web": true}

// displayNameProblem says what is wrong with a display name, or "" when
// nothing is. The name is shown on the approving device beside the code the
// owner compares: a line break could push the real text off the screen, and
// a bidi override could make "iPhone" read as something else entirely.
func displayNameProblem(name string) string {
	if !utf8.ValidString(name) {
		return "display_name must be valid UTF-8"
	}
	if utf8.RuneCountInString(name) > maxDisplayNameRunes {
		return "display_name must be at most 64 characters"
	}
	for _, r := range name {
		switch {
		case unicode.IsControl(r), // C0, DEL, C1: includes \n, \r, \t, NEL
			r == '\u2028', r == '\u2029', // line and paragraph separators
			r >= '\u202A' && r <= '\u202E',              // bidi embeddings and overrides
			r >= '\u2066' && r <= '\u2069',              // bidi isolates
			r == '\u200E', r == '\u200F', r == '\u061C': // directional marks
			return "display_name must not contain control, line-break or bidi characters"
		}
	}
	return ""
}

// maxRequestsPerDay — the owner's alert bound.
const maxRequestsPerDay = 3

const dayMs = 24 * 60 * 60 * 1000

type request struct {
	DeviceID string `json:"device_id"`
	// base64 encodeCredential wire bytes, with I_acct's signature.
	Credential  string `json:"credential"`
	Platform    string `json:"platform"`
	DisplayName string `json:"display_name"`
	// base64 SHA-256(canonicalBytes(["anchat-join-commit-v3", user_id,
	// credHash, nonce_d])).
	Commit    string `json:"commit"`
	CreatedAt string `json:"created_at"`
	// I_dev over canonicalBytes(["anchat-join-request-v3", user_id, device_id,
	// credential_bytes, commit, created_at]).
	RequestSig string `json:"request_sig"`
	// The binding of the session this request is made through to this device
	// (oh.VerifySessionBindingProof): I_dev's and the session key's.
	BindingSig    string `json:"binding_sig"`
	SessionKeySig string `json:"session_key_sig"`
	SessionKeyJwk string `json:"session_key_jwk"`
	// The delivery key the credential commits to, standard base64.
	DeliveryX25519Pub string `json:"delivery_x25519_pub"`
	DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || req.Platform == "" || req.DisplayName == "" || req.CreatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "device_id, platform, display_name and created_at are required", false)
		return
	}
	// The alphabet every roster parser holds: an id no link could
	// ever name must not enter the request table or the account's alert.
	if !oh.IsDeviceID(req.DeviceID) {
		oh.AckError("VALIDATION_FAILED", "device_id is not a device id", false)
		return
	}
	if !platforms[req.Platform] {
		oh.AckError("VALIDATION_FAILED", "platform must be ios, android or web", false)
		return
	}
	if problem := displayNameProblem(req.DisplayName); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	credBytes, ok := oh.DecodeB64(req.Credential, -1)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "credential must be base64", false)
		return
	}
	commit, ok := oh.DecodeB64(req.Commit, 32)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "commit must be 32 bytes, base64", false)
		return
	}
	sig, ok := oh.DecodeB64(req.RequestSig, 64)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "request_sig must be 64 bytes, base64", false)
		return
	}
	cred, err := oh.DecodeCredential(credBytes)
	if err != nil {
		oh.AckUnreadable(err)
		return
	}
	if cred.DeviceID != req.DeviceID {
		oh.AckError("VALIDATION_FAILED", "the credential is not this device's", false)
		return
	}
	// The delivery key the credential commits to, held with the request until
	// the approval registers both (see the top of this file).
	deliveryKeys, reason := oh.ReadDeliveryKeys(req.DeliveryX25519Pub, req.DeliveryMlkemPub, cred.DeviceCredential)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if cred.UserID != caller {
		oh.AckError("AUTH_FORBIDDEN", "the credential is not the caller's account", false)
		return
	}
	// The session this request is made through, from the gateway. Taken before
	// anything is written: a request is a device's, and a session bound to no
	// device is no device's.
	session, ok := oh.CallerGatewaySession()
	if !ok {
		return
	}
	signed := oh.CanonicalBytes(oh.LabelJoinRequest, caller, req.DeviceID, credBytes, commit, req.CreatedAt)
	if !oh.VerifyEd25519Strict(sig, signed, cred.Ed25519Pub) {
		oh.AckReason("AUTH_FORBIDDEN", "request_signature_invalid", false, nil)
		return
	}
	// The session is this device's, by both keys: bytes re-sent from another
	// session are refused here, whoever holds them.
	proof, reason := oh.VerifySessionBindingProof(caller, req.DeviceID, session.DeviceID, cred.Ed25519Pub,
		req.BindingSig, req.SessionKeySig, req.SessionKeyJwk)
	if reason != "" {
		oh.AckReason("AUTH_FORBIDDEN", reason, false, nil)
		return
	}
	if oh.AckIfDeviceIDHeldElsewhere("device.join-request", caller, req.DeviceID) {
		return
	}

	// Stored and compared as the canonical encoding of the bytes, so a retry
	// that re-encodes them is still recognised as the same request.
	credential, commitB64, sigB64 := oh.B64Encode(credBytes), oh.B64Encode(commit), oh.B64Encode(sig)

	now := oh.NowMillis()
	st, err := readState(caller, req.DeviceID, now)
	if err != nil {
		oh.AckDBError("device.join-request: lookup failed", err)
		return
	}

	// No roster: there is no device to ask. The first device of an account is
	// approved by its own genesis (roster-publish).
	if st.headVersion == 0 {
		oh.AckReason("NOT_FOUND", "no_roster", false, nil)
		return
	}
	if st.accountKey == "" {
		oh.AckChainLoadError("device.join-request", &oh.CorruptChainError{Msg: "a roster is stored with no pinned account key"})
		return
	}
	accountKey, ok := oh.DecodeB64(st.accountKey, 32)
	if !ok {
		oh.AckChainLoadError("device.join-request", &oh.CorruptChainError{Msg: "pinned account key is not a 32-byte key"})
		return
	}
	if !oh.VerifyCredentialSignature(cred, accountKey) {
		oh.AckReason("AUTH_FORBIDDEN", "credential_signature_invalid", false, nil)
		return
	}
	// Who could approve it: the devices the head lists. Read once,
	// and judged with the rest of the state below.
	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("device.join-request: chain lookup failed", err)
		return
	}
	if chain.Head == nil {
		// The roster went between the two reads (a vanish): no device to ask.
		oh.AckReason("NOT_FOUND", "no_roster", false, nil)
		return
	}
	approvers := len(chain.Head.Roster.Devices)
	if !answerFromState(st, req.DeviceID, credential, commitB64, session, approvers, now) {
		return
	}
	// A FULL ACCOUNT IS TOLD BEFORE THE PHONE WAITS. The head lists as many
	// active devices as an account may hold (wireSizes.json): no approval could
	// add this one, and a request left open would sit until it expired. The same
	// answer device.approve gives if the roster fills while it waits. After the
	// answers above, so a device the head lists (already_registered) or a retry
	// of its own open request is answered as ever; a revoked device is not in
	// `devices`, so it freed its slot.
	if approvers >= oh.WireMaxDevicesPerAccount {
		oh.AckDeviceLimit(0)
		return
	}

	expiresAt := now + oh.JoinRequestTTLMs
	// THIS request, as the write below leaves it: the condition the quota
	// slot and the event are written under.
	ours := `EXISTS (SELECT 1 FROM device_join_requests
	                  WHERE user_id = ? AND device_id = ? AND status = 'pending'
	                    AND request_sig = ? AND expires_at_ms = ?)`
	oursArgs := []interface{}{caller, req.DeviceID, sigB64, expiresAt}
	ops := []oh.DBOp{
		// Stored only if, at the moment of the write, no OTHER device's
		// request is open and fewer than 3 were made in 24 hours; and it
		// replaces only a row of this device's that is itself past its
		// window — or that its device withdrew by starting a recovery, which is as closed as an expired one — a request
		// answered between the read and this write keeps its answer. A
		// re-ask starts clean: no nonce_a, no nonce_d.
		oh.Exec(
			`INSERT INTO device_join_requests
			   (user_id, device_id, credential, request_sig, platform, display_name, commit_value,
			    nonce_a, nonce_d, status, created_at, expires_at_ms, answered_at,
			    session_subject, session_device_id, session_device_pending,
			    binding_sig, session_key_sig, session_key_jwk,
			    delivery_x25519_pub, delivery_mlkem_pub)
			 SELECT ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?
			  WHERE NOT EXISTS (SELECT 1 FROM device_join_requests
			                     WHERE user_id = ? AND device_id != ? AND status = 'pending' AND expires_at_ms > ?)
			    AND (SELECT COUNT(*) FROM device_join_request_log
			          WHERE user_id = ? AND requested_at_ms > ?) < ?
			    AND NOT EXISTS (SELECT 1 FROM pending_recoveries
			                     WHERE user_id = ? AND device_id = ?
			                       AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL)
			 ON CONFLICT(user_id, device_id) DO UPDATE SET
			   credential = excluded.credential, request_sig = excluded.request_sig,
			   platform = excluded.platform, display_name = excluded.display_name,
			   commit_value = excluded.commit_value, nonce_a = NULL, nonce_d = NULL,
			   status = 'pending', created_at = excluded.created_at,
			   expires_at_ms = excluded.expires_at_ms, answered_at = NULL,
			   session_subject = excluded.session_subject, session_device_id = excluded.session_device_id,
			   session_device_pending = excluded.session_device_pending,
			   binding_sig = excluded.binding_sig, session_key_sig = excluded.session_key_sig,
			   session_key_jwk = excluded.session_key_jwk,
			   delivery_x25519_pub = excluded.delivery_x25519_pub,
			   delivery_mlkem_pub = excluded.delivery_mlkem_pub
			 WHERE device_join_requests.status IN ('expired', 'withdrawn')
			    OR (device_join_requests.status = 'pending' AND device_join_requests.expires_at_ms <= ?)`,
			caller, req.DeviceID, credential, sigB64, req.Platform, req.DisplayName, commitB64,
			req.CreatedAt, expiresAt, session.Subject, session.DeviceID, session.PendingColumn(),
			proof.BindingSig, proof.SessionKeySig, proof.SessionKeyJwk,
			oh.B64Encode(deliveryKeys.X25519Pub), oh.B64Encode(deliveryKeys.MlkemPub),
			caller, req.DeviceID, now,
			caller, now-dayMs, maxRequestsPerDay,
			caller, req.DeviceID,
			now,
		),
		// The quota slot: spent only by the request that was stored.
		oh.Exec(
			`INSERT OR IGNORE INTO device_join_request_log (user_id, device_id, requested_at_ms)
			 SELECT ?, ?, ? WHERE `+ours,
			append([]interface{}{caller, req.DeviceID, now}, oursArgs...)...,
		),
		// Another device's request that ran out of time is closed for what it
		// is, so "pending" in the table means waiting and nothing else — and
		// lets go of the delivery keys it held for an approval that cannot come.
		oh.Exec(
			`UPDATE device_join_requests SET status = 'expired', `+oh.ClearHeldDeliveryKeys+`
			  WHERE user_id = ? AND device_id != ? AND status = 'pending' AND expires_at_ms <= ?`,
			caller, req.DeviceID, now,
		),
	}
	// `created_at` and `commit` identify THIS instance of the request: a
	// device re-asking under the same id after expiry is a new request, and
	// the approver keys its local row on them.
	events := []oh.AccountEvent{{
		Type: "device.join_requested",
		Data: map[string]interface{}{
			"device_id":     req.DeviceID,
			"display_name":  req.DisplayName,
			"platform":      req.Platform,
			"expires_at_ms": expiresAt,
			"created_at":    req.CreatedAt,
			"commit":        commitB64,
		},
		IDs: map[string]string{"device_id": req.DeviceID},
	}}
	ops = append(ops, oh.AccountEventsOps(caller, events, ours, oursArgs...)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("device.join-request: write failed", err)
		return
	}
	if result.At(0).RowsAffected == 0 {
		// The write refused what the read allowed: the state moved in
		// between. Read it again and answer with what moved.
		after, err := readState(caller, req.DeviceID, oh.NowMillis())
		if err != nil {
			oh.AckDBError("device.join-request: re-read failed", err)
			return
		}
		// The head as read above: what moved is the request table, and a link
		// that dropped the last device meanwhile is answered on the next ask.
		if answerFromState(after, req.DeviceID, credential, commitB64, session, approvers, now) {
			// Nothing a read can see explains the refusal any more.
			oh.AckReason("CONFLICT", "join_state_moved", true, nil)
		}
		return
	}

	// After the commit: every device of the account learns, and the owner is
	// alerted — on every request.
	oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
	oh.PushSecurityAlert(caller, req.DeviceID)

	oh.AckOk(map[string]interface{}{
		"device_id":     req.DeviceID,
		"status":        "pending",
		"expires_at_ms": expiresAt,
	})
}

// state — what the request is judged against.
type state struct {
	accountKey  string
	headVersion int64
	revoked     bool
	registered  bool
	own         *oh.JoinRequest
	// An open recovery (not cancelled, not completed) for this device id.
	recovering bool
	othersOpen bool
	recent     int64
}

func readState(caller, deviceID string, now int64) (state, error) {
	var st state
	var anchor []struct {
		AccountPublicKey string `json:"account_public_key"`
	}
	var head []struct {
		V int64 `json:"v"`
	}
	var revoked, registered, others, recovering []struct {
		DeviceID string `json:"device_id"`
	}
	var own []oh.JoinRequest
	var recent []struct {
		N int64 `json:"n"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(`SELECT account_public_key FROM account_identities WHERE user_id = ?`, caller),
		oh.Query(`SELECT COALESCE(MAX(roster_version), 0) AS v FROM device_rosters WHERE user_id = ?`, caller),
		oh.Query(`SELECT device_id FROM revoked_devices WHERE user_id = ? AND device_id = ? LIMIT 1`, caller, deviceID),
		oh.Query(`SELECT device_id FROM device_credentials WHERE user_id = ? AND device_id = ? LIMIT 1`, caller, deviceID),
		oh.JoinRequestQuery(caller, deviceID),
		oh.Query(
			`SELECT device_id FROM pending_recoveries
			  WHERE user_id = ? AND device_id = ? AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL`,
			caller, deviceID,
		),
		oh.Query(
			`SELECT device_id FROM device_join_requests
			  WHERE user_id = ? AND device_id != ? AND status = 'pending' AND expires_at_ms > ?`,
			caller, deviceID, now,
		),
		oh.Query(
			`SELECT COUNT(*) AS n FROM device_join_request_log WHERE user_id = ? AND requested_at_ms > ?`,
			caller, now-dayMs,
		),
	}, []interface{}{&anchor, &head, &revoked, &registered, &own, &recovering, &others, &recent}); err != nil {
		return st, err
	}
	if len(anchor) > 0 {
		st.accountKey = anchor[0].AccountPublicKey
	}
	if len(head) > 0 {
		st.headVersion = head[0].V
	}
	st.revoked = len(revoked) > 0
	st.registered = len(registered) > 0
	if len(own) > 0 {
		st.own = &own[0]
	}
	st.recovering = len(recovering) > 0
	st.othersOpen = len(others) > 0
	if len(recent) == 0 {
		return st, &oh.DBError{Op: "db_query_batch_into", Code: oh.DBCodeMalformedEnvelope,
			Message: "request count lookup returned no row"}
	}
	st.recent = recent[0].N
	return st, nil
}

// answerFromState answers a request the state refuses — or recognises as our
// own retry — and reports whether a new request may be stored. `approvers` is
// how many devices the stored head lists.
func answerFromState(st state, deviceID, credential, commit string, session oh.GatewaySession, approvers int, now int64) bool {
	if st.revoked {
		// A removed id never comes back; a new install is a new id.
		oh.AckError("DEVICE_REVOKED", "this device was removed from your account", false)
		return false
	}
	if st.registered {
		oh.AckReason("CONFLICT", "already_registered", false, nil)
		return false
	}
	if prior := st.own; prior != nil {
		switch {
		case prior.Status == "denied":
			// Final for this id: the denied screen's only action is "Sign out".
			oh.AckError("DEVICE_DENIED", "this device's request to join your account was denied", false)
			return false
		case prior.Status == "approved":
			// Approved yet unregistered cannot exist — the approval registers
			// the credential in the same commit.
			oh.AckChainLoadError("device.join-request", &oh.CorruptChainError{Msg: "an approved request with no credential"})
			return false
		}
	}
	if st.recovering {
		// ONE PHONE, ONE WAY IN: this device's recovery is open, and
		// its request was withdrawn by it. Not retryable: the answer holds
		// until the recovery is cancelled or completed.
		oh.AckReason("CONFLICT", "recovery_pending", false, nil)
		return false
	}
	if approvers == 0 {
		// NO DEVICE CAN APPROVE IT. The head lists no device: every
		// one was revoked — the account's only device Forgotten, the
		// last one removed. A request would wait for an approval nobody can
		// give, spend one of the day's three slots and alert no one who could
		// act, while the phone told its owner to approve it "on one of your
		// other devices". So nothing is stored, logged or announced, and the
		// answer names the fact: the way in is a recovery. A device
		// the head still LISTS counts, lapsed or not: it may renew and
		// approve. After the final answers above — a removed id and a denied
		// one stay what they are — and before every quota and pending answer,
		// which would send the phone to wait for nothing.
		oh.AckReason("NOT_FOUND", "no_approver", false, nil)
		return false
	}
	if prior := st.own; prior != nil {
		switch {
		case prior.Open(now):
			// OUR OWN RETRY of the request still open — the same credential
			// and the same commitment, from the session it was made through:
			// the same answer, no second quota slot and no second alert. A
			// different request under the same id while one is open is
			// refused like any other second request — and so is the same one
			// from ANOTHER session: the approval admits the session on record, and the request's signature does not cover it, so
			// whoever else held the bytes could not move the admission to
			// themselves.
			if prior.Credential == credential && prior.Commit == commit &&
				prior.SessionDeviceID == session.DeviceID && prior.SessionSubject == session.Subject {
				oh.AckOk(map[string]interface{}{
					"device_id": deviceID, "status": "pending", "expires_at_ms": prior.ExpiresAtMs, "deduped": true,
				})
				return false
			}
			oh.AckReason("CONFLICT", "join_pending", false, nil)
			return false
		}
		// Expired, or withdrawn by a recovery this device started:
		// asked again, under the same id, replacing the row.
	}
	if st.othersOpen {
		oh.AckReason("CONFLICT", "join_pending", false, nil)
		return false
	}
	if st.recent >= maxRequestsPerDay {
		// Not retryable: the window is a day, and an outbox retrying into it
		// would only spend attempts.
		oh.AckReason("RATE_LIMITED", "join_quota", false, nil)
		return false
	}
	return true
}
