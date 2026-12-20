package oramahost

import (
	"strconv"
	"strings"
	"unicode/utf8"
)

// WHAT A GROUP'S AND A ROOM'S FIELDS MAY HOLD.
//
// A group's name, description, avatar and settings are stored on its row,
// served to every member, carried in every conversation event and copy, and —
// for a public group — shown to anyone through discovery. Nothing bounded them:
// one edit could write megabytes that every member's device then downloads in
// each event the group's row rides. Each is bounded here, once, for the three
// writers (conversation-create-group, conversation-update, room-create /
// room-update). The bounds sit above what the app lets a person type (a group
// name 50, a description 100, a room name 30, counted in UTF-16 units, so never
// more runes), so no honest edit meets them; they bound what a modified client
// can make every member carry. Configuration, not protocol: change them here.
const (
	GroupNameMaxRunes        = 100
	GroupDescriptionMaxRunes = 500
	// A CID (base32 CIDv1 ~59 bytes) or a URL to one; and a key, base64.
	GroupAvatarRefMaxBytes  = 256
	GroupAvatarKeyMaxBytes  = 256
	GroupBackgroundMaxBytes = 64
	GroupJoinTiersMaxBytes  = 64
	// The settings blob the group screen writes (a JSON object of a few flags).
	GroupSettingsMaxBytes = 4096
	// One emoji, however many code points a sequence of them takes (a family
	// with skin tones is under 40 bytes).
	RoomEmojiMaxBytes = 64
	// A room's position among its group's rooms.
	RoomSortOrderMax = 100000
	// HOW MANY A GROUP HOLDS. Two kinds, two limits:
	//
	// PublicGroupMaxMembers: the accepted members of a PUBLIC group, the only
	// kind the server holds, every one of them alike: the number its row
	// is created with (a creation may name no other), and the one its seats are
	// held to — never the row's own max_participants, which older groups
	// hold as 256. Held where a seat is taken — an admission's new members, an approval, an
	// accept — in the commit (GroupSeats, contactguards.go); pending
	// invitations and join requests take no seat. A Free creator's group stops
	// at freeGroupMemberLimit first (and a Free account creates no public group
	// at all, CanCreatePublicGroup).
	//
	// PrivateGroupMaxMembers: a PRIVATE group's set, members and invitees
	// together (GlogMaxSetTokens, the group log's set; GROUP_MAX_MEMBERS in
	// src/data/crypto/v2/groupRules.ts). The server never counts a private
	// group's members — it holds no list of them — only the size of the set a
	// clear names.
	//
	// The client mirrors both (src/features/subscription/constants.ts,
	// tests/specs/group-member-limits.test.ts holds them equal).
	PublicGroupMaxMembers  = 1024
	PrivateGroupMaxMembers = 256
	// PublicGroupMaxRooms: the rooms one public group holds. Every room mirrors
	// every member of its group (MirrorIntoRooms), so rooms multiply the group's
	// member rows: bounded in room-create's commit. A group already over it keeps
	// its rooms.
	PublicGroupMaxRooms = 20
)

// HOW MANY PUBLIC GROUPS AN ACCOUNT OWNS. Each holds up to PublicGroupMaxMembers
// and a permanent archive, and nothing else bounded how many one paid account
// makes. Held in conversation-create-group's commit, counted over the live public
// groups the account created (`created_by`). Only a new creation is refused: an
// account already over it keeps every group, and a group handed to it is never
// refused (it counts toward its next creation). Free creates none
// (CanCreatePublicGroup).
const (
	publicGroupsOwnedPremium = 10
	publicGroupsOwnedVIP     = 50
)

// PublicGroupsOwnedLimit is the live public groups `tier` may own when it creates
// one; 0 for a tier that creates none.
func PublicGroupsOwnedLimit(tier string) int {
	switch tier {
	case "VIP":
		return publicGroupsOwnedVIP
	case "PREMIUM":
		return publicGroupsOwnedPremium
	default:
		return 0
	}
}

