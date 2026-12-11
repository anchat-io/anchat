package oramahost

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

// GROUP CALLS OF UP TO FOUR ON ANONYMOUS SEATS (migration 0249).
//
// The server keeps a call object — its version, the end rule, the reaper — and
// nothing in it names a person or a device. A place in the call is a SEAT: a
// random id, the SHA-256 of a random 32-byte secret, and the call cap of the
// socket that joined it. The adder draws each invitee's seat and secret and
// hands them inside the invitee's sealed ring (`group.seat`); who sits where is
// sealed among the parties (`group.roster`). Who may be added is decided by
// the parties' devices before the ring (the veto round): the server
// cannot judge it, and is not asked.
//
// Every op runs on a CALL-CAP socket (rpc-router: a pooled, concealed
// capability, resource `c1.pool.<hex>`), which carries no account; the router
// hands the function the socket's grant (`__cap`). A seat is proven by its
// secret (join, decline) or by being bound to this cap (add, leave, heartbeat).
//
// EVERY OP IS ONE COMMIT (SeatCommit): the first statement records, in a
// commit mark, the op's verdict read from the state before the change (the
// cap's ops budget first, then the op's own refusals, '' to go on); every
// change holds only where that verdict is ''; the last reads are the verdict
// and the call as the commit leaves it, and the mark is removed. A change bumps
// the call's `version`; a departure runs the end rule in its own commit. The
// rule (`groupCallEndDueSQL`): the call goes on while two are joined; with only
// two joined, either one leaving ends it for everyone, whoever still rings.
//
// LOGGING: counts and steps only — never a call, seat, cap or tag id.

// The figures of a group call: starting
// values, configuration here and nowhere else.
const (
	// GroupCallMaxSeats: seats not gone, at most.
	GroupCallMaxSeats = 4
	// GroupCallRingSeconds: a seat rung for longer is MISSED.
	GroupCallRingSeconds = 30
	// GroupCallSilentSeconds: a joined seat with no heartbeat for longer is
	// SILENT (the client beats every 15 s).
	GroupCallSilentSeconds = 90
	// GroupCallSweepSeconds: a call live for longer is ended SWEPT.
	GroupCallSweepSeconds = 12 * 3600
	// GroupCallKeepEndedSeconds: an ended call is deleted this long after its
	// end (its parties read the end from a heartbeat's answer meanwhile).
	GroupCallKeepEndedSeconds = 600
	// GroupCallBeatRingGraceSeconds: a beat applies the ring rule only to a seat
	// rung this much past the ring window. The ringing phone's own window is the
	// ring window, and a beat landing just past it must not cut a ring short that
	// the reaper (every 30 s) would have let finish: the reaper keeps its own rule.
	GroupCallBeatRingGraceSeconds = 15
	// GroupCallRebindSeconds: a joined seat whose last beat is older may be
	// bound again by the holder of its secret (an app restart on a new
	// socket, a cap that ran out).
	GroupCallRebindSeconds = 20
)

// The call caps.
const (
	// CallCapResourcePrefix is what a call cap's resource names before its
	// random id: the router opens such a socket as a call-cap socket.
	CallCapResourcePrefix = "c1.pool."
	// CallCapTTLSeconds: a call cap's life. 24 h: since
	// Orama 0.4.6 a concealed cap is bound to
	// no device, so a REMOVED device keeps the caps it holds until
	// they expire — this is that residual's length. Safe for a call in
	// progress: a cap's expiry DOES close its socket (Orama wssession.Sweep,
	// at the expiry plus a 120 s grace), and no cap with less than
	// CallCapJoinMinSeconds left is used for a create or a join, so the socket
	// bound to a seat outlives the call's sweep (12 h).
	CallCapTTLSeconds = 24 * 3600
	// CallCapBatch: the caps one `call-cap.mint` hands out, always.
	CallCapBatch = 8
	// CallCapBatchesPerDay: the batches one device may mint in a day. Six
	// (formerly three): a 24 h cap serves a create or a join for its
	// first 11 h only (CallCapJoinMinSeconds), so the passing of time alone
	// spends about 2.2 batches a day, and three left room for about six
	// group calls more: past them a device could not start or join a group
	// call for hours. Six leave room for about thirty. The TURN caps
	// minted with a batch have their own budget (TurnCapBatchesPerDay).
	CallCapBatchesPerDay = 6
	// CallCapJoinMinSeconds: a cap with less life left is never used for a
	// join or a create (the bound socket must outlive the call's sweep).
	CallCapJoinMinSeconds = 13 * 3600
	// CallCapOpsPerHour: the seat ops one cap may send in an hour.
	CallCapOpsPerHour = 600
)

// The reasons of a RATE_LIMITED call-cap op, each with `retry_after`.
const (
	ReasonCallCapBudget    = "call_cap_budget"
	ReasonCallCapOpsBudget = "call_cap_ops_budget"
	// ReasonCallCapExpiring: a create or a join on a cap with less than
	// CallCapJoinMinSeconds left (VALIDATION_FAILED; the device draws another).
	ReasonCallCapExpiring = "call_cap_expiring"
)

// CallCapGrant is what the router tells a seat op of its socket: the cap's id,
// its resource and when it ends (unix seconds), as the gateway granted them.
type CallCapGrant struct {
	CapID     string `json:"cap_id"`
	Resource  string `json:"resource"`
	ExpiresAt int64  `json:"expires_at"`
}

