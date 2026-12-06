// mailbox-relay — handler for the `mailbox.relay` op.
//
// A 1:1 call rings as a deposit (mailbox-deposit, `ring`); every later frame
// of it — the answer, late ICE candidates, a renegotiation, the end — goes
// through the OTHER party's contact door as a relay: a sealed blob (deposit
// wire v2, a call-domain kind) for one of that account's mailboxes, checked
// like a deposit and never stored. It is published on the door's account's own
// mailbox topic (`user/<owner>/mailbox`, a wake of type `relay` naming the
// mailbox and carrying the blob), which only that account's sockets hear; the
// device whose mailbox it names opens it, the account's other devices drop it.
// No device connected: nobody hears it, and it is gone. The answer is
// `{relayed: true}` whether or not anyone listens: the sender learns nothing
// of the recipient's devices.
//
// Like a deposit, it is PUBLIC and reachable only through the router, from a
// door socket, which carries no account: the server learns "a frame came
// through door D for mailbox M at minute T" — one account's door and the same
// account's mailbox — never the pair.
//
// THE ORDER, each refusal by name:
//
//  1. no `__cap` → DEPOSIT_NEEDS_CAP_SOCKET (the router refuses it on a
//     credential socket; this is the same line, held again);
//  2. shapes, then the framing the server can check of a sealed blob
//     (oh.AckUnlessDepositFramed: size class, version, suite), and size class 1
//     only (DEPOSIT_MALFORMED `relay_size_class`: a call frame after the ring
//     is an answer, ICE or an end, never more);
//  3. the door (oh.JudgeDoor): DOOR_CLOSED (one name), ACCOUNT_VANISHED;
//  4. a `contact` door only (RING_NEEDS_CONTACT: a call is between contacts),
//     and a RING-ABLE one (`rings = 1`; CALL_DECLINED_BY_RECIPIENT otherwise):
//     only a person who may call this account may send it a
//     call's frames. A door handed to a co-member, or to a person whose calls
//     are blocked, is silent, so it can no longer spend the mailbox's hourly
//     relay counter for the contacts who may. An answer goes back through the
//     CALLER's door, which the caller raised when it handed the callee its ring
//     key; a frame of a group call goes through the pair's doors, every party
//     being an active contact of every other;
//  5. the mailbox belongs to the door's account (MAILBOX_NOT_BEHIND_DOOR);
//  6. the mailbox's relay counter (RATE_LIMITED `relay_budget`,
//     `retry_after`; oh.AckRelayCounted): ONE row per mailbox, the hour and
//     its count — no stamp per door or per frame. The router
//     holds a door socket to RelaysPerSocketPerMinute in its own memory.
//
// The mailbox's calls off is NOT read: it stops a ring, and an answer to one's
// own call, or its end, must pass.
//
// Nothing is kept but the mailbox's hourly count. LOGGING: a success logs
// nothing; a failure the function and the step. No door, mailbox, capability
// or relay id, and never the blob.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	MailboxID string        `json:"mailbox_id"`
	RelayID   string        `json:"relay_id"`
	Blob      string        `json:"blob"`
	Cap       *oh.DoorGrant `json:"__cap"`
}

// mailboxOwnerSQL: whose mailbox it is.
const mailboxOwnerSQL = `SELECT user_id FROM mailboxes WHERE mailbox_id = ?`

// doorRingsSQL: the door's ring flag.
const doorRingsSQL = `SELECT rings FROM mailbox_doors WHERE door_id = ?`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	// 1. Only a door socket relays.
	if req.Cap == nil {
		oh.AckError("DEPOSIT_NEEDS_CAP_SOCKET", "a relay is sent on a door socket", false)
		return
	}
	doorID := oh.GrantDoorID(*req.Cap)
	if doorID == "" {
		oh.AckDoorClosed()
		return
	}
	// 2. Shapes and framing.
	if !oh.IsHex32(req.MailboxID) {
		oh.AckReason("VALIDATION_FAILED", "mailbox_id", false, nil)
		return
	}
	if !oh.IsHex32(req.RelayID) {
		oh.AckReason("VALIDATION_FAILED", "relay_id", false, nil)
		return
	}
	_, k, ok := oh.AckUnlessDepositFramed(req.Blob)
	if !ok {
		return
	}
	if k != 1 {
		oh.AckReason("DEPOSIT_MALFORMED", "relay_size_class", false, nil)
		return
	}

	nowMs := oh.NowMillis()
	var doors []oh.DoorRow
	var owners []struct {
		UserID string `json:"user_id"`
	}
	var flags []struct {
		Rings int `json:"rings"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(oh.DoorRowSQL, doorID),
		oh.Query(mailboxOwnerSQL, req.MailboxID),
		oh.Query(doorRingsSQL, doorID),
	}, []interface{}{&doors, &owners, &flags}); err != nil {
		oh.AckDBError("mailbox-relay: step:read", err)
		return
	}
	// 3. The door.
	door, ok := oh.JudgeDoor(doors, req.Cap.CapID, nowMs/60000, nil, "mailbox-relay")
	if !ok {
		return
	}
	// 4. A contact's door.
	if door.Kind != oh.DoorKindContact {
		oh.AckError("RING_NEEDS_CONTACT", "a call frame goes through a contact's door", false)
		return
	}
	// MUTATION: any contact door relays — a co-member's silent door spends the
	// mailbox's hour, and the contacts' calls lose their frames.
	if len(flags) != 1 || flags[0].Rings != 1 {
		oh.AckError("CALL_DECLINED_BY_RECIPIENT", "the call cannot ring", false)
		return
	}
	// 5. The mailbox behind it.
	if len(owners) != 1 || owners[0].UserID != door.UserID {
		oh.AckError("MAILBOX_NOT_BEHIND_DOOR", "this door does not open this mailbox", false)
		return
	}
	// 6. The mailbox's relay counter.
	if !oh.AckRelayCounted(req.MailboxID, nowMs) {
		return
	}
	ids := map[string]string{"mailbox_id": req.MailboxID, "blob": req.Blob}
	if !oh.PublishWake(oh.MailboxWakeTopic(door.UserID), oh.MailboxRelayEvent, 0, ids) {
		oh.LogError("mailbox-relay: step:publish not published")
		oh.AckError("SERVER_ERROR", "the frame was not relayed; send it again", true)
		return
	}
	oh.AckOk(map[string]interface{}{"relayed": true})
}
