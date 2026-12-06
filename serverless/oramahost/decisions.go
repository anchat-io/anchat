package oramahost

import "encoding/json"

// AN OVERWRITING WRITE IS TAKEN ONLY FROM A DECIDER THAT KNEW THE LAST
// DECISION (migration 0164).
//
// A mute, a pin, a setting, a group's name, a member's role, a reaction: the
// last write the server applies is the value. The outbox sends one device's
// writes of a value in the order they were made; across two devices of one
// account (or two admins of a group) they applied in ARRIVAL order, so a
// device that was offline put back an earlier decision over a later one — B
// muted offline, A unmuted, B came online, and the chat was muted on both.
//
// Not by a clock: the times are the clients', and a later one does
// not say the decision knew of the other. A write carries `base_seq`, how far
// its device had read the write's HOME topic when the user decided — fixed
// when it was queued (the outbox stamps it, outboxVersion.ts). Every decision
// the server accepts is an event on that topic, so its seq is a position the
// device had applied or had not. The rule, the same as the privacy exceptions'
// (migration 0148):
//
//   - a write is refused, for good and by name (CONFLICT `stale_write`), when
//     a value it sets was last decided by ANOTHER decider at a seq above its
//     base_seq;
//   - a decider's own decisions are never held against it: its outbox sends
//     a value's writes in the order they were made, and the next is sent only
//     once the one before is settled, so a second toggle made before
//     the first landed — its base below the first's new seq — is the same
//     decider's next word, never a stale one;
//   - every applied write records itself as the last decision on each value
//     it sets, at its home seq. The record survives the value: an unmute
//     deletes the mute row and keeps the decision.
//
// A decider is the account and the device its session is bound to — the
// gateway's `did`, which the client cannot state (CallerDeviceID). Both,
// because two accounts on one phone may share one hardware key.
//
// The check is the commit's own guard, read once as the commit starts (never
// a read before it): a decision that lands between this function's reads and
// its commit refuses the write the same way. A refused write changes nothing
// and announces nothing; its refusal names the home topic and the seq the
// value now stands at, so the client converges to the server's value by
// reading that topic — never by sending again. A write whose newer event
// would not carry everything it overwrote (a sparse profile change), or that
// its device may already have applied with its own value laid over it (a
// group's edit, ConversationRepository.reapplyPendingUpdates), sends the value
// back in its refusal (RefusalRestoring, RefusalOrRestoring).

// StaleWrite is the refusal's reason: a decision made without knowing the
// last one on a value it sets.
const StaleWrite = "stale_write"

// Decision is one overwriting write's claim on the values it sets.
type Decision struct {
	// Topic is the write's home: the axis of Base and of every recorded seq.
	Topic string
	// Kind names what the values are ('mute', 'settings', 'member-role'): a
	// name the function chooses, never the client.
	Kind string
	// Entity is which one ('' for the home's own row, as an account's settings).
	Entity string
	// Fields are the columns the write sets within the entity; [""] for a
	// value with one. In a fixed order, so the commit is the same on every run.
	Fields []string
	// Base is how far the deciding device had read Topic when the user decided.
	Base uint64

	user   string
	device string
}

// Restore is a value sent back with a stale write's refusal, built by the
// commit that refused it: `JSON` over the aliases of `From` ("FROM … WHERE …",
// one row; its args `Args`), applied by the client as an event `Type`.
type Restore struct {
	Type string
	JSON string
	From string
	Args []interface{}
}

// Decide opens the decision of a write `caller` sends with `base` (the
// request's `base_seq`) on the values `fields` of (`kind`, `entity`) on its
// home `topic`. It acks and returns false when the request carries no
// base_seq (a write that cannot say what it knew cannot be judged) or the
// session names no device (none to tell this decider from another). Call it
// after BeginWrite: a write that landed and is sent again is answered from
// its record, never judged again.
func Decide(caller, topic, kind, entity string, fields []string, base *uint64) (Decision, bool) {
	if base == nil {
		AckReason("VALIDATION_FAILED", "base_seq_required", false, nil)
		return Decision{}, false
	}
	device := CallerDeviceID()
	if device == "" {
		AckError("DEVICE_SESSION_REQUIRED", DeviceSessionRequiredMessage, false)
		return Decision{}, false
	}
	if len(fields) == 0 {
		fields = []string{""}
	}
	return Decision{Topic: topic, Kind: kind, Entity: entity, Fields: fields, Base: *base,
		user: caller, device: device}, true
}

func (d Decision) fieldsJSON() string {
	body, _ := json.Marshal(d.Fields)
	return string(body)
}

// staleSQL holds when a value the write sets was last decided by another
// decider above its base. Its args: staleArgs.
const staleSQL = `EXISTS (SELECT 1 FROM state_decisions
                   WHERE topic = ? AND kind = ? AND entity = ?
                     AND field IN (SELECT value FROM json_each(?))
                     AND server_seq > ? AND NOT (user_id = ? AND device = ?))`

func (d Decision) staleArgs() []interface{} {
	return []interface{}{d.Topic, d.Kind, d.Entity, d.fieldsJSON(), d.Base, d.user, d.device}
}

