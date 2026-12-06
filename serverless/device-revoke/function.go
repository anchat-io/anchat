// device-revoke — handler for `device.revoke`.
//
// Revocation IS the publication of roster N+1 without the device. There
// is no separate "revoked" flag, because a flag would be a second source of
// truth about membership and the roster is deliberately the only one.
//
// So this endpoint takes the NEW SIGNED LINK — co-signed by a device active in
// the head — stores it under the chain rule, and then makes the
// revocation bite on the paths the roster alone does not reach
// (oh.RevokePurgeOps): the revocation recorded for good, the device's prekeys
// and credential deleted, its push registrations removed.
//
// ONE LINK MAY REVOKE SEVERAL DEVICES. "Remove all other devices" is one link,
// not one per device — N links would be N co-signatures, N announcements, and
// N chances for a writer to lose a race half way. `device_ids` names every
// device the link revokes; it must be EXACTLY the ids the link adds to the
// revoked set, so the server never purges a device the signed roster does not
// revoke, and never stores a revocation it does not purge.
//
// ORDER MATTERS. The roster is written FIRST. If the process dies between the
// steps, the world holds a roster that omits the device and stale rows nobody
// who reads the roster will use — recoverable by the retry, and safe. The
// reverse would delete a device's bundle while the roster still lists it:
// peers would believe it current and be unable to reach it.
//
// WHAT THIS DOES NOT DO YET: a device revocation is to force a group rekey,
// with a synchronous stop-old-key and delivery-cut. The revocation is
// complete for the roster, credentials, prekeys and pairwise handshakes; group
// state is still to be extended.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	// Every device this link revokes. `device_id` is the first of them, kept
	// for the log.
	DeviceID  string   `json:"device_id"`
	DeviceIDs []string `json:"device_ids"`

	RosterVersion int64  `json:"roster_version"`
	RosterBlob    string `json:"roster_blob"`
	AccountSig    string `json:"account_sig"`
	Cosig         string `json:"cosig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if len(req.DeviceIDs) == 0 || req.DeviceID != req.DeviceIDs[0] {
		oh.AckError("VALIDATION_FAILED", "device_ids is required and device_id must be its first entry", false)
		return
	}
	wanted := map[string]bool{}
	for _, id := range req.DeviceIDs {
		if id == "" || wanted[id] {
			oh.AckError("VALIDATION_FAILED", "device_ids must be distinct, non-empty ids", false)
			return
		}
		wanted[id] = true
	}
	if req.RosterVersion <= 0 || req.RosterBlob == "" || req.AccountSig == "" || req.Cosig == "" {
		oh.AckError("VALIDATION_FAILED",
			"a signed roster (roster_version, roster_blob, account_sig, cosig) is required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	link, ok := oh.ParseLinkRequest(caller, req.RosterVersion, req.RosterBlob, req.AccountSig, req.Cosig)
	if !ok {
		return
	}
	if link.Authorization.Kind != oh.AuthDevice {
		// A revocation is an existing device's act. Recovery revokes through
		// recovery.complete, after its 24 hours; genesis revokes nothing.
		oh.AckReason("VALIDATION_FAILED", "revocation_must_be_device_authorized", false, nil)
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("device.revoke: chain lookup failed", err)
		return
	}
	// Every revocation the stored chain made is recorded and purged first,
	// whatever this link turns out to be — including an attempt of ours that
	// another link has since overtaken ("rolled back"), whose purge would
	// otherwise never run (oh.HealRevocations).
	if err := oh.HealRevocations(caller, &chain); err != nil {
		oh.AckDBError("device.revoke: purge failed", err)
		return
	}
	if chain.Head == nil {
		oh.AckReason("NOT_FOUND", "no_roster", false, nil)
		return
	}
	if chain.AccountPublicKey == nil {
		oh.AckChainLoadError("device.revoke", &oh.CorruptChainError{Msg: "a roster is stored with no pinned account key"})
		return
	}

	// Contacts, on the per-user digest each holds for the whole session. Read
	// before any write, so a failed read refuses the revoke instead of
	// announcing it to nobody. (The account's own devices — the only channel
	// that reaches the device being revoked — hear in the roster's commit.)
	announce, ok := oh.RosterAnnouncementFor(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "contact lookup failed", true)
		return
	}

	step := oh.ExtendChain(chain.Head, link, chain.AccountPublicKey)
	switch step.Kind {
	case oh.StepUnchanged:
		// OUR OWN EARLIER ATTEMPT: this exact link is the head. The outbox
		// retries a revoke under the same bytes, and an attempt that stored
		// the roster and died before its purges must finish them — answering
		// CONFLICT would skip them for good. The heal above has run them.
		if revoked := entriesFor(link, wanted); len(revoked) != len(wanted) {
			oh.AckReason("VALIDATION_FAILED", "device_ids_not_revoked_by_link", false, nil)
			return
		}
	case oh.StepExtended:
		// Signed now, by a device valid now.
		if !oh.LinkAuthorityHolds("device.revoke", caller, chain.Head, link) {
			return
		}
		if revoked := oh.NewlyRevoked(chain.Head, link); !sameIDs(revoked, wanted) {
			oh.AckReason("VALIDATION_FAILED", "device_ids_not_revoked_by_link", false,
				map[string]interface{}{"link_revokes": ids(revoked)})
			return
		}
		// A revocation removes; it never adds.
		if !oh.KeepsOnlyHeadDevices(chain.Head.Roster, link) {
			oh.AckReason("AUTH_FORBIDDEN", oh.ReasonAdditionsOnlyByApproval, false, nil)
			return
		}
		// Each removal commits to the profile its device verified; its version is held to the stored head in the commit.
		removal, ok := oh.RemovalProfileGuard(chain.Head, link)
		if !ok {
			return
		}
		landed, _, err := oh.CommitRoster(oh.RosterCommit{
			UserID: caller, Link: link, Blob: req.RosterBlob, Removal: removal,
		})
		if err != nil {
			oh.AckDBError("device.revoke: roster write failed", err)
			return
		}
		if !landed && oh.AckIfRemovalProfileStale(caller, removal) {
			return
		}
		if !landed {
			// Taken between the read and this write by another link: the
			// writer rebuilds on the new head.
			oh.AckReason("CONFLICT", "roster_version_taken", false, nil)
			return
		}
	default:
		oh.AckChainStep(step)
		return
	}

	// The purges, then the removed devices' Space seats (freed and
	// their SFU sessions kicked now, not a minute later in space-reap), then
	// the contacts — after every purge, so nothing announces a removal that
	// only half happened. The revocation itself is committed and is what
	// matters: an announcement that failed to persist is a slower discovery,
	// and a seat that was not freed or not readable is space-reap's to free;
	// both are counted in the ack (seats_owed, seats_unread), not a failed
	// revoke the caller would retry.
	report, err := oh.FinishRoster(caller, &chain, link, announce)
	if err != nil {
		oh.AckDBError("device.revoke: purge failed", err)
		return
	}

	oh.AckOk(report.AckFields(map[string]interface{}{
		"device_id":      req.DeviceID,
		"device_ids":     req.DeviceIDs,
		"roster_version": link.RosterVersion,
	}))
}

// entriesFor — the link's revoked entries for exactly these ids.
func entriesFor(link oh.RosterLink, wanted map[string]bool) []oh.RevokedEntry {
	var out []oh.RevokedEntry
	for _, r := range link.Revoked {
		if wanted[r.DeviceID] {
			out = append(out, r)
		}
	}
	return out
}

func sameIDs(entries []oh.RevokedEntry, wanted map[string]bool) bool {
	if len(entries) != len(wanted) {
		return false
	}
	for _, e := range entries {
		if !wanted[e.DeviceID] {
			return false
		}
	}
	return true
}

func ids(entries []oh.RevokedEntry) []string {
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.DeviceID)
	}
	return out
}