// Refusals of the group limits: CONFLICT, final, with a readable message the
// builds before this one print as they are.
const (
	ReasonGroupLimit  = "group_limit"
	GroupLimitMessage = "You own the most public groups your plan allows. Delete one or hand one over, then try again."
	ReasonRoomLimit   = "room_limit"
	RoomLimitMessage  = "This group has the most rooms a group can hold. Delete one and try again."
)

// LivePublicGroupsOwnedSQL counts the live public groups `?` (an account)
// created. One placeholder.
const LivePublicGroupsOwnedSQL = `(SELECT COUNT(*) FROM conversations
	  WHERE created_by = ? AND conversation_type = 'GROUP' AND is_public = 1
	    AND deleted_at IS NULL AND COALESCE(status, '') <> 'DELETED')`

// ReasonFieldTooLong names a field over its bound; ReasonFieldType one of the
// wrong type. Both final: the same value is refused again.
const (
	ReasonFieldTooLong = "field_too_long"
	ReasonFieldType    = "field_type"
)

type fieldBound struct {
	max   int
	runes bool // counted in runes (text a person writes); bytes otherwise
}

var groupFieldBounds = map[string]fieldBound{
	"name":                  {GroupNameMaxRunes, true},
	"description":           {GroupDescriptionMaxRunes, true},
	"public_description":    {GroupDescriptionMaxRunes, true},
	"avatar_url":            {GroupAvatarRefMaxBytes, false},
	"public_avatar_cid":     {GroupAvatarRefMaxBytes, false},
	"avatar_encryption_key": {GroupAvatarKeyMaxBytes, false},
	"join_allowed_tiers":    {GroupJoinTiersMaxBytes, false},
	"background_id":         {GroupBackgroundMaxBytes, false},
	"settings":              {GroupSettingsMaxBytes, false},
	"emoji":                 {RoomEmojiMaxBytes, false},
}

// groupFlagFields are the 0/1 columns an edit sets: JSON true/false or 0/1,
// never a string — SQLite's INTEGER affinity stores "01" as 1, which a tier gate
// reading the request as text would have let through.
var groupFlagFields = map[string]bool{
	"screenshot_block_enabled": true,
	"member_list_hidden":       true,
	"posting_admins_only":      true,
}

// GroupFieldProblem is why `value` may not be written to the group or room
// column `column` — "" when it may. A text column takes a string or null
// (cleared), within its bound; a flag takes a boolean or 0/1; `sort_order` a
// whole number within [-RoomSortOrderMax, RoomSortOrderMax]. A column it does
// not know is the caller's allowlist's to judge.
func GroupFieldProblem(column string, value interface{}) string {
	if groupFlagFields[column] {
		if FlagValue(value) < 0 {
			return column + ": " + ReasonFieldType
		}
		return ""
	}
	if column == "sort_order" {
		n, ok := value.(float64)
		if !ok || n != float64(int64(n)) || n > RoomSortOrderMax || n < -RoomSortOrderMax {
			return column + ": " + ReasonFieldType
		}
		return ""
	}
	_, known := groupFieldBounds[column]
	if !known || value == nil {
		return ""
	}
	s, ok := value.(string)
	if !ok {
		return column + ": " + ReasonFieldType
	}
	return TextProblem(column, s)
}

// TextProblem is GroupFieldProblem for a field already read as a string.
func TextProblem(column, s string) string {
	bound, known := groupFieldBounds[column]
	if !known {
		return ""
	}
	n := len(s)
	if bound.runes {
		n = utf8.RuneCountInString(s)
	}
	if n > bound.max {
		return column + ": " + ReasonFieldTooLong + " (at most " + strconv.Itoa(bound.max) + ")"
	}
	return ""
}

// FlagValue is a flag's value, 0 or 1, from a JSON boolean or the number 0 or
// 1; -1 for anything else.
func FlagValue(v interface{}) int {
	switch t := v.(type) {
	case bool:
		if t {
			return 1
		}
		return 0
	case float64:
		if t == 0 || t == 1 {
			return int(t)
		}
	}
	return -1
}

// FieldProblemReason is the reason a GroupFieldProblem names — too long, or of
// the wrong type — for the refusal's details.
func FieldProblemReason(problem string) string {
	if strings.Contains(problem, ReasonFieldTooLong) {
		return ReasonFieldTooLong
	}
	return ReasonFieldType
}
