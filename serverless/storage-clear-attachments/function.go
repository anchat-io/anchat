// storage-clear-attachments — handler for `storage.clear-attachments`.
//
// Frees the caller's NETWORK storage: records every stored file the caller has
// sent and not released as released (`unpinned_at`, the row kept; its claims
// released), so the quota drops to 0, and queues each file to be erased from
// the storage network.
// Invoked by the client's "Delete All Data" / "Free up space" action via the
// outbox (server-side, not a client-direct unpin — respects the local-first
// write path).
//
// Caller-scoped + server-authoritative: only the JWT subject's own attachments
// (parent message SENT by the caller) are touched.
//
// ONE REQUEST FREES WHAT EXISTED WHEN IT WAS MADE, HOWEVER OFTEN IT RUNS. The
// outbox sends the request again until it is acknowledged, and a run used to
// select every pinned attachment of the caller at the moment it ran — so a
// retry also freed the media the user sent AFTER tapping "Free up space", and
// its recipients lost it. So the request is ONE commit, bounded by the
// request's time and the database's clock at the commit, whatever the phone's
// clock said, and a retry of the same request changes nothing.
//
// RELEASED IN THAT COMMIT, ERASED AFTER IT. The commit records every attachment
// it bounds released (`unpinned_at`, the row kept) and releases the caller's
// claims, so the quota drops, no fetch capability is minted for them, and every
// device is told (`attachment.freed`, one a row, in the same commit) at once. It
// queues their files and thumbnails for erasure (oramahost/erasures.go) in the
// same commit and publishes the kick that starts storage-erase, which deletes
// them from the storage network within seconds, several at a time. A delete is
// a storage call that takes seconds and sometimes hangs: it is never made here,
// and the user never waits on it. The client learns how much is still being
// removed from storage-usage (`releasing_bytes`).
//
// A DM'S AND A PRIVATE GROUP'S FILES. They are not rows of
// `message_attachments` but the caller's claims (`file_claims`): the same
// commit releases every claim the caller made before the request and queues
// their files (oramahost/fileclaims_release.go); storage-erase deletes each
// claim once its file's deletion is confirmed.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	// The outbox row's key (OutboxFlusher sets `nonce` on every op).
	Nonce string `json:"nonce"`
	// When the user asked; only attachments pinned by then are freed.
	RequestedAt string `json:"requested_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	requestedMs, err := oh.ParseStrictTime(req.RequestedAt)
	if err != nil {
		oh.AckError("VALIDATION_FAILED", "requested_at must be YYYY-MM-DDTHH:MM:SS.sssZ", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	w, done := oh.BeginWrite("storage.clear-attachments", caller, req.Nonce, req)
	if done {
		return
	}
	releasedMin := oh.NowMinute()
	// Attachments of messages the caller sent, marked by this request while the
	// commit runs: their events and queue rows are read from the mark, which the
	// commit's last statement clears.
	marked := `FROM message_attachments ma JOIN messages m ON m.message_id = ma.message_id
	           WHERE ma.clearing_key = ? AND ma.file_id IS NOT NULL`
	owe := w.OweRows("", oh.Copy{Kind: oh.CopyEvent, EventType: "attachment.freed"}, oh.RowData{
		Topic: `'conversation/' || m.conversation_id`,
		JSON:  `json_object('attachment_id', ma.attachment_id, 'message_id', ma.message_id, 'conversation_id', m.conversation_id)`,
		IDs:   `json_object('attachment_id', ma.attachment_id, 'message_id', ma.message_id, 'conversation_id', m.conversation_id)`,
		Part:  `ma.attachment_id`,
		From:  marked,
		Args:  []interface{}{w.Key()},
	})
	owe = append(owe, w.OweTo("", oh.NewEraseKickCopy(), []string{oh.EraseKickTopic})...)
	owe = append(owe, oh.Exec(`UPDATE message_attachments SET clearing_key = NULL WHERE clearing_key = ?`, w.Key()))
	w.Commit(oh.Write{
		// Only the caller's own: an attachment of a message they sent, held
		// (oh.HeldAttachmentRowsSQL, the rows storage-usage counts). A row
		// from before pin tracking has no pinned_at and is older than any
		// request. The database's clock bounds the phone's (whole seconds, so
		// it errs on freeing less). A row already released (retention, an
		// earlier clearing) is not marked again: it would be announced twice.
		Change: []oh.DBOp{oh.Exec(
			`UPDATE message_attachments SET clearing_key = ?, unpinned_at = (unixepoch('now') * 1000)
			 WHERE attachment_id IN (
			   SELECT ma.attachment_id FROM `+oh.HeldAttachmentRowsSQL+`
			     AND (ma.pinned_at IS NULL OR ma.pinned_at <= MIN(?, unixepoch('now') * 1000)))`,
			w.Key(), caller, requestedMs,
		),
			// Their files and thumbnails, queued for erasure.
			oh.QueueMarkedRowsOp(w.Key()),
			// The caller's DM and private-group files are its claims, not rows
			// above: released in the same commit, as attachment.release
			// releases one message's, and queued. A claim released already
			// keeps its first minute.
			oh.ReleaseOwnClaims(caller, requestedMs, releasedMin),
			oh.QueueClearedClaimsOp(caller, releasedMin),
		},
		Owe: owe,
	}, oh.Done(nil), oh.Unguarded())
}
