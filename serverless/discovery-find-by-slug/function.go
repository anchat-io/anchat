// discovery-find-by-slug — RPC: resolve a public group slug to its conversation.
// Used by deep-link handling + the in-app group-preview screen when the user
// opens an anchat://g/<slug> URL. Authed (JWT) — AnChat users only; this is NOT
// exposed to the open web (privacy-first). Returns the public fields + member
// count so a non-member (who has no local copy of the group) can see a rich
// preview before requesting to join.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Slug string `json:"slug"`
}

type conversationRow struct {
	ConversationID    string  `json:"conversation_id"`
	ConversationType  string  `json:"conversation_type"`
	Name              *string `json:"name"`
	Description       *string `json:"description"`
	PublicDescription *string `json:"public_description"`
	AvatarURL         *string `json:"avatar_url"`
	PublicAvatarCID   *string `json:"public_avatar_cid"`
	IsPublic          int     `json:"is_public"`
	// Group-level screenshot protection flag (mirrors the in-app group profile
	// badge). Surfaced so the public link preview can show the same "SCREENSHOT
	// PROTECTED" pill before a non-member joins. COALESCEd to 0 server-side.
	ScreenshotBlockEnabled int `json:"screenshot_block_enabled"`
	// CSV join allowlist ("" = OPEN, "PREMIUM,VIP" = Premium+, "VIP" = VIP-only).
	// The preview MUST carry it: without it the client treated every
	// group as OPEN and offered "Request to Join" to a tier the server refuses.
	// discovery-search-groups (the list) already returns it via SELECT c.*; the
	// two doors into a group must agree on who may join.
	JoinAllowedTiers string  `json:"join_allowed_tiers"`
	Slug             *string `json:"slug"`
	Status           *string `json:"status"`
	CreatedBy        string  `json:"created_by"`
	CreatedAt        string  `json:"created_at"`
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

	var rows []conversationRow
	// Active, accepted member count — so a non-member (no local copy) gets the
	// real count in the preview, mirroring the in-app local query. Read in the
	// same batch, by the same slug, so its failure is classified where every
	// other one is (AckDBError).
	var cnt []struct {
		C int `json:"c"`
	}
	// consistency:"none" — pure read-only public slug lookup.
	//
	// A failed read is said as one, never as "no such group" or as a group of
	// nobody: those are different facts, and the preview turned the first into
	// "This group doesn't exist".
	if err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{
			oh.Query(
				`SELECT conversation_id, conversation_type, name, description, public_description,
				        avatar_url, public_avatar_cid, is_public,
				        COALESCE(screenshot_block_enabled, 0) AS screenshot_block_enabled,
				        COALESCE(join_allowed_tiers, '') AS join_allowed_tiers,
				        slug, status, created_by, created_at
				 FROM conversations
				 WHERE slug = ? AND COALESCE(is_public, 0) = 1
				   AND (status IS NULL OR status = 'ACTIVE')
				   -- A group that bans the caller is a group that does not exist
				   -- for them: the same empty answer as an unknown slug.
				   AND NOT EXISTS (SELECT 1 FROM group_bans gb
				                    WHERE gb.conversation_id = conversations.conversation_id AND gb.user_id = ?)
				 LIMIT 1`,
				req.Slug, caller),
			oh.Query(
				`SELECT COUNT(*) AS c FROM conversation_participants
				 WHERE conversation_id = (
				     SELECT conversation_id FROM conversations
				      WHERE slug = ? AND COALESCE(is_public, 0) = 1
				        AND (status IS NULL OR status = 'ACTIVE')
				      LIMIT 1)
				   AND left_at IS NULL
				   AND (acceptance_status = 'ACCEPTED' OR acceptance_status IS NULL)`,
				req.Slug),
		},
		[]interface{}{&rows, &cnt},
		"none",
	); err != nil {
		oh.AckDBError("discovery.find-by-slug group lookup", err)
		return
	}

	if len(rows) == 0 {
		oh.AckOk(map[string]interface{}{"conversation": nil})
		return
	}
	if len(cnt) != 1 {
		// COUNT answers one row; none is a broken read, never zero members.
		oh.AckError("SERVER_ERROR", "member count answered no row", false)
		return
	}
	members := cnt[0].C

	oh.AckOk(map[string]interface{}{
		"conversation": rows[0],
		"member_count": members,
	})
}
