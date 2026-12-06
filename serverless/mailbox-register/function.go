// mailbox-register — handler for the `mailbox.register` op.
//
// A device's mailbox is where deposits sealed to it wait until it pulls them.
// One per (account, device): the device the caller's session is bound to, and
// it must stand (registered, bound to this session). The call is idempotent: a
// second call — a lost answer, another launch — answers the mailbox the first
// made. The mailbox's position row (`mailbox_seq`) is made in the same commit,
// so a mailbox never exists without one.
//
// THE PEEK KEY (migration 0209, oramahost/mailboxpeek.go). A device with a
// notification extension (an iPhone) names here the public half of the key
// its extension signs `mailbox-peek` with (`peek_pub`). It is stored with the
// mailbox at creation; a later call that names another (the key was minted
// again: a reinstall, a restore) replaces it, and a call that names none
// leaves the stored one as it is — a launch of a build that has no extension
// must not take away a key the extension still signs with.
//
// The id is random (oh.NewHex32), derived from nothing: it is what a door
// hand-over names, and an id computed from the account or the device would let
// whoever holds a door learn whose mailbox it opens.
package main

import (
	oh "anchat/serverless/oramahost"
)

const (
	// ownMailboxKeySQL reads the device's mailbox with its peek key.
	ownMailboxKeySQL = `SELECT mailbox_id, peek_pub FROM mailboxes WHERE user_id = ? AND device_id = ?`
	// insertMailboxSQL makes the device's mailbox unless it has one: the
	// (account, device) index decides a race between two calls. The mailbox
	// that lost keeps its id and takes this call's peek key when it names one
	// (the fifth arg, NULL for none), so whichever commit made the mailbox, a
	// key a call named is stored when that call is answered. A new mailbox
	// takes the account's "calls off" from its siblings (`rings_off`, set on
	// every mailbox of the account by mailbox-rings-off): a device
	// added while calls are off is not rung before it re-asserts the setting.
	insertMailboxSQL = `INSERT INTO mailboxes (mailbox_id, user_id, device_id, created_min, peek_pub, rings_off)
	 VALUES (?, ?, ?, ?, ?, COALESCE((SELECT MAX(rings_off) FROM mailboxes WHERE user_id = ?), 0))
	 ON CONFLICT(user_id, device_id) DO UPDATE SET peek_pub = COALESCE(excluded.peek_pub, mailboxes.peek_pub)`
	// insertSeqSQL makes the position row of the mailbox this commit made, and
	// of no other (a lost race leaves the winner's row as it is).
	insertSeqSQL = `INSERT INTO mailbox_seq (mailbox_id)
	 SELECT ? WHERE EXISTS (SELECT 1 FROM mailboxes WHERE mailbox_id = ?)
	 ON CONFLICT(mailbox_id) DO NOTHING`
	// setPeekKeySQL replaces the peek key of the device's mailbox, and of no
	// other: the device is named beside the mailbox, so a mailbox that went
	// with its device since the read changes nothing.
	setPeekKeySQL = `UPDATE mailboxes SET peek_pub = ? WHERE mailbox_id = ? AND user_id = ? AND device_id = ?`
)

type request struct {
	// The public half of the device's peek key: the one standard base64
	// spelling of 32 bytes. Absent for a device with no extension.
	PeekPub *string `json:"peek_pub"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if req.PeekPub != nil && !oh.ValidMailboxPeekPub(*req.PeekPub) {
		oh.AckReason("VALIDATION_FAILED", "peek_pub", false, nil)
		return
	}
	deviceID, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	if id, storedKey, found, ok := ownMailbox(caller, deviceID); !ok {
		return
	} else if found {
		if req.PeekPub != nil && (storedKey == nil || *storedKey != *req.PeekPub) &&
			!setPeekKey(id, caller, deviceID, *req.PeekPub) {
			return
		}
		oh.AckOk(map[string]interface{}{"mailbox_id": id})
		return
	}
	id, drawn := oh.NewHex32()
	if !drawn {
		oh.LogError("mailbox-register: step:mailbox_id randomness failed")
		oh.AckError("SERVER_ERROR", "a mailbox id could not be drawn", true)
		return
	}
	// A nil interface is SQL NULL: a device that names no key stores none.
	var peekPub interface{}
	if req.PeekPub != nil {
		peekPub = *req.PeekPub
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(insertMailboxSQL, id, caller, deviceID, oh.NowMinute(), peekPub, caller),
		oh.Exec(insertSeqSQL, id, id),
		oh.Query(oh.OwnMailboxSQL, caller, deviceID),
	})
	if err != nil {
		oh.AckDBError("mailbox-register: step:insert", err)
		return
	}
	rows := res.At(2).Rows
	if len(rows) != 1 {
		oh.LogError("mailbox-register: step:read_back no row")
		oh.AckError("STORAGE_ERROR", "the mailbox was written and could not be read back", true)
		return
	}
	got, _ := rows[0]["mailbox_id"].(string)
	if !oh.IsHex32(got) {
		oh.LogError("mailbox-register: step:read_back malformed row")
		oh.AckError("SERVER_ERROR", "the mailbox row is malformed", false)
		return
	}
	// The winner's id when two calls raced: one mailbox per device, whichever
	// commit made it.
	oh.AckOk(map[string]interface{}{"mailbox_id": got})
}

// ownMailbox reads the device's mailbox and the peek key stored with it (nil:
// none). ok=false: it has answered.
func ownMailbox(caller, deviceID string) (id string, peekPub *string, found, ok bool) {
	var rows []struct {
		MailboxID string  `json:"mailbox_id"`
		PeekPub   *string `json:"peek_pub"`
	}
	if err := oh.DBQueryV2(ownMailboxKeySQL, []interface{}{caller, deviceID}, &rows); err != nil {
		oh.AckDBError("mailbox-register: step:read", err)
		return "", nil, false, false
	}
	if len(rows) == 0 {
		return "", nil, false, true
	}
	if !oh.IsHex32(rows[0].MailboxID) {
		oh.LogError("mailbox-register: step:read malformed row")
		oh.AckError("SERVER_ERROR", "the mailbox row is malformed", false)
		return "", nil, false, false
	}
	return rows[0].MailboxID, rows[0].PeekPub, true, true
}

// setPeekKey replaces the peek key of the device's mailbox, in a commit of its
// own. false: it has answered.
func setPeekKey(mailboxID, caller, deviceID, peekPub string) bool {
	res, err := oh.DBTransaction([]oh.DBOp{oh.Exec(setPeekKeySQL, peekPub, mailboxID, caller, deviceID)})
	if err != nil {
		oh.AckDBError("mailbox-register: step:set_peek_key", err)
		return false
	}
	if res.At(0).RowsAffected != 1 {
		// The mailbox went between the read and the write (its device was
		// removed). Retryable: the next call reads the device's standing and
		// answers by its name.
		oh.LogError("mailbox-register: step:set_peek_key no row")
		oh.AckError("STORAGE_ERROR", "the mailbox's peek key could not be written", true)
		return false
	}
	return true
}
