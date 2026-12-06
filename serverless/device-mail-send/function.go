// device-mail-send — handler for `device-mail.send`. One opaque pairwise
// envelope to one device of one account, kept until that device takes it
// (migration 0113).
//
// THE KINDS: `session.confirm` — a responder's content-free ratchet
// message carrying its key-confirmation proof, so the initiator stops putting its
// handshake in front of every message — and the four of the encrypted profile: `profile.grant` (a key to a related account's
// device), `profile.want` (a request for one), `profile.keys` (the owner's
// own devices handing each other the root key and the keys held) and
// `profile.changed` (the owner's profile moved: fetch it). The server
// knows the word and nothing else; the envelope is sealed to the recipient
// device's session. The gate for a profile kind is the one every kind passes:
// the sender stands, the recipient stands, and the account may fetch the
// recipient's keys (KeyAccess) — so a grant reaches an account the sender shares
// a group with and nobody else.
//
// THIS MAILBOX IS FOR GROUP CO-MEMBERS WHO ARE NOT CONTACTS, and
// for nothing else: every pairwise payload to a contact or an
// own device travels as a deposit on the delivery plane, decided on the device
// by `planeOf`. The server holds no DM, so KeyAccess is the group relation.
//
// WHO MAY WRITE: a device of the caller's account that stands
// (RequireActiveDevice), to a device that stands of an account the caller may
// fetch keys of — itself, or one it shares a group with (AckIfNoKeyAccess). A confirm, which says the sending device is running, to the
// account's own devices only (below).
//
// BOUNDED: at most `maxPendingPerPair` envelopes from one device wait for one
// device (a change notice and a grant each replace their own earlier one, below). A device has one session with another at a time, and a confirm is
// owed once per handshake; more than a handful waiting is a sender stuck in a
// loop, and the bound keeps it from filling the table.
//
// IDEMPOTENT on `mail_id`, which the sender's outbox row chooses: a retry of
// a send that landed writes nothing and answers delivered.
//
//	Request:  { sender_device_id, mail_id, recipient_user_id, recipient_device_id, kind, envelope }
//	Response: { mail_id, deduped? }
package main

import oh "anchat/serverless/oramahost"

const (
	maxPendingPerPair = 8
	// DERIVED, not chosen (scripts/wire-sizes-codegen.mjs, facts in
	// src/data/crypto/v2/wireSizes.json): the largest envelope this mailbox
	// carries, counted as the base64 text it arrives as.
	//
	//   ratchet message = 5 framing + 2438 sealed header + (2048 control + 16 AEAD) = 4507
	//   confirm  front  = 5 framing + 72 sealed proof                                = 77
	//   handshake front = 5 framing + 5019 sealed handshake                          = 5024
	//   largest         = handshake front + ratchet message                          = 9531
	//   base64          = 4 * ceil(9531 / 3)                                         = 12708
	//
	// A control plaintext is padded to ONE size (the cipher suite's control
	// size, sealedLayer.ts), so an envelope is never larger than this; a
	// payload that outgrew the control size is refused when it is sealed
	// (sealLabelled), not here. The pieces are pinned against real envelopes by
	// tests/specs/direct-message-v2.test.ts ("the sizes the limits are derived
	// from") and this line by tests/specs/fanout-bounds.test.ts.
	maxEnvelopeBytes = oh.MaxControlEnvelopeBase64
)

// The kinds a device may send. Anything else is refused: a mailbox that takes
// any word is a channel nobody designed.
var kinds = map[string]bool{
	"session.confirm": true,
	"profile.grant":   true,
	"profile.want":    true,
	"profile.keys":    true,
	"profile.changed": true,
}

