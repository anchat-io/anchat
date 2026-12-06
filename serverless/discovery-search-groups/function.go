// discovery-search-groups — handler for `discovery.search-groups`.
// Returns public groups matching a query (name / description). Excludes
// groups the caller has blocked, and groups that ban the caller: to
// a banned person a group that bans them does not exist, so it is left out like
// any other, never shown with a refusal.
package main

import (
	"strings"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Query string `json:"query"`
	Limit int    `json:"limit,omitempty"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.Limit <= 0 || req.Limit > 50 {
		req.Limit = 20
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	// The query is TEXT the person typed, never a pattern of theirs: `%` and `_`
	// match themselves, so "100%" finds groups named so, and a
	// lone "_" is not every group there is.
	q := "%" + likeEscaped(req.Query) + "%"
	var groups []map[string]interface{}
	// What a non-member is shown of a public group, by name:
	// the columns discovery.find-by-slug serves, and what the joining device
	// keeps of the group until its approval brings the rest — never its
	// avatar key, settings, background or anything else only members read.
	//
	// consistency:"none" — pure read-only public-group search. A
	// read that failed is said, never answered as "no groups".
	if err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{oh.Query(
			`SELECT c.conversation_id, c.conversation_type, c.name, c.description, c.public_description,
			        c.avatar_url, c.public_avatar_cid, c.is_public, c.crypto_model,
			        COALESCE(c.screenshot_block_enabled, 0) AS screenshot_block_enabled,
			        COALESCE(c.join_allowed_tiers, '') AS join_allowed_tiers,
			        c.slug, c.status, c.created_by, c.created_at, c.updated_at, c.last_message_at
			 FROM conversations c
			 WHERE c.conversation_type = 'GROUP'
			   AND COALESCE(c.is_public, 0) = 1
			   AND (c.status IS NULL OR c.status = 'ACTIVE')
			   AND (c.name LIKE ? ESCAPE '\' OR c.description LIKE ? ESCAPE '\'
			        OR c.public_description LIKE ? ESCAPE '\')
			   AND NOT EXISTS (
			     SELECT 1 FROM group_blocks bg
			     WHERE bg.user_id = ? AND bg.conversation_id = c.conversation_id
			   )
			   AND NOT EXISTS (
			     SELECT 1 FROM group_bans gb
			     WHERE gb.user_id = ? AND gb.conversation_id = c.conversation_id
			   )
			 ORDER BY c.last_message_at DESC NULLS LAST
			 LIMIT ?`,
			q, q, q, caller, caller, req.Limit)},
		[]interface{}{&groups},
		"none",
	); err != nil {
		oh.AckDBError("discovery search failed", err)
		return
	}

	oh.AckOk(map[string]interface{}{"groups": groups})
}

// likeEscaped is `s` with LIKE's own characters escaped under ESCAPE '\'.
func likeEscaped(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
