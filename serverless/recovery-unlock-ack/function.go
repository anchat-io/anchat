// recovery-unlock-ack — handler for `recovery.unlock-ack`.
//
// A device of the account has shown the owner the wrong-recovery-words warning
// (`recovery.unlock_failed`, recovery-unlock) and the owner dismissed it. The
// dismissal is the ACCOUNT's, not the phone's: it is an event on the account
// topic, `recovery.unlock_acknowledged { through_seq }`, so every device —
// the ones open now and the one approved tomorrow, which reads the topic from
// seq 0 and meets the old failure first — ends up knowing the owner has seen
// every failure up to that seq.
//
// A failure is told apart from a failure the owner has seen by its seq on the
// account topic, which only the server allocates; no clock says it. The
// client shows the warning while its newest failure's seq is above the highest
// seq acknowledged, so `through_seq` is a high-water mark and applying an
// older acknowledgement after a newer one changes nothing (a max-merge: that is
// why the op needs no place in the router's ordered list).
//
// The seq must be one the topic has reached. Acknowledging a seq that does not
// exist yet would silence the failures that are numbered after it, which the
// owner has not seen.
//
// WHO: a device of the account that stands (`RequireActiveDevice`), the one
// the session is bound to. A device the account has not admitted yet — a
// pending approval or recovery — is refused: it is not the owner's to speak
// for the owner.
//
// ONE COMMIT through the client-write builder: the
// event and the record of the request, the request key being the outbox row's
// nonce, so a send repeated after a lost answer is answered as the first was
// and writes no second event.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	// The outbox row's idempotency key, which the flusher puts in the body.
	Nonce string `json:"nonce"`
	// A pointer: absent is not zero.
	ThroughSeq *int64 `json:"through_seq"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ThroughSeq == nil || *req.ThroughSeq <= 0 {
		oh.AckReason("VALIDATION_FAILED", "through_seq_must_be_a_positive_integer", false, nil)
		return
	}
	through := *req.ThroughSeq

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before the gates: an
	// acknowledgement that landed and is sent again is answered as it was.
	w, done := oh.BeginWrite("recovery.unlock-ack", caller, req.Nonce, req)
	if done {
		return
	}

	// The device the session is bound to, and whether it stands. A session
	// bound to no device names none.
	device, ok := oh.SessionDeviceOf(caller, "")
	if !ok {
		oh.AckError("STORAGE_ERROR", "device standing lookup failed", true)
		return
	}
	if device == "" {
		oh.AckError("DEVICE_SESSION_REQUIRED", oh.DeviceSessionRequiredMessage, false)
		return
	}
	if !oh.RequireActiveDevice(caller, device) {
		return
	}

	// The topic's tip: the last seq the account topic has been given. It only
	// grows, so a seq at or below it now is below it at the commit.
	home := oh.AccountTopic(caller)
	var tips []struct {
		Tip int64 `json:"next_seq"`
	}
	if !oh.DBQueryInto(`SELECT next_seq FROM event_seq WHERE topic = ?`, []interface{}{home}, &tips) {
		oh.AckError("STORAGE_ERROR", "could not read the account topic's seq", true)
		return
	}
	// A topic with no row has no event: no seq is below its tip.
	var tip int64
	if len(tips) > 0 {
		tip = tips[0].Tip
	}
	if through > tip {
		oh.AckReason("VALIDATION_FAILED", "through_seq_beyond_the_account_topic", false,
			map[string]interface{}{"tip": tip})
		return
	}

	w.Commit(oh.Write{
		Home: home,
		Event: w.Event(home, "recovery.unlock_acknowledged", map[string]interface{}{
			"through_seq": through,
		}, map[string]string{}, 0),
	}, oh.Done(map[string]interface{}{"through_seq": through}), oh.Unguarded())
}