type request struct {
	SenderDeviceID    string `json:"sender_device_id"`
	MailID            string `json:"mail_id"`
	RecipientUserID   string `json:"recipient_user_id"`
	RecipientDeviceID string `json:"recipient_device_id"`
	Kind              string `json:"kind"`
	Envelope          string `json:"envelope"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.SenderDeviceID == "" || req.MailID == "" || req.RecipientUserID == "" ||
		req.RecipientDeviceID == "" || req.Envelope == "" {
		oh.AckError("VALIDATION_FAILED",
			"sender_device_id, mail_id, recipient_user_id, recipient_device_id and envelope required", false)
		return
	}
	if !kinds[req.Kind] {
		oh.AckError("VALIDATION_FAILED", "unknown kind", false)
		return
	}
	if len(req.Envelope) > maxEnvelopeBytes {
		oh.AckError("VALIDATION_FAILED", "envelope too large", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if !oh.RequireActiveDevice(caller, req.SenderDeviceID) {
		return
	}
	if req.RecipientUserID == caller && req.RecipientDeviceID == req.SenderDeviceID {
		oh.AckError("VALIDATION_FAILED", "a device does not mail itself", false)
		return
	}
	if req.RecipientUserID != caller && oh.AckIfNoKeyAccess(caller, req.RecipientUserID) {
		return
	}
	// `profile.keys` is between the owner's OWN devices only: it carries the root
	// key, which no other account may ever hold.
	if req.Kind == "profile.keys" && req.RecipientUserID != caller {
		oh.AckError("VALIDATION_FAILED", "profile.keys goes to the sender's own devices", false)
		return
	}
	// `profile.changed` tells a contact's device to fetch; this account's own devices
	// hear of a sibling's publish on the own topic (`profile.updated`).
	if req.Kind == "profile.changed" && req.RecipientUserID == caller {
		oh.AckError("VALIDATION_FAILED", "profile.changed goes to another account's devices", false)
		return
	}
	// A CONFIRM SAYS "THIS DEVICE IS RUNNING". It goes out
	// the moment the responder's device opens a handshake, without the user
	// doing anything — so it travels only where presence already does. Here
	// that is this account's own devices alone: presence between contacts is
	// read on a door and a contact's confirm is a
	// deposit, and a member of a shared group never saw presence — so no
	// confirm to another account goes through this mailbox, whatever the
	// relation, and none is read.
	if req.Kind == "session.confirm" && req.RecipientUserID != caller {
		oh.AckReason("AUTH_FORBIDDEN", "presence_not_shared", false, nil)
		return
	}
	// A CHANGE NOTICE IS MAIL NOBODY ASKED FOR: sent because the
	// owner published, not because the recipient did anything. The client sends none
	// while incognito; the server refuses one the same way it refuses a confirm, and
	// for good — Ghost Trail on is not a state a retry outlives.
	if req.Kind == "profile.changed" {
		incognito, ok := callerIncognito(caller)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read this account", true)
			return
		}
		if incognito {
			oh.AckReason("AUTH_FORBIDDEN", "presence_not_shared", false, nil)
			return
		}
	}
	// The recipient must stand: mail to a device that was removed, or never
	// was, would wait for nobody. Final, so the outbox row ends rather than
	// retries: the session it confirmed is with a device that is gone.
	standing, ok := oh.DeviceStanding(req.RecipientUserID, req.RecipientDeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the recipient device", true)
		return
	}
	if standing != "registered" {
		oh.AckError("NOT_FOUND", "the recipient device does not stand", false)
		return
	}

	// One commit: the bound and the write together, so two concurrent sends
	// cannot both pass it. The INSERT is conditional on the count; a mail id
	// already stored writes nothing (a retry).
	//
	// A CHANGE NOTICE REPLACES THE ONE WAITING: it says only
	// "fetch, my profile moved", so an earlier notice from the same device to the
	// same device that is still here says nothing the new one does not. It is
	// deleted in the same commit, before the bound is counted: a pair never holds
	// more than one notice, and notices never fill the bound a grant needs. The
	// sender's outbox sends its notices to one device in order (outboxOrder.ts), so
	// the one that arrives last is the newest. A retry of the same mail keeps itself.
	//
	// A GRANT REPLACES THE GRANTS WAITING THE SAME WAY: a block
	// rotates the profile key and re-grants every holding device, so five blocks and
	// unblocks in a minute queued five grants per device, and the ninth was refused
	// RATE_LIMITED for good measure. A grant gives the key of one epoch; one from the
	// same device to the same device that is still waiting gives an epoch the newer
	// one has replaced, and the recipient wants the newest. Dropping an older ratchet
	// message from the mailbox is safe: the recipient reads the newer one with the
	// older's number skipped, deriving and keeping that message key (bounded and aged,
	// ratchetChain.ts advanceChain, MAX_SKIP_JUMP), and until the responder's proof is
	// settled every message carries its handshake or proof in front (directEnvelope.ts),
	// so no later message depends on an earlier one being read first. Only `profile.grant`
	// replaces: a want, a key bundle and a confirm each say something the next does not,
	// and the outbox sends the grants to one device in order (outboxOrder.ts), so the one
	// that arrives last is the newest.
	var ops []oh.DBOp
	if req.Kind == "profile.changed" || req.Kind == "profile.grant" {
		ops = append(ops, oh.Exec(`DELETE FROM device_mail
		          WHERE kind = ? AND sender_user_id = ? AND sender_device_id = ?
		            AND recipient_device_id = ? AND mail_id <> ?`,
			req.Kind, caller, req.SenderDeviceID, req.RecipientDeviceID, req.MailID))
	}
	ops = append(ops,
		oh.Exec(`INSERT INTO device_mail
		           (mail_id, recipient_user_id, recipient_device_id, sender_user_id,
		            sender_device_id, kind, envelope, created_at)
		         SELECT ?, ?, ?, ?, ?, ?, ?, (unixepoch('now') * 1000)
		          WHERE (SELECT COUNT(*) FROM device_mail
		                  WHERE sender_device_id = ? AND recipient_device_id = ?) < ?
		         ON CONFLICT(mail_id) DO NOTHING`,
			req.MailID, req.RecipientUserID, req.RecipientDeviceID, caller,
			req.SenderDeviceID, req.Kind, req.Envelope,
			req.SenderDeviceID, req.RecipientDeviceID, maxPendingPerPair),
		oh.Query(`SELECT sender_user_id FROM device_mail WHERE mail_id = ?`, req.MailID),
	)
	res, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("could not store the mail", err)
		return
	}
	if len(res.Results) != len(ops) {
		oh.AckError("STORAGE_ERROR", "unexpected transaction result", true)
		return
	}
	// The write and its read are the last two statements, whatever came before them.
	inserted, readBack := res.Results[len(ops)-2], res.Results[len(ops)-1]
	held := readBack.Rows
	if len(held) == 0 {
		// Not written, and not there: the bound refused it.
		// Named, so the sender's outbox tells the recipient's full mailbox from the gateway's own
		// rate limit: it waits for the recipient to take its mail and spends no attempt.
		oh.AckReason("RATE_LIMITED", "recipient_mailbox_full", true, nil)
		return
	}
	if owner, _ := held[0]["sender_user_id"].(string); owner != caller {
		// The id is another account's: never overwritten, never confirmed as ours.
		oh.AckError("CONFLICT", "mail id in use", false)
		return
	}
	deduped := inserted.RowsAffected == 0

	// Ids only, on the recipient's account topic: its devices fetch their own
	// mail. Ephemeral — every connect fetches too, so a lost wake costs a
	// delay, never the mail.
	if !deduped && !oh.PubSubPublishEvent(
		"user/"+req.RecipientUserID+"/account",
		map[string]interface{}{"type": "device-mail.new", "device_id": req.RecipientDeviceID},
	) {
		oh.LogInfo("device_mail.wake_lost mail_id=" + req.MailID)
	}
	out := map[string]interface{}{"mail_id": req.MailID}
	if deduped {
		out["deduped"] = true
	}
	oh.AckOk(out)
}

// The caller's Ghost Trail, the server's copy in the owner's settings; an account with no settings row has never turned it on.
func callerIncognito(caller string) (bool, bool) {
	var me []struct {
		Incognito int `json:"ghost_trail_enabled"`
	}
	if !oh.DBQueryInto(`SELECT COALESCE(
	         (SELECT ghost_trail_enabled FROM user_settings WHERE user_id = ?), 0) AS ghost_trail_enabled`,
		[]interface{}{caller}, &me) {
		return false, false
	}
	if len(me) != 1 {
		return false, false
	}
	return me[0].Incognito != 0, true
}
