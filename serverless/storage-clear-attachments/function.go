// storage-clear-attachments — handler for `storage.clear-attachments`.
//
// Frees the caller's NETWORK storage: (1) actually deletes every stored file the caller
// has sent that is still pinned (real reclaim — Orama runs GC),
// then (2) records the caller's `message_attachments` rows released
// (`unpinned_at`, the row kept) so quota drops to 0.
// Invoked by the client's "Delete All Data" / "Free up space" action via the
// outbox (server-side, not a client-direct unpin — respects the local-first
// write path).
//
// Caller-scoped + server-authoritative: only the JWT subject's own attachments
// (parent message SENT by the caller) are touched.
//
// ONE REQUEST FREES WHAT EXISTED WHEN IT WAS MADE, HOWEVER OFTEN IT RUNS. The outbox sends the request again until it is acknowledged, and
// a run used to select every pinned attachment of the caller at the moment it
// ran — so a retry also freed the media the user sent AFTER tapping "Free up
// space", and its recipients lost it.
//
// Now the request is ONE commit: it marks the
// attachments that existed when it was made — pinned no later than both the
// request's time and the database's clock at the commit, whatever the phone's
// clock said — with its record's key, and owes the job that frees them
// (oramahost/jobs.go). The unpin is an HTTP call to the storage gateway and
// cannot be in a commit; the job unpins the marked rows still pinned, then
// records the marked rows released and keeps them, each announced
// (`attachment.freed`) in its own commit. The job runs from fanout-sweep, within
// its time budget, until it has freed every marked row — and only them. It never
// runs before the answer: an unpin takes 15-26 s on devnet and the request has
// 30, so the client's request was killed before it recorded one file and every
// retry began again. The request answers once the mark and the owed job are
// committed; the client learns how much is still being released from
// storage-usage (`releasing_bytes`).
//
// A DM'S AND A PRIVATE GROUP'S FILES. They are not rows of
// `message_attachments` but the caller's claims (`file_claims`): the same
// commit releases every claim the caller made before the request, and the
// same job unpins them after the marked rows, deleting each claim once its
// unpin is confirmed (oramahost/fileclaims_release.go); storage-usage counts
// them as being released while that job is owed. prune-attachments' claims
// pass reclaims whatever a given-up job left.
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
	// The minute the claims are released at, named in the job that unpins them.
	releasedMin := oh.NowMinute()
	w.Commit(oh.Write{
		// Only the caller's own: an attachment of a message they sent. A row
		// from before pin tracking has no pinned_at and is older than any
		// request. The database's clock bounds the phone's (whole seconds, so
		// it errs on freeing less). A row already released (retention, an
		// earlier clearing) is not marked again: it would be announced twice.
		Change: []oh.DBOp{oh.Exec(
			`UPDATE message_attachments SET clearing_key = ?
			 WHERE attachment_id IN (
			   SELECT ma.attachment_id FROM message_attachments ma
			   JOIN messages m ON m.message_id = ma.message_id
			   WHERE m.sender_id = ? AND ma.unpinned_at IS NULL
			     AND (ma.pinned_at IS NULL OR ma.pinned_at <= MIN(?, unixepoch('now') * 1000)))`,
			w.Key(), caller, requestedMs,
		),
			// The caller's DM and private-group files are its claims, not rows
			// above: released in the same commit, as attachment.release
			// releases one message's, and unpinned by this request's job. A
			// claim released already keeps its first minute.
			oh.ReleaseOwnClaims(caller, requestedMs, releasedMin),
		},
		Owe: w.OweTo("", oh.Copy{Kind: oh.CopyJob, EventType: oh.JobClearAttachments,
			Data: oh.ClearClaimsJobData(caller, releasedMin)}, []string{oh.JobTopic}),
	}, oh.Done(nil), oh.Unguarded())
}