// CallCapIDOfResource is the pool id a capability's resource names, "" when
// it is not a call cap.
func CallCapIDOfResource(resource string) string {
	if !strings.HasPrefix(resource, CallCapResourcePrefix) {
		return ""
	}
	id := strings.TrimPrefix(resource, CallCapResourcePrefix)
	if !IsHex32(id) {
		return ""
	}
	return id
}

// GrantCallCapID is the cap id of a call-cap grant, "" when the grant is not
// one (a door's, or unreadable).
func GrantCallCapID(g CallCapGrant) string {
	if CallCapIDOfResource(g.Resource) == "" || !IsHex32(g.CapID) {
		return ""
	}
	return g.CapID
}

// The budget keys. A cap id is hex and an account id a UUID: no id spells a
// prefix, and `ccap:` and `ccapmint:` are disjoint ranges.
func CallCapBudgetKey(capID string) string { return "ccap:" + capID }
func CallCapMintBudgetKey(userID, deviceID string) string {
	return "ccapmint:" + userID + ":" + deviceID
}

// AckCallCapMintBudgetSpent charges one batch of call caps to the device and
// reports true when it may go on; over budget it has answered RATE_LIMITED
// `call_cap_budget` with `retry_after`.
func AckCallCapMintBudgetSpent(userID, deviceID string) bool {
	retryAfter, allowed, err := spendUnits(CallCapMintBudgetKey(userID, deviceID), 1,
		CallCapBatchesPerDay, CallCapBatchesPerDay)
	return ackBudget("call-cap-mint: step:budget_failed", ReasonCallCapBudget, retryAfter, allowed, err)
}

// IsHex64 reports whether s is 64 lowercase hexadecimal characters.
func IsHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isHexLower(s[i]) {
			return false
		}
	}
	return true
}

// SeatSecretHash is the hash a seat is stored under: hex SHA-256 of the 32
// bytes the secret's 64 hex characters spell. false: not a secret.
func SeatSecretHash(secretHex string) (string, bool) {
	if !IsHex64(secretHex) {
		return "", false
	}
	raw, err := hex.DecodeString(secretHex)
	if err != nil {
		return "", false
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), true
}

// GroupCallNewSeat is a seat the adder draws for an invitee.
type GroupCallNewSeat struct {
	SeatID     string `json:"seat_id"`
	SecretHash string `json:"secret_hash"`
}

// ValidNewSeats reports whether `seats` are 1..`max` well-formed seats with
// distinct ids, none of them `except`. The reason names what is wrong.
func ValidNewSeats(seats []GroupCallNewSeat, max int, except string) (reason string, ok bool) {
	if len(seats) == 0 {
		return "seats", false
	}
	if len(seats) > max {
		return "group_call_full", false
	}
	seen := map[string]bool{except: true}
	for _, s := range seats {
		if !IsHex32(s.SeatID) || !IsHex64(s.SecretHash) || seen[s.SeatID] {
			return "seats", false
		}
		seen[s.SeatID] = true
	}
	return "", true
}

// SeatCommit is one seat op's commit and where its reads are.
type SeatCommit struct {
	Ops    []DBOp
	CallID string
	CapID  string
	NowS   int64
	// Where the verdict, the call, its seats and (create) the escalation's
	// winner are read.
	verdict, call, seats, winner int
	// ownSeat: the seat the op is about (the caller's, or the one it presents).
	// While that seat is not joined after the commit, every answer — a success, an
	// answer as it stands, a refusal's state — names that seat alone: a former
	// party reads nothing more of the call.
	ownSeat string
}

const seatMarkName = "group-call-seat"

func seatMarkKey(callID string) string { return "group-call:" + callID }

// seatApplied is the condition every change of a seat op holds on: the
// verdict recorded first is ”.
func seatApplied(callID string) Cond {
	return Cond{
		SQL:  `EXISTS (SELECT 1 FROM commit_marks WHERE key = ? AND name = ? AND ref = '' AND topic = '')`,
		Args: []interface{}{seatMarkKey(callID), seatMarkName},
	}
}

// newSeatCommit opens a seat op's commit: the cap's stamps older than the hour
// go, the verdict is recorded (the ops budget first, then `verdict`, an
// expression that is never NULL: ” to go on, else 'CODE:reason' or
// 'OK:reason' for an answer that changes nothing), and the op is stamped on
// the cap unless the budget refused it.
func newSeatCommit(callID, capID string, nowS int64, verdict string, verdictArgs []interface{}) *SeatCommit {
	key := seatMarkKey(callID)
	budget := CallCapBudgetKey(capID)
	minute := minuteStamp(nowS * 1000)
	args := []interface{}{key, seatMarkName, budget, minute - userLookupHourMs, CallCapOpsPerHour}
	args = append(args, verdictArgs...)
	c := &SeatCommit{CallID: callID, CapID: capID, NowS: nowS, winner: -1}
	c.Ops = []DBOp{
		Exec(userLookupPruneSQL, budget, minute-userLookupHourMs),
		Exec(`INSERT INTO commit_marks (key, name, ref, topic)
		      VALUES (?, ?, '', CASE
		        WHEN (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) >= ?
		          THEN 'RATE_LIMITED:`+ReasonCallCapOpsBudget+`'
		        ELSE `+verdict+` END)`, args...),
		Exec(`INSERT INTO user_lookups (caller_user_id, looked_up_at)
		      SELECT ?, ? WHERE EXISTS (SELECT 1 FROM commit_marks
		                                 WHERE key = ? AND name = ? AND ref = '' AND topic NOT LIKE 'RATE_LIMITED:%')`,
			budget, minute, key, seatMarkName),
	}
	return c
}