// Guard is the write's guard when it has no other: it knew every last
// decision on the values it sets.
func (d Decision) Guard() Cond {
	return Cond{SQL: `NOT ` + staleSQL, Args: d.staleArgs()}
}

// Within is `other`, the write's own guard, and Guard both.
func (d Decision) Within(other Cond) Cond {
	return Cond{SQL: `(` + other.SQL + `) AND NOT ` + staleSQL, Args: append(append([]interface{}{}, other.Args...), d.staleArgs()...)}
}

// staleRefusalSQL is the stored refusal of a stale write: CONFLICT
// `stale_write`, naming the home topic, the write's base and the seq the value
// now stands at (the last decision of another decider), and — restoring —
// the value. Its args: refusalArgs.
const staleRefusalSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT', 'message', 'stale_write', 'retryable', json('false'),
	'details', json_object('reason', 'stale_write', 'topic', ?, 'base_seq', ?,
	  'server_seq', (SELECT MAX(server_seq) FROM state_decisions
	                  WHERE topic = ? AND kind = ? AND entity = ?
	                    AND field IN (SELECT value FROM json_each(?))
	                    AND NOT (user_id = ? AND device = ?)),
	  'restore', CASE WHEN ? = '' THEN NULL
	                  ELSE json_object('type', ?, 'data', json(`

const staleRefusalTail = `)) END)))`

// refusal is the stale refusal's expression and args — with `r` (Type "" for
// none) selected apart, so its FROM cannot reach the rest. A value handed in,
// never a field set on the Decision: the server SQL lint reads what a call is
// given, not what was written into a struct after it was made.
func (d Decision) refusal(r Restore) (string, []interface{}) {
	args := []interface{}{d.Topic, d.Base, d.Topic, d.Kind, d.Entity, d.fieldsJSON(), d.user, d.device}
	if r.Type == "" {
		return staleRefusalSQL + `NULL` + staleRefusalTail, append(args, "", "")
	}
	args = append(args, r.Type, r.Type)
	args = append(args, r.Args...)
	return staleRefusalSQL + `(SELECT ` + r.JSON + ` ` + r.From + `)` + staleRefusalTail, args
}

// Refusal is the answer of a write whose only guard is Guard.
func (d Decision) Refusal() Answer {
	sql, args := d.refusal(Restore{})
	return RefusedFrom(sql, args...)
}

// RefusalRestoring is Refusal sending back the value `r` as the server holds
// it, for a write whose newer events would not carry everything it overwrote.
func (d Decision) RefusalRestoring(r Restore) Answer {
	sql, args := d.refusal(r)
	return RefusedFrom(sql, args...)
}

// RefusalOr is the answer of a write guarded Within(other): `refused` when
// `other` did not hold, the stale refusal when it did. A write refused for a
// fact of its own (a message deleted, a room gone) is told that fact first.
func (d Decision) RefusalOr(other Cond, refused Answer) Answer {
	return d.RefusalOrRestoring(other, refused, Restore{})
}

// RefusalOrRestoring is RefusalOr whose stale refusal sends back the value
// `r` as the server holds it (RefusalRestoring), for a write guarded
// Within(other) whose device may have laid its own value over the newer event
// before the refusal reached it (seen on a phone: a group's
// rename sent offline, another admin's rename applied on the phone first and
// the pending one put back over it, then refused — and the phone showed its
// refused name for good). Only the stale branch restores: a refusal for the
// write's own fact is told as `refused` says.
func (d Decision) RefusalOrRestoring(other Cond, refused Answer, r Restore) Answer {
	stale, staleArgs := d.refusal(r)
	otherSQL, otherArgs := refusalExpr(refused)
	args := append(append([]interface{}{}, other.Args...), staleArgs...)
	args = append(args, otherArgs...)
	return RefusedFrom(`CASE WHEN (`+other.SQL+`) THEN `+stale+` ELSE `+otherSQL+` END`, args...)
}

// Record is the statement that keeps this write as the last decision on each
// value it sets — by this decider, at the home seq its commit allocated —
// only where the write applied.
func (d Decision) Record(w ClientWrite) DBOp {
	applied := w.Applied()
	args := []interface{}{d.Topic, d.Kind, d.Entity, d.user, d.device, d.Topic, d.fieldsJSON()}
	return Exec(
		`INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
		 SELECT ?, ?, ?, f.value, ?, ?, `+SeqRefSQL()+`
		   FROM json_each(?) f
		  WHERE `+applied.SQL+`
		 ON CONFLICT(topic, kind, entity, field) DO UPDATE SET
		   user_id = excluded.user_id,
		   device = excluded.device,
		   server_seq = excluded.server_seq`,
		append(args, applied.Args...)...,
	)
}

// EndUserDecisionsOps ends every decision an account made (account-vanish):
// rows naming a decider no longer there.
func EndUserDecisionsOps(userID string) []DBOp {
	return []DBOp{Exec(`DELETE FROM state_decisions WHERE user_id = ?`, userID)}
}
