package oramahost

// A FETCH THAT LEAVES A POOL LOW WAKES THE DEVICE.
//
// The server spends a one-time prekey at the fetch, so the only place that
// knows a device's pool just fell below its low-water mark is the fetch itself.
// The device finds out by counting (`prekeys-count`) when its app connects,
// comes forward or uses a key — all events of a RUNNING app — so a pool drained
// while the app was closed waited for the next launch. The fetch therefore owes
// the device ONE wake, in its own commit, and the wake is sent after it:
//
//   - LIVE, on the device's account topic as an ephemeral frame (the shape
//     `device-mail.new` has), for an app that is connected;
//   - a SILENT PUSH, through the `prekeys:low` trigger topic and
//     `prekey-low-push-handler`, for one that is not.
//
// Both ride `fanout_owed` like every wake a commit owes:
// written in the fetch's commit, claimed once by deleting the row, sent by the
// fetch, by a later run of it or by fanout-sweep. A fetch that crashed after its
// commit still wakes the device.
//
// ONE WAKE, NOT ONE PER FETCH. Every contact that writes to a device with a low
// pool fetches from it; a wake for each would be a storm at the phone of the
// person written to most. `prekey_low_wake` (migration 0161) is the note that
// the device was woken. It is written in the same commit as the wake it stands
// for, and removed by the publish that leaves both pools at or above their
// marks — so the wake is owed again only after a refill and a new fall.
//
// THE MARK IS THE CLIENT'S, to the digit, and the comparison is strict: a pool
// is low when its count is BELOW the mark (`needsReplenish`: remaining < mark).
// Wake at the mark itself and the device finds a count it does not refill, the
// note stands, and the pool drains from there with no wake. The numbers come
// from one file (prekeyPools.json) through prekeypools_gen.go.

const (
	// PrekeysLowTopic is the push-trigger topic prekey-low-push-handler is
	// subscribed to. Nothing is appended to it and no seq is taken: no device
	// reads it from an events log (OwePushTrigger's reasoning).
	PrekeysLowTopic = "prekeys:low"
	// PrekeysLowEvent is the type of the live frame on the device's account
	// topic and of the trigger's wake.
	PrekeysLowEvent = "prekeys.low"
	// PrekeysLowPushType is `data.type` of the silent push. Snake case like the
	// other push types the client routes on (`group_invitation`, `security_alert`).
	PrekeysLowPushType = "prekeys_low"
)

// PrekeyLowWater is the low-water mark of a pool. The pool was validated by the
// caller, so an unknown one is this code's fault and panics (tests meet it,
// never a client).
func PrekeyLowWater(pool string) int {
	switch pool {
	case "msg":
		return PrekeyLowWaterMsg
	case "call":
		return PrekeyLowWaterCall
	}
	panic("PrekeyLowWater: unknown pool " + pool)
}

// prekeyLowCond holds where a wake is due: the pool is below its mark as the
// commit leaves it, and the device has not been woken since it was last filled.
// Arguments: user, device, pool, mark, user, device.
const prekeyLowCond = `(SELECT COUNT(*) FROM user_one_time_prekeys
	 WHERE user_id = ? AND device_id = ? AND pool = ? AND used = 0) < ?
	AND NOT EXISTS (SELECT 1 FROM prekey_low_wake WHERE user_id = ? AND device_id = ?)`

// PrekeyLowOweSQL owes a wake: one `fanout_owed` row, a publish to `topic` of
// `data` as it is. Arguments: change key, topic, event type, data, the change
// key twice more (the carried count, owedCarry), then the condition's. A wake
// already owed under the same key and topic (a sweep that has not sent it yet)
// is left alone: it will be sent. A wake owed AGAIN after a refill, while the
// last is still unsent under the same key, takes that change's count and wait
// like every writer of an owed row (owedCarry).
const PrekeyLowOweSQL = `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, ` + owedCarryCols + `)
 SELECT ?, '', ?, 'publish', ?, ?, '{}', (unixepoch('now') * 1000), ` + owedCarry + `
  WHERE ` + prekeyLowCond + `
 ON CONFLICT(change_key, part, topic) DO NOTHING`

// PrekeyLowMarkSQL notes that the device was woken, where a wake was due.
// Arguments: user, device, then the condition's.
const PrekeyLowMarkSQL = `INSERT INTO prekey_low_wake (user_id, device_id, woken_at)
 SELECT ?, ?, (unixepoch('now') * 1000)
  WHERE ` + prekeyLowCond + `
 ON CONFLICT(user_id, device_id) DO NOTHING`