// bump is the first change of every op that changes the call.
func (c *SeatCommit) bump() {
	a := seatApplied(c.CallID)
	c.Ops = append(c.Ops, Exec(`UPDATE group_calls SET version = version + 1 WHERE call_id = ? AND `+a.SQL,
		append([]interface{}{c.CallID}, a.Args...)...))
}

// The end rule: nobody joined ends the call; so does one joined with nobody ringing; and so
// does one joined once someone who was in the call has left (a seat gone that had joined:
// join_seq moves only on a join and stays on a seat that has gone), whoever still rings —
// with only two joined the call behaves as a 1:1 call, and one of them leaving ends it for
// everyone. One joined waits for a ring only in the state the call is born in: the creator
// joined, the other still ringing, nobody having left. UNANSWERED when no seat but the
// creator's ever joined, else EMPTY. For a row of group_calls.
// MUTATION: the third rule dropped — one of the last two leaves and the other waits for a
// ring its sender has already stopped. Written as "one joined ends it" — the reaper ends a
// call while it is being created.
const groupCallEndDueSQL = `ended_s IS NULL
   AND ((SELECT COUNT(*) FROM group_call_seats j WHERE j.call_id = group_calls.call_id AND j.state = 'joined') = 0
     OR ((SELECT COUNT(*) FROM group_call_seats j WHERE j.call_id = group_calls.call_id AND j.state = 'joined') = 1
         AND ((SELECT COUNT(*) FROM group_call_seats r WHERE r.call_id = group_calls.call_id AND r.state = 'ringing') = 0
           OR EXISTS (SELECT 1 FROM group_call_seats d WHERE d.call_id = group_calls.call_id
                        AND d.state = 'gone' AND d.join_seq > 0))))`

const groupCallEndReasonSQL = `CASE WHEN (SELECT COUNT(*) FROM group_call_seats e
                         WHERE e.call_id = group_calls.call_id AND e.join_seq > 0) > 1
            THEN 'EMPTY' ELSE 'UNANSWERED' END`

