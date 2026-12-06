// prekeys-publish — handler for `prekeys.publish`.
//
// A device publishes the PUBLIC halves of its prekeys: one signed prekey
// (SPK + PQSPK, covered by a single I_dev signature) and a batch of one-time
// prekeys. The private halves never leave the device.
//
// Called at two moments: once when a device is first credentialed, and again
// whenever `prekeys.count` — the SERVER's count of the device's unused keys,
// not the private halves the device holds — reports the pool has fallen below
// its low-water mark (msg 100/20, call 30/10).
//
// AUTHORIZATION: a device may publish ONLY for its own account. The caller is
// resolved from the JWT and must equal the user_id being written. We do not
// accept a user_id from the payload as authority — that would let any
// authenticated account stuff prekeys into anyone else's pool, which is both a
// handshake hijack (peers would fetch attacker keys) and a denial-of-service
// (flood the pool so the victim's real keys are never served).
//
// WHAT THIS FUNCTION DELIBERATELY DOES NOT VERIFY
//
// It does not check `device_sig`. That signature is made by I_dev over the
// canonical tuple and is verified BY THE PEER, on the receiving
// device, against a device credential the peer resolved from an account-signed
// roster. Verifying it here would be theatre: the gateway is untrusted by
// construction, so a check it performs proves nothing to the party who
// needs the guarantee. Storing the signature and letting the endpoint verify
// is the design; adding a server-side check would invite someone to later rely
// on it.
//
// ROTATION IS ORDERED BY A NUMBER, NOT BY ARRIVAL. A signed prekey carries `spk_seq`, a monotonic number inside the
// bytes the device signed. The server accepts a pair only ABOVE the device's
// high-water mark (`signed_prekey_marks`, migration 0149) — the compare-and-set
// is the mark insert's own WHERE clause, inside the publish transaction, so two
// publishes racing cannot both win — and in the same commit keeps ONLY the
// accepted pair and its mark. A late publish of an older rotation is refused
// (`spk_seq_stale`, with the mark it lost to), never accepted and never able to
// retire a newer pair. The acceptance moment is the DATABASE clock; the device
// starts its 24-hour grace on the pair it replaced from it.
//
// THE WAKE NOTE (migration 0161). A fetch that leaves a pool below its
// low-water mark wakes the device once (prekeys-fetch) and notes that it did; the
// publish that leaves both pools at or above their marks removes the note in the
// same commit, so a later fall wakes it again.
//
// IDEMPOTENCY: re-publishing the same spk_id or opk_id is a no-op rather than
// an error. The client's replenishment path is driven by a count that may be
// stale by the time the write lands, so a retry that overlaps an earlier batch
// is ORDINARY, not a fault. `INSERT OR IGNORE` makes an overlapping batch cost
// nothing and keeps the endpoint safe to call twice.
package main

import (
	oh "anchat/serverless/oramahost"
)

// Bounds. A batch larger than this is not a legitimate client: the locked pool
// sizes are 100 (msg) and 30 (call), so 200 leaves generous headroom for a
// first publish that seeds both pools while still refusing a flood. The cap is
// on the REQUEST, and the pool ceiling is enforced separately below.
// The host caps a batch at MaxBatchOps = 100 statements, and exceeding it is
// DETERMINISTIC (TOO_MANY_STATEMENTS) — a retry burns attempts and never
// succeeds, which is exactly the failure the batch error classification in
// oramahost was added for. 90 leaves room for the signed prekey's five statements
// while staying comfortably inside the cap, and the locked pool sizes (100 msg
// / 30 call) are reached in two publishes rather than one. Two round trips is a
// cheaper price than a batch that fails deterministically at the boundary.
const (
	maxOneTimePrekeysPerRequest = 90
	// Ceiling on how many UNUSED prekeys a single (device, pool) may hold.
	// Without it, a client looping on a stale count could grow the pool
	// without limit — each entry costing ~1.2 KB of ML-KEM public key.
	maxUnusedPerPool = 300
)

type oneTimePrekey struct {
	OpkID        string `json:"opk_id"`
	X25519OpkPub string `json:"x25519_opk_pub"`
	MlkemOpkPub  string `json:"mlkem_opk_pub"`
	Pool         string `json:"pool"` // "msg" | "call"
}