// PrekeyLowClearSQL forgets the note once the device's pools are filled: every
// pool at or above its mark, which is the state its look leaves them in.
// Arguments: user, device, then user, device, mark for each of msg and call.
const PrekeyLowClearSQL = `DELETE FROM prekey_low_wake
 WHERE user_id = ? AND device_id = ?
   AND (SELECT COUNT(*) FROM user_one_time_prekeys
         WHERE user_id = ? AND device_id = ? AND pool = 'msg' AND used = 0) >= ?
   AND (SELECT COUNT(*) FROM user_one_time_prekeys
         WHERE user_id = ? AND device_id = ? AND pool = 'call' AND used = 0) >= ?`

// PrekeyLowMarkedSQL reads whether the device has been woken: the cheap look
// before a write that would change nothing. Arguments: user, device.
const PrekeyLowMarkedSQL = `SELECT 1 AS woken FROM prekey_low_wake WHERE user_id = ? AND device_id = ?`

// PrekeyLowChangeKey names the change a device's wake is owed under. One key a
// device: the wake is one, and `fanout_owed` keeps one row per (key, topic).
func PrekeyLowChangeKey(userID, deviceID string) string {
	return "prekeys-low:" + userID + ":" + deviceID
}

// PrekeyLowAccountTopic is the topic the live frame goes to.
func PrekeyLowAccountTopic(userID string) string { return "user/" + userID + "/account" }

// PrekeyLowWakeOps are the statements a commit that leaves `pool` of the device
// at its count adds to owe the device its wake: the live frame, the push
// trigger, and the note — each only where the wake is due, so a commit that
// leaves the pool high, or the device already woken, writes nothing. The two
// owed rows come first and the note last, because the owed rows' condition
// reads the note before it is written: PrekeyLowOwed reads the first two.
func PrekeyLowWakeOps(userID, deviceID, pool string) []DBOp {
	live := WrapEvent(PrekeyLowAccountTopic(userID), map[string]interface{}{
		"type":      PrekeysLowEvent,
		"device_id": deviceID,
	})
	// The shape every trigger handler reads (OwePushTrigger's), without a seq of
	// its own and without a time: this handler needs neither.
	trigger := WrapEvent(PrekeysLowTopic, map[string]interface{}{
		"topic": PrekeysLowTopic,
		"seq":   0,
		"type":  PrekeysLowEvent,
		"ids":   map[string]string{"user_id": userID, "device_id": deviceID},
	})
	key := PrekeyLowChangeKey(userID, deviceID)
	mark := PrekeyLowWater(pool)
	return []DBOp{
		Exec(PrekeyLowOweSQL, key, PrekeyLowAccountTopic(userID), PrekeysLowEvent, string(live), key, key,
			userID, deviceID, pool, mark, userID, deviceID),
		Exec(PrekeyLowOweSQL, key, PrekeysLowTopic, PrekeysLowEvent, string(trigger), key, key,
			userID, deviceID, pool, mark, userID, deviceID),
		Exec(PrekeyLowMarkSQL, userID, deviceID,
			userID, deviceID, pool, mark, userID, deviceID),
	}
}

// PrekeyLowClearOp forgets the device's note where both its pools are filled.
func PrekeyLowClearOp(userID, deviceID string) DBOp {
	return Exec(PrekeyLowClearSQL, userID, deviceID,
		userID, deviceID, PrekeyLowWaterMsg,
		userID, deviceID, PrekeyLowWaterCall)
}

// PrekeyLowOwed reports whether a commit's statements at `first` and the one
// after (the two owed rows of PrekeyLowWakeOps) wrote a wake.
func PrekeyLowOwed(result DBTransactionResult, first int) bool {
	return result.At(first).RowsAffected > 0 || result.At(first+1).RowsAffected > 0
}

// PrekeyLowMarked reports whether the device has been woken and not refilled.
// ok is false when the database could not be asked: the caller does not know,
// and says so rather than taking it for "not woken" or "woken".
func PrekeyLowMarked(userID, deviceID string) (marked, ok bool) {
	var rows []struct {
		Woken int `json:"woken"`
	}
	if !DBQueryInto(PrekeyLowMarkedSQL, []interface{}{userID, deviceID}, &rows) {
		return false, false
	}
	return len(rows) > 0, true
}

// SendPrekeyLowWake sends the wake a commit owed. A failure is said and never
// returned: the fetch that owed it has already spent the key it answers with,
// and failing the fetch would make its caller fetch again and spend another. What
// was not sent stays owed, and fanout-sweep sends it.
func SendPrekeyLowWake(userID, deviceID string) {
	if err := DrainOwed(PrekeyLowChangeKey(userID, deviceID)); err != nil {
		LogError("prekeys.low_wake_not_sent user=" + userID + " device=" + deviceID +
			"; it stays owed for fanout-sweep: " + err.Error())
		return
	}
	LogInfo("prekeys.low_wake_sent user=" + userID + " device=" + deviceID)
}