// endRule closes the call when the end rule holds, and every seat of it not
// gone, after a departure in the same commit.
func (c *SeatCommit) endRule() {
	a := seatApplied(c.CallID)
	c.Ops = append(c.Ops,
		Exec(`UPDATE group_calls SET ended_s = ?, end_reason = `+groupCallEndReasonSQL+`
		      WHERE call_id = ? AND `+groupCallEndDueSQL+` AND `+a.SQL,
			append([]interface{}{c.NowS, c.CallID}, a.Args...)...),
		Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'ENDED'
		      WHERE call_id = ? AND state <> 'gone'
		        AND EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = group_call_seats.call_id AND g.ended_s IS NOT NULL)
		        AND `+a.SQL,
			append([]interface{}{c.CallID}, a.Args...)...),
	)
}

// close appends the reads and removes the mark.
func (c *SeatCommit) close() {
	key := seatMarkKey(c.CallID)
	c.verdict = len(c.Ops)
	c.Ops = append(c.Ops, Query(`SELECT topic AS verdict FROM commit_marks WHERE key = ? AND name = ? AND ref = ''`,
		key, seatMarkName))
	c.call = len(c.Ops)
	c.Ops = append(c.Ops, Query(`SELECT call_id, version, ended_s, end_reason, host_seat_id FROM group_calls WHERE call_id = ?`,
		c.CallID))
	c.seats = len(c.Ops)
	c.Ops = append(c.Ops, Query(`SELECT seat_id, state, left_reason, join_seq, removed FROM group_call_seats
	      WHERE call_id = ? ORDER BY seat_id`, c.CallID))
}

func (c *SeatCommit) unmark() {
	c.Ops = append(c.Ops, Exec(`DELETE FROM commit_marks WHERE key = ? AND name = ? AND ref = ''`,
		seatMarkKey(c.CallID), seatMarkName))
}

// GroupCallCreateRequest is `group-call.create` (the escalation of a live 1:1
// call): the call, its origin tag, its media, the adder's own seat and secret,
// the seats the adder drew for the others (the origin peer among them), and the
// host's seat — the seat of the person who placed the 1:1 call, one of those
// drawn ("" for none: nobody may remove in the call).
type GroupCallCreateRequest struct {
	CallID    string `json:"call_id"`
	OriginTag string `json:"origin_tag"`
	Media     string `json:"media"`
	Mine      struct {
		SeatID string `json:"seat_id"`
		Secret string `json:"secret"`
	} `json:"mine"`
	Seats      []GroupCallNewSeat `json:"seats"`
	HostSeatID string             `json:"host_seat_id"`
}

// ValidHostSeat reports whether `host` may be a create's host seat: none, the
// adder's own, or one of the seats it draws. A host outside them would hand the
// right to remove to a seat nobody in the call holds.
func ValidHostSeat(host, mine string, seats []GroupCallNewSeat) bool {
	if host == "" || host == mine {
		return true
	}
	for _, s := range seats {
		if s.SeatID == host {
			return true
		}
	}
	return false
}

// GroupCallCreateOps is the create's commit: the call, the adder's seat joined
// and bound to this cap (join_seq 1), the others ringing. A retry of the same
// create (its answer lost) changes nothing and is answered the call; another
// escalation of the same 1:1 call is CONFLICT `origin_call_escalated` with the
// winner's call id.
func GroupCallCreateOps(req GroupCallCreateRequest, mineHash, capID string, nowS int64) *SeatCommit {
	c := newSeatCommit(req.CallID, capID, nowS, `CASE
	  WHEN EXISTS (SELECT 1 FROM group_calls g JOIN group_call_seats s ON s.call_id = g.call_id
	                WHERE g.call_id = ? AND g.origin_tag = ? AND s.seat_id = ? AND s.secret_hash = ? AND s.bound_cap = ?)
	    THEN 'OK:replayed'
	  WHEN EXISTS (SELECT 1 FROM group_calls WHERE origin_tag = ?) THEN 'CONFLICT:origin_call_escalated'
	  WHEN EXISTS (SELECT 1 FROM group_calls WHERE call_id = ?) THEN 'CONFLICT:call_id_taken'
	  WHEN EXISTS (SELECT 1 FROM group_call_seats WHERE bound_cap = ?) THEN 'CONFLICT:call_cap_used'
	  ELSE '' END`,
		[]interface{}{req.CallID, req.OriginTag, req.Mine.SeatID, mineHash, capID,
			req.OriginTag, req.CallID, capID})
	c.ownSeat = req.Mine.SeatID
	a := seatApplied(req.CallID)
	c.Ops = append(c.Ops,
		Exec(`INSERT INTO group_calls (call_id, origin_tag, media, started_s, version, host_seat_id)
		      SELECT ?, ?, ?, ?, 1, NULLIF(?, '') WHERE `+a.SQL,
			append([]interface{}{req.CallID, req.OriginTag, req.Media, nowS, req.HostSeatID}, a.Args...)...),
		Exec(`INSERT INTO group_call_seats (call_id, seat_id, secret_hash, bound_cap, join_seq, state, invited_s, last_beat_s)
		      SELECT ?, ?, ?, ?, 1, 'joined', ?, ? WHERE `+a.SQL,
			append([]interface{}{req.CallID, req.Mine.SeatID, mineHash, capID, nowS, nowS}, a.Args...)...),
	)
	for _, s := range req.Seats {
		c.Ops = append(c.Ops, ringSeatOp(req.CallID, s, nowS, a))
	}
	c.close()
	c.winner = len(c.Ops)
	c.Ops = append(c.Ops, Query(`SELECT call_id AS winner FROM group_calls WHERE origin_tag = ?`, req.OriginTag))
	c.unmark()
	return c
}

func ringSeatOp(callID string, s GroupCallNewSeat, nowS int64, a Cond) DBOp {
	return Exec(`INSERT INTO group_call_seats (call_id, seat_id, secret_hash, state, invited_s)
	      SELECT ?, ?, ?, 'ringing', ? WHERE `+a.SQL,
		append([]interface{}{callID, s.SeatID, s.SecretHash, nowS}, a.Args...)...)
}

// GroupCallAddOps: the caller's seat, joined and bound to this cap, adds
// ringing seats while the seats not gone stay within GroupCallMaxSeats.
func GroupCallAddOps(callID, seatID string, seats []GroupCallNewSeat, capID string, nowS int64) *SeatCommit {
	ids := make([]string, len(seats))
	for i, s := range seats {
		ids[i] = s.SeatID
	}
	idsJSON, _ := json.Marshal(ids)
	c := newSeatCommit(callID, capID, nowS, `COALESCE((SELECT CASE
	    WHEN s.bound_cap IS NULL OR s.bound_cap <> ? THEN 'SEAT_REFUSED:seat'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.ended_s IS NULL)
	      THEN 'CONFLICT:call_not_live'
	    WHEN s.state <> 'joined' THEN 'SEAT_REFUSED:seat'
	    WHEN (SELECT COUNT(*) FROM group_call_seats n WHERE n.call_id = s.call_id AND n.state <> 'gone') + ? > ?
	      THEN 'GROUP_CALL_FULL:group_call_full'
	    WHEN EXISTS (SELECT 1 FROM group_call_seats t WHERE t.call_id = s.call_id
	                  AND t.seat_id IN (SELECT value FROM json_each(?)))
	      THEN 'VALIDATION_FAILED:seat_id_taken'
	    ELSE '' END
	  FROM group_call_seats s WHERE s.call_id = ? AND s.seat_id = ?), 'SEAT_REFUSED:seat')`,
		[]interface{}{capID, len(seats), GroupCallMaxSeats, string(idsJSON), callID, seatID})
	c.ownSeat = seatID
	a := seatApplied(callID)
	c.bump()
	for _, s := range seats {
		c.Ops = append(c.Ops, ringSeatOp(callID, s, nowS, a))
	}
	c.close()
	c.unmark()
	return c
}

// GroupCallJoinOps: the holder of the seat's secret joins it on this cap —
// a ringing seat, a seat gone SILENT (while the call has room), the seat
// already bound to this cap, or one bound to another cap whose last beat is
// older than GroupCallRebindSeconds. join_seq becomes the call's
// max + 1. A seat bound to another cap that still beats is SEAT_TAKEN.
func GroupCallJoinOps(callID, seatID, secretHash, capID string, nowS int64) *SeatCommit {
	c := newSeatCommit(callID, capID, nowS, `COALESCE((SELECT CASE
	    WHEN s.secret_hash <> ? THEN 'SEAT_REFUSED:seat'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.ended_s IS NULL)
	      THEN 'CONFLICT:call_not_live'
	    WHEN EXISTS (SELECT 1 FROM group_call_seats o WHERE o.bound_cap = ? AND o.call_id <> s.call_id)
	      THEN 'CONFLICT:call_cap_used'
	    WHEN s.state = 'ringing' THEN ''
	    WHEN s.state = 'gone' AND s.left_reason = 'SILENT'
	     AND (SELECT COUNT(*) FROM group_call_seats n WHERE n.call_id = s.call_id AND n.state <> 'gone') >= ?
	      THEN 'GROUP_CALL_FULL:group_call_full'
	    WHEN s.state = 'gone' AND s.left_reason = 'SILENT' THEN ''
	    WHEN s.state = 'gone' THEN 'CONFLICT:seat_gone'
	    WHEN s.bound_cap = ? THEN ''
	    WHEN COALESCE(s.last_beat_s, s.invited_s) < ? THEN ''
	    ELSE 'SEAT_TAKEN:seat_taken' END
	  FROM group_call_seats s WHERE s.call_id = ? AND s.seat_id = ?), 'SEAT_REFUSED:seat')`,
		[]interface{}{secretHash, capID, GroupCallMaxSeats, capID, nowS - GroupCallRebindSeconds, callID, seatID})
	c.ownSeat = seatID
	a := seatApplied(callID)
	c.bump()
	c.Ops = append(c.Ops, Exec(`UPDATE group_call_seats
	      SET state = 'joined', left_reason = NULL, bound_cap = ?, last_beat_s = ?,
	          join_seq = (SELECT MAX(m.join_seq) FROM group_call_seats m WHERE m.call_id = group_call_seats.call_id) + 1
	      WHERE call_id = ? AND seat_id = ? AND `+a.SQL,
		append([]interface{}{capID, nowS, callID, seatID}, a.Args...)...))
	c.close()
	c.unmark()
	return c
}

// GroupCallDeclineOps: the holder of the seat's secret declines it, on any
// cap: a ringing seat goes DECLINED and the end rule runs; any other
// seat is answered the call as it stands.
func GroupCallDeclineOps(callID, seatID, secretHash, capID string, nowS int64) *SeatCommit {
	c := newSeatCommit(callID, capID, nowS, `COALESCE((SELECT CASE
	    WHEN s.secret_hash <> ? THEN 'SEAT_REFUSED:seat'
	    WHEN s.state <> 'ringing' THEN 'OK:unchanged'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.ended_s IS NULL)
	      THEN 'OK:unchanged'
	    ELSE '' END
	  FROM group_call_seats s WHERE s.call_id = ? AND s.seat_id = ?), 'SEAT_REFUSED:seat')`,
		[]interface{}{secretHash, callID, seatID})
	c.ownSeat = seatID
	c.depart("DECLINED", "ringing", seatID)
	return c
}

// GroupCallLeaveOps: the seat bound to this cap leaves (LEFT) and the end rule
// runs; a seat already gone, or a call ended, is answered as it stands.
func GroupCallLeaveOps(callID, seatID, capID string, nowS int64) *SeatCommit {
	c := newSeatCommit(callID, capID, nowS, `COALESCE((SELECT CASE
	    WHEN s.bound_cap IS NULL OR s.bound_cap <> ? THEN 'SEAT_REFUSED:seat'
	    WHEN s.state <> 'joined' THEN 'OK:unchanged'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.ended_s IS NULL)
	      THEN 'OK:unchanged'
	    ELSE '' END
	  FROM group_call_seats s WHERE s.call_id = ? AND s.seat_id = ?), 'SEAT_REFUSED:seat')`,
		[]interface{}{capID, callID, seatID})
	c.ownSeat = seatID
	c.depart("LEFT", "joined", seatID)
	return c
}

func (c *SeatCommit) depart(reason, from, seatID string) {
	a := seatApplied(c.CallID)
	c.bump()
	c.Ops = append(c.Ops, Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = ?
	      WHERE call_id = ? AND seat_id = ? AND state = ? AND `+a.SQL,
		append([]interface{}{reason, c.CallID, seatID, from}, a.Args...)...))
	c.endRule()
	c.close()
	c.unmark()
}