type signedPrekey struct {
	// The suite the device signed it under: a field of the signed
	// bytes, and stored so the pair can be served with it.
	Suite int64 `json:"suite"`
	// The session suites the device accepts (anchat-prekey-v5): a u16 bitmap, bit n-1 for suite n, signed after the suite. Stored
	// and served so an initiator can select a session suite and a verifier can
	// rebuild the signed bytes. 0 and a set naming no known suite are refused by
	// name; an unknown bit beside a known suite is kept as signed.
	SessionSuites int64  `json:"session_suites"`
	SpkID         string `json:"spk_id"`
	SpkSeq        int64  `json:"spk_seq"`
	X25519SpkPub  string `json:"x25519_spk_pub"`
	MlkemSpkPub   string `json:"mlkem_spk_pub"`
	DeviceSig     string `json:"device_sig"`
}

type request struct {
	DeviceID string `json:"device_id"`
	// Optional: a publish may carry a new signed prekey, a batch of one-time
	// prekeys, or both. A rotation sends only the SPK; a replenishment sends
	// only OPKs.
	SignedPrekey  *signedPrekey   `json:"signed_prekey,omitempty"`
	OneTimePrekey []oneTimePrekey `json:"one_time_prekeys,omitempty"`
	CreatedAt     string          `json:"created_at"`
}

