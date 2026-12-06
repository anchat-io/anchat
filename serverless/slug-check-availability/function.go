// slug-check-availability — RPC: may this slug be taken for a group? Read-only.
// Used by the create-group form and the group's edit drawer as the user types.
//
// Answers {"slug", "status": "available" | "granted" | "taken" | "reserved",
// "available": status is available or granted}. `taken`: a group holds it.
// `reserved`: held by the operator, and the caller's account holds no grant
// for it. `granted`: the operator gave the caller's account a live one-time
// grant for it (oramahost/reservednames.go) — the caller learns its own grant and never who
// else holds one. The claim itself (conversation-create-group,
// conversation-update) judges all of it again in its commit.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Slug string `json:"slug"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.Slug == "" {
		oh.AckError("VALIDATION_FAILED", "slug required", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	var rows []struct {
		ConversationID string `json:"conversation_id"`
	}
	// Same predicate as conversation-create-group and the unique index (0025):
	// holding a slug at all means holding it, because deletion releases it. This
	// previously filtered on status = 'ACTIVE' while create-group filtered on
	// deleted_at IS NULL — two different answers to "is this slug taken" for the
	// same row, which is how a name could read as free here and taken there.
	//
	// A read that failed is said: answered "available", the
	// form offered a name it could not know was free.
	if !oh.DBQueryInto(
		`SELECT conversation_id FROM conversations
		 WHERE slug = ?
		 LIMIT 1`,
		[]interface{}{req.Slug}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read whether the slug is taken", true)
		return
	}

	if len(rows) > 0 {
		oh.AckOk(map[string]interface{}{"slug": req.Slug, "status": "taken", "available": false})
		return
	}
	// The reservation, judged as the claim judges it; a read that failed is
	// said, never answered "available".
	reservation, ok := oh.NameReservation(oh.NameClaim{Name: req.Slug, Key: req.Slug, Kind: oh.NameKindSlug, UserID: caller})
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read whether the slug is reserved", true)
		return
	}
	oh.AckOk(map[string]interface{}{
		"slug":      req.Slug,
		"status":    reservation.Label(),
		"available": reservation != oh.NameReserved,
	})
}
