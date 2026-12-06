// Wake-payload builders.
//
// Each builder reads the full canonical row for an entity from rqlite and
// returns a map[string]interface{} ready to pass to AppendEvent. This keeps
// the wake-payload protocol consistent across all serverless functions and
// matches the schema the client-side apply handlers expect.
//
// Convention: each builder ALSO stamps `server_seq` and `server_timestamp`
// onto the payload so the apply handler can compute LWW without re-doing it.
//
// If the entity row doesn't exist (race / not-yet-committed), the builder
// returns a payload with only the primary key + server_seq + server_timestamp
// fields so the apply handler at least sees the IDs. Don't return nil — apply
// handlers expect a map.
package oramahost

// =============================================================================
// Conversations
// =============================================================================

type conversationRow struct {
	ConversationID              string  `json:"conversation_id"`
	ConversationType            string  `json:"conversation_type"`
	Name                        *string `json:"name"`
	Description                 *string `json:"description"`
	AvatarURL                   *string `json:"avatar_url"`
	AvatarEncryptionKey         *string `json:"avatar_encryption_key"`
	PublicAvatarCID             *string `json:"public_avatar_cid"`
	PublicDescription           *string `json:"public_description"`
	CreatedBy                   string  `json:"created_by"`
	MaxParticipants             *int    `json:"max_participants"`
	CreatedAt                   string  `json:"created_at"`
	UpdatedAt                   string  `json:"updated_at"`
	LastMessageAt               *string `json:"last_message_at"`
	DeletedAt                   *string `json:"deleted_at"`
	EncryptionVersion           int     `json:"encryption_version"`
	Settings                    *string `json:"settings"`
	IsPublic                    int     `json:"is_public"`
	Slug                        *string `json:"slug"`
	JoinAllowedTiers            string  `json:"join_allowed_tiers"`
	ScreenshotProtectionEnabled int     `json:"screenshot_block_enabled"`
	MemberListHidden            int     `json:"member_list_hidden"`
	BackgroundID                *string `json:"background_id"`
	Status                      string  `json:"status"`
	LastSeq                     int     `json:"last_seq"`
	// Which cryptographic bargain the conversation was created under
	// (migration 0050). The CLIENT needs it: it decides which format a send
	// produces and which reader a row goes to, and it cannot be re-derived
	// from is_public, which is mutable.
	CryptoModel string `json:"crypto_model"`
}

// =============================================================================
// Messages
// =============================================================================

// =============================================================================
// User settings
// =============================================================================

// =============================================================================
// Group rooms
// =============================================================================

// =============================================================================
// Contact requests (friend / message / join — all share the table)
// =============================================================================

// =============================================================================
// Reactions
// =============================================================================