// GroupCallRemoveOps: the host removes someone. The caller's seat must be bound
// to this cap, joined, and the call's host seat (a right a modified app cannot
// forge: the cap is the seat's, and the host seat is the create's); the target
// must be a seat of the call, joined, and not the caller's own. The target goes
// gone LEFT with `removed`, the version moves, and the end rule runs in the same
// commit. A target already gone is answered the call as it stands.
func GroupCallRemoveOps(callID, seatID, targetSeatID, capID string, nowS int64) *SeatCommit {
	c := newSeatCommit(callID, capID, nowS, `COALESCE((SELECT CASE
	    WHEN s.bound_cap IS NULL OR s.bound_cap <> ? THEN 'SEAT_REFUSED:seat'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.ended_s IS NULL)
	      THEN 'CONFLICT:call_not_live'
	    WHEN s.state <> 'joined' THEN 'SEAT_REFUSED:seat'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.host_seat_id = s.seat_id)
	      THEN 'SEAT_REFUSED:not_host'
	    WHEN s.seat_id = ? THEN 'VALIDATION_FAILED:target_seat_id'
	    WHEN NOT EXISTS (SELECT 1 FROM group_call_seats t WHERE t.call_id = s.call_id AND t.seat_id = ?)
	      THEN 'VALIDATION_FAILED:target_seat_id'
	    WHEN EXISTS (SELECT 1 FROM group_call_seats t WHERE t.call_id = s.call_id AND t.seat_id = ? AND t.state = 'gone')
	      THEN 'OK:unchanged'
	    WHEN EXISTS (SELECT 1 FROM group_call_seats t WHERE t.call_id = s.call_id AND t.seat_id = ? AND t.state <> 'joined')
	      THEN 'CONFLICT:target_not_joined'
	    ELSE '' END
	  FROM group_call_seats s WHERE s.call_id = ? AND s.seat_id = ?), 'SEAT_REFUSED:seat')`,
		[]interface{}{capID, targetSeatID, targetSeatID, targetSeatID, targetSeatID, callID, seatID})
	c.ownSeat = seatID
	a := seatApplied(callID)
	c.bump()
	c.Ops = append(c.Ops, Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'LEFT', removed = 1
	      WHERE call_id = ? AND seat_id = ? AND state = 'joined' AND `+a.SQL,
		append([]interface{}{callID, targetSeatID}, a.Args...)...))
	c.endRule()
	c.close()
	c.unmark()
	return c
}

// GroupCallHeartbeatOps: the seat bound to this cap beats. The answer is the
// call's state, which the device reconciles from. A bound seat no longer joined
// is answered as it stands, and changes nothing.
//
// The beat also applies the reaper's two seat rules to its own call (the same
// statements, `dueSeatOps`): a ringing seat past GroupCallRingSeconds goes
// MISSED, a joined seat silent past GroupCallSilentSeconds goes SILENT, the
// version moves once if any did, and the end rule runs. So the others drop a
// silent party at the first beat after the window, not up to a reaper period
// later; the reaper stays for calls nobody beats. A beat with nothing due moves
// no version.
func GroupCallHeartbeatOps(callID, seatID, capID string, nowS int64) *SeatCommit {
	c := newSeatCommit(callID, capID, nowS, `COALESCE((SELECT CASE
	    WHEN s.bound_cap IS NULL OR s.bound_cap <> ? THEN 'SEAT_REFUSED:seat'
	    WHEN NOT EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = s.call_id AND g.ended_s IS NULL)
	      THEN 'CONFLICT:call_not_live'
	    WHEN s.state <> 'joined' THEN 'OK:unchanged'
	    ELSE '' END
	  FROM group_call_seats s WHERE s.call_id = ? AND s.seat_id = ?), 'SEAT_REFUSED:seat')`,
		[]interface{}{capID, callID, seatID})
	c.ownSeat = seatID
	a := seatApplied(callID)
	c.Ops = append(c.Ops, Exec(`UPDATE group_call_seats SET last_beat_s = ?
	      WHERE call_id = ? AND seat_id = ? AND `+a.SQL,
		append([]interface{}{nowS, callID, seatID}, a.Args...)...))
	// MUTATION: the call filter dropped — one beat reaps every call; the bump
	// unconditional — every beat moves the version and every party reconciles.
	c.Ops = append(c.Ops, dueSeatOps(nowS, GroupCallRingSeconds+GroupCallBeatRingGraceSeconds,
		`call_id = ? AND `+a.SQL, append([]interface{}{callID}, a.Args...))...)
	c.endRule()
	c.close()
	c.unmark()
	return c
}

// dueSeatOps are the seat rules the reaper applies to every live call and a beat
// to its own (`where`, with `args`, names which calls, as a condition on a row of
// group_calls and of group_call_seats alike — both have `call_id`): the
// version of a call with a seat due moves once, then a ringing seat past the
// ring window goes MISSED and a joined seat silent past the silence window goes
// SILENT.
func dueSeatOps(nowS, ringSeconds int64, where string, args []interface{}) []DBOp {
	ringCut := nowS - ringSeconds
	silentCut := nowS - GroupCallSilentSeconds
	with := func(head ...interface{}) []interface{} { return append(head, args...) }
	return []DBOp{
		Exec(`UPDATE group_calls SET version = version + 1
		      WHERE ended_s IS NULL
		        AND EXISTS (SELECT 1 FROM group_call_seats s WHERE s.call_id = group_calls.call_id
		                      AND ((s.state = 'ringing' AND s.invited_s < ?)
		                        OR (s.state = 'joined' AND COALESCE(s.last_beat_s, s.invited_s) < ?)))
		        AND `+where, with(ringCut, silentCut)...),
		Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'MISSED'
		      WHERE state = 'ringing' AND invited_s < ? AND `+where, with(ringCut)...),
		Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'SILENT'
		      WHERE state = 'joined' AND COALESCE(last_beat_s, invited_s) < ? AND `+where, with(silentCut)...),
	}
}

// GroupCallSeatState is one seat in a call's state.
type GroupCallSeatState struct {
	SeatID     string `json:"seat_id"`
	State      string `json:"state"`
	LeftReason string `json:"left_reason,omitempty"`
	JoinSeq    int64  `json:"join_seq"`
	// Removed: the host removed this seat (gone, LEFT). Absent otherwise: a
	// build before it reads the state as it always did.
	Removed bool `json:"removed,omitempty"`
}

// GroupCallState is the answer of every seat op.
type GroupCallState struct {
	CallID    string `json:"call_id"`
	Version   int64  `json:"version"`
	Ended     bool   `json:"ended"`
	EndReason string `json:"end_reason,omitempty"`
	// HostSeatID: the seat that may remove someone; absent for a call with none.
	HostSeatID string               `json:"host_seat_id,omitempty"`
	Seats      []GroupCallSeatState `json:"seats"`
}

// onlyOwnUnlessJoined is the state as a seat that is not joined reads it: the
// call (its id, version, end) and that seat alone. A joined seat reads it all.
// Every client reads its own seat first, and ends or re-binds from it.
// MUTATION: the whole call answered — a former party keeps reading who joins
// and leaves for as long as the call lives.
func (st GroupCallState) onlyOwnUnlessJoined(seatID string) GroupCallState {
	for _, s := range st.Seats {
		if s.SeatID == seatID && s.State == "joined" {
			return st
		}
	}
	own := []GroupCallSeatState{}
	for _, s := range st.Seats {
		if s.SeatID == seatID {
			own = append(own, s)
		}
	}
	st.Seats = own
	return st
}

func rowString(v interface{}) string {
	s, _ := v.(string)
	return s
}

// stateFrom reads the call's state from the commit's reads; false when the
// call has no row.
func (c *SeatCommit) stateFrom(res DBTransactionResult) (GroupCallState, bool) {
	calls := res.At(c.call).Rows
	if len(calls) != 1 {
		return GroupCallState{}, false
	}
	row := calls[0]
	version, _ := rowInt64(row["version"])
	_, ended := rowInt64(row["ended_s"])
	st := GroupCallState{CallID: rowString(row["call_id"]), Version: version, Ended: ended,
		EndReason: rowString(row["end_reason"]), HostSeatID: rowString(row["host_seat_id"]),
		Seats: []GroupCallSeatState{}}
	for _, s := range res.At(c.seats).Rows {
		seq, _ := rowInt64(s["join_seq"])
		removed, _ := rowInt64(s["removed"])
		st.Seats = append(st.Seats, GroupCallSeatState{SeatID: rowString(s["seat_id"]), State: rowString(s["state"]),
			LeftReason: rowString(s["left_reason"]), JoinSeq: seq, Removed: removed == 1})
	}
	return st, true
}

// seatRefusalCodes are the verdicts answered as refusals, with the call's
// state in the details where the caller proved a seat (never for the create's
// own conflicts, which may name another adder's call).
var seatRefusalCodes = map[string]bool{
	"SEAT_REFUSED": true, "SEAT_TAKEN": true, "GROUP_CALL_FULL": true, "CONFLICT": true, "VALIDATION_FAILED": true,
}

// RunSeatCommit sends the commit and answers: the call's state on success
// (and on an 'OK:' verdict), the refusal by name otherwise. `fn` names the
// function in a failure's log line.
func RunSeatCommit(fn string, c *SeatCommit) {
	res, err := DBTransaction(c.Ops)
	if err != nil {
		AckDBError(fn+": step:commit", err)
		return
	}
	rows := res.At(c.verdict).Rows
	if len(rows) != 1 {
		LogError(fn + ": step:verdict unread")
		AckError("STORAGE_ERROR", "the call could not be read; try again", true)
		return
	}
	verdict := rowString(rows[0]["verdict"])
	state, haveState := c.stateFrom(res)
	if verdict == "" || strings.HasPrefix(verdict, "OK:") {
		if !haveState {
			LogError(fn + ": step:state unread")
			AckError("STORAGE_ERROR", "the call could not be read; try again", true)
			return
		}
		// Every answer is read by the seat's state after the commit: a leave or a
		// decline that applied, like one answered as it stands, reads that seat alone.
		// MUTATION: trimmed on an 'OK:' verdict only — a leave reads the whole call once more.
		if c.ownSeat != "" {
			state = state.onlyOwnUnlessJoined(c.ownSeat)
		}
		AckOk(state)
		return
	}
	code, reason, _ := strings.Cut(verdict, ":")
	switch {
	case code == "RATE_LIMITED":
		retry, err := budgetRetryAfter(CallCapBudgetKey(c.CapID), minuteStamp(c.NowS*1000), 1,
			CallCapOpsPerHour, CallCapOpsPerHour)
		if err != nil {
			AckDBError(fn+": step:budget_read", err)
			return
		}
		AckReason("RATE_LIMITED", reason, true, map[string]interface{}{"retry_after": retry})
	case code == "CONFLICT" && reason == "origin_call_escalated":
		var winner string
		if c.winner >= 0 {
			if w := res.At(c.winner).Rows; len(w) == 1 {
				winner = rowString(w[0]["winner"])
			}
		}
		AckReason("CONFLICT", reason, false, map[string]interface{}{"call_id": winner})
	case code == "CONFLICT" && (reason == "call_id_taken" || reason == "call_cap_used"),
		code == "SEAT_REFUSED", code == "VALIDATION_FAILED":
		AckReason(code, reason, false, nil)
	case seatRefusalCodes[code]:
		var extra map[string]interface{}
		if haveState {
			// A refused seat that is not joined (a join of a seat removed or gone, a
			// call ended) reads itself alone, as an answer as it stands does.
			if c.ownSeat != "" {
				state = state.onlyOwnUnlessJoined(c.ownSeat)
			}
			extra = map[string]interface{}{"state": state}
		}
		AckReason(code, reason, false, extra)
	default:
		LogError(fmt.Sprintf("%s: step:verdict unknown (%d characters)", fn, len(verdict)))
		AckError("SERVER_ERROR", "the call's verdict could not be read", false)
	}
}

// rowInt64 reads a whole number a row decoded as any of the JSON shapes.
func rowInt64(v interface{}) (int64, bool) {
	switch n := v.(type) {
	case float64:
		return int64(n), true
	case int64:
		return n, true
	case int:
		return int64(n), true
	case json.Number:
		i, err := n.Int64()
		return i, err == nil
	}
	return 0, false
}

// THE REAPER (group-call-reap, every 30 s): one commit over every call. A
// ringing seat past GroupCallRingSeconds → MISSED; a joined seat silent past
// GroupCallSilentSeconds → SILENT; a call live past GroupCallSweepSeconds →
// SWEPT; then the end rule, and every seat of an ended call closed ENDED. Each
// call it changes has its version bumped first. Ended calls past
// GroupCallKeepEndedSeconds are deleted with their seats, and the call caps'
// budget stamps past their windows go.
//
// GroupCallReapOps is that commit; GroupCallReapReads names its counts.
type GroupCallReapReads struct {
	Missed, Silent, Swept, Ended, Deleted int
}

func GroupCallReapOps(nowS int64) ([]DBOp, GroupCallReapReads) {
	ringCut := nowS - GroupCallRingSeconds
	silentCut := nowS - GroupCallSilentSeconds
	sweepCut := nowS - GroupCallSweepSeconds
	keepCut := nowS - GroupCallKeepEndedSeconds
	minute := minuteStamp(nowS * 1000)
	const live = `EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = group_call_seats.call_id AND g.ended_s IS NULL)`
	var r GroupCallReapReads
	ops := []DBOp{
		Exec(`UPDATE group_calls SET version = version + 1
		      WHERE ended_s IS NULL
		        AND (started_s < ?
		          OR EXISTS (SELECT 1 FROM group_call_seats s WHERE s.call_id = group_calls.call_id
		                      AND ((s.state = 'ringing' AND s.invited_s < ?)
		                        OR (s.state = 'joined' AND COALESCE(s.last_beat_s, s.invited_s) < ?))))`,
			sweepCut, ringCut, silentCut),
	}
	r.Missed = len(ops)
	ops = append(ops, Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'MISSED'
	      WHERE state = 'ringing' AND invited_s < ? AND `+live, ringCut))
	r.Silent = len(ops)
	ops = append(ops, Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'SILENT'
	      WHERE state = 'joined' AND COALESCE(last_beat_s, invited_s) < ? AND `+live, silentCut))
	r.Swept = len(ops)
	ops = append(ops, Exec(`UPDATE group_calls SET ended_s = ?, end_reason = 'SWEPT'
	      WHERE ended_s IS NULL AND started_s < ?`, nowS, sweepCut))
	r.Ended = len(ops)
	ops = append(ops,
		Exec(`UPDATE group_calls SET ended_s = ?, end_reason = `+groupCallEndReasonSQL+` WHERE `+groupCallEndDueSQL, nowS),
		Exec(`UPDATE group_call_seats SET state = 'gone', left_reason = 'ENDED'
		      WHERE state <> 'gone'
		        AND EXISTS (SELECT 1 FROM group_calls g WHERE g.call_id = group_call_seats.call_id AND g.ended_s IS NOT NULL)`),
		Exec(`DELETE FROM group_call_seats
		      WHERE call_id IN (SELECT call_id FROM group_calls WHERE ended_s IS NOT NULL AND ended_s < ?)`, keepCut),
	)
	r.Deleted = len(ops)
	ops = append(ops,
		Exec(`DELETE FROM group_calls WHERE ended_s IS NOT NULL AND ended_s < ?`, keepCut),
		Exec(`DELETE FROM user_lookups
		      WHERE caller_user_id >= 'ccap:' AND caller_user_id < 'ccap;' AND looked_up_at <= ?`,
			minute-userLookupHourMs),
		Exec(`DELETE FROM user_lookups
		      WHERE caller_user_id >= 'ccapmint:' AND caller_user_id < 'ccapmint;' AND looked_up_at <= ?`,
			minute-userLookupDayMs),
	)
	return ops, r
}

// GroupCallReapCounts reads what the reaper's commit did.
func GroupCallReapCounts(res DBTransactionResult, r GroupCallReapReads) map[string]int64 {
	return map[string]int64{
		"missed":  res.At(r.Missed).RowsAffected,
		"silent":  res.At(r.Silent).RowsAffected,
		"swept":   res.At(r.Swept).RowsAffected,
		"ended":   res.At(r.Ended).RowsAffected,
		"deleted": res.At(r.Deleted).RowsAffected,
	}
}

// SeatOpCapID is the cap id of the call-cap socket a seat op came on. false:
// it came with no call cap (a credential or a door socket, which the router
// refuses before), answered SEAT_OP_NEEDS_CAP_SOCKET.
func SeatOpCapID(g *CallCapGrant) (string, bool) {
	if g == nil || GrantCallCapID(*g) == "" {
		AckError("SEAT_OP_NEEDS_CAP_SOCKET", "a group call's seat op is sent on a call-cap socket", false)
		return "", false
	}
	return g.CapID, true
}

// AckUnlessCallCapLasts answers VALIDATION_FAILED `call_cap_expiring` for a
// create or a join on a cap with less than CallCapJoinMinSeconds left at
// `nowS`: the socket it binds must outlive the call.
func AckUnlessCallCapLasts(g CallCapGrant, nowS int64) bool {
	if g.ExpiresAt-nowS < CallCapJoinMinSeconds {
		AckReason("VALIDATION_FAILED", ReasonCallCapExpiring, false, nil)
		return false
	}
	return true
}

// AckUnlessSeatShape answers VALIDATION_FAILED, naming the field, for a call or
// seat id that is not 32 hex characters.
func AckUnlessSeatShape(callID, seatID string) bool {
	switch {
	case !IsHex32(callID):
		AckReason("VALIDATION_FAILED", "call_id", false, nil)
	case !IsHex32(seatID):
		AckReason("VALIDATION_FAILED", "seat_id", false, nil)
	default:
		return true
	}
	return false
}