func validPool(p string) bool { return p == "msg" || p == "call" }

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "device_id is required", false)
		return
	}
	// The client owns wall-clock event time (the tinygo time.Now() freeze made
	// server-side defaulting a silent-corruption path). A missing
	// timestamp is a client bug and is refused rather than filled in.
	if req.CreatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "created_at is required", false)
		return
	}
	if len(req.OneTimePrekey) > maxOneTimePrekeysPerRequest {
		oh.AckError("VALIDATION_FAILED", "one_time_prekeys batch too large", false)
		return
	}
	if req.SignedPrekey == nil && len(req.OneTimePrekey) == 0 {
		oh.AckError("VALIDATION_FAILED", "nothing to publish", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// The device must belong to the caller AND still be credentialed. A device
	// whose credential was revoked (roster N+1 without it) must not be
	// able to keep seeding prekeys that peers would then fetch and handshake
	// against — revocation has to reach this path, not just the roster.
	var creds []struct {
		DeviceID string `json:"device_id"`
	}
	if !oh.DBQueryInto(
		`SELECT device_id FROM device_credentials WHERE user_id = ? AND device_id = ? LIMIT 1`,
		[]interface{}{caller, req.DeviceID},
		&creds,
	) {
		oh.AckError("STORAGE_ERROR", "credential lookup failed", true)
		return
	}
	if len(creds) == 0 {
		oh.AckError("AUTH_FORBIDDEN", "device is not credentialed for this account", false)
		return
	}

	// ONE Raft commit for everything this publish writes. Sequential
	// DBExecuteV2 calls would be N round trips on a single-threaded reactor —
	// at 90 keys that is seconds of wall clock, head-of-line blocking every
	// other RPC on the connection.
	//
	// NOT DBQueryBatch. That is the QUERY endpoint, and rqlite refuses a write
	// sent through it ("attempt to change database via query operation") even
	// when the ops are exec-kind. DBTransaction is the write path.
	//
	// Statement budget: 4 signed-prekey statements and the mark's read-back, at
	// most 90 one-time prekeys and the wake note's removal = 96, inside the
	// host's 100-statement cap.
	// Exceeding it is DETERMINISTIC, so the request limit is set below the cap
	// rather than relying on a retry that could never succeed.
	ops := make([]oh.DBOp, 0, len(req.OneTimePrekey)+signedPrekeyStatements+1)

	spkMarkIndex := -1
	if spk := req.SignedPrekey; spk != nil {
		if spk.SpkID == "" || spk.X25519SpkPub == "" || spk.MlkemSpkPub == "" || spk.DeviceSig == "" {
			oh.AckError("VALIDATION_FAILED", "signed_prekey is incomplete", false)
			return
		}
		if spk.SpkSeq < 1 {
			oh.AckError("VALIDATION_FAILED", "signed_prekey.spk_seq must be a positive integer", false)
			return
		}
		// A suite fact is not a malformed request: a pair that names none, or one
		// this build does not read, is refused by that name.
		if err := oh.RequireKnownSuite(spk.Suite, "signed_prekey"); err != nil {
			oh.AckSuiteRefusal(err)
			return
		}
		// The advertised set is judged for its shape alone, never its signature: a set that names nothing, or a suite this build cannot select,
		// would be served to peers who refuse it, so it is refused here by name.
		if err := oh.RequireSessionSuites(spk.SessionSuites, "signed_prekey"); err != nil {
			oh.AckSuiteRefusal(err)
			return
		}
		// Refused before anything is written when the device's mark is already
		// at or above this number under another id. The transaction below
		// decides for real (a racing publish can still win in between); this is
		// the ordinary answer, with nothing committed.
		stale, ok := staleAgainstMark(caller, req.DeviceID, spk)
		if !ok {
			return
		}
		if stale != nil {
			refuseStale(stale)
			return
		}
		spkMarkIndex = len(ops)
		ops = append(ops, signedPrekeyOps(caller, req.DeviceID, spk, req.CreatedAt)...)
	}

	opkStartIndex := len(ops)
	if len(req.OneTimePrekey) > 0 {
		counts := map[string]int{}
		for _, o := range req.OneTimePrekey {
			if !validPool(o.Pool) {
				oh.AckError("VALIDATION_FAILED", "pool must be 'msg' or 'call'", false)
				return
			}
			if o.OpkID == "" || o.X25519OpkPub == "" || o.MlkemOpkPub == "" {
				oh.AckError("VALIDATION_FAILED", "one-time prekey is incomplete", false)
				return
			}
			counts[o.Pool]++
		}
		// Pool ceiling, per pool present in this batch. Read at default
		// consistency on purpose: a stale count can only admit a few extra
		// keys, which the ceiling's headroom absorbs. Being wrong here costs
		// storage, never correctness — unlike the consume path in
		// prekeys-fetch, where a stale read would cost a key.
		for pool, adding := range counts {
			var rows []struct {
				N int `json:"n"`
			}
			if !oh.DBQueryInto(
				`SELECT COUNT(*) AS n FROM user_one_time_prekeys
				  WHERE user_id = ? AND device_id = ? AND pool = ? AND used = 0`,
				[]interface{}{caller, req.DeviceID, pool},
				&rows,
			) {
				oh.AckError("STORAGE_ERROR", "pool count failed", true)
				return
			}
			if len(rows) > 0 && rows[0].N+adding > maxUnusedPerPool {
				oh.AckError("VALIDATION_FAILED", "pool '"+pool+"' would exceed its ceiling", false)
				return
			}
		}

		for _, o := range req.OneTimePrekey {
			ops = append(ops, oh.Exec(
				`INSERT OR IGNORE INTO user_one_time_prekeys
				   (user_id, device_id, opk_id, x25519_opk_pub, mlkem_opk_pub, pool, used, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
				caller, req.DeviceID, o.OpkID,
				o.X25519OpkPub, o.MlkemOpkPub, o.Pool, req.CreatedAt,
			))
		}
	}

	opkEndIndex := len(ops)
	if len(req.OneTimePrekey) > 0 {
		// The note that this device was woken for a low pool goes once the pools
		// it leaves are filled (migration 0161): the next fetch that
		// finds one low owes a wake again. Judged in this commit, after the
		// inserts above, on the pools as it leaves them — so a batch that tops
		// a pool up only to the mark's edge leaves the note where it was. One
		// statement, after the keys and outside the count of them.
		ops = append(ops, oh.PrekeyLowClearOp(caller, req.DeviceID))
	}
	markReadIndex := -1
	if spkMarkIndex >= 0 {
		// The mark as the commit left it, read inside it: what this publish
		// became — accepted now, accepted by an earlier delivery of itself, or
		// beaten by a number that got in first — without a second look at a
		// table that may have moved.
		markReadIndex = len(ops)
		ops = append(ops, oh.Query(markReadSQL, caller, req.DeviceID))
	}

	result, err := oh.DBTransaction(ops)
	if err != nil {
		// AckDBError decides retryability from the host's code, in one place.
		// Guessing it here is what let a deterministic TOO_MANY_STATEMENTS burn
		// eight outbox attempts before surfacing.
		oh.AckDBError("prekeys.publish", err)
		return
	}

	opksPublished := 0
	for i := opkStartIndex; i < opkEndIndex && i < len(result.Results); i++ {
		if result.Results[i].RowsAffected > 0 {
			opksPublished++
		}
	}

	out := map[string]interface{}{"opks_published": opksPublished}
	if spkMarkIndex >= 0 {
		verdict, ok := signedPrekeyVerdict(req.SignedPrekey, result, spkMarkIndex, markReadIndex)
		if !ok {
			return
		}
		out["spk_published"] = verdict.fresh
		out["spk_seq"] = verdict.mark.SpkSeq
		out["spk_accepted_at"] = verdict.mark.AcceptedAt
	}
	oh.AckOk(out)
}
