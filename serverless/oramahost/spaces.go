package oramahost

// Spaces — the shared rules of the space-* functions.
//
// A Space is a live group room carried by the SFU; these tables (migration
// 0088) are the authority on whether one is running, who hosts it, who holds a
// seat and when it has to end. Every change is an event on each member's feed
// topic, so a device learns it whether or not the group's chat is open, and
// holds the same rows locally.
//
// Seats are named by a random seat_key — never the device id — in everything a
// member receives (migration 0088).

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

// Space is one `spaces` row, as the functions read it.
type Space struct {
	SpaceID         string `json:"space_id"`
	ConversationID  string `json:"conversation_id"`
	HostUserID      string `json:"host_user_id"`
	HostTier        string `json:"host_tier"`
	MaxParticipants int    `json:"max_participants"` // 0 = no cap
	StartedAt       string `json:"started_at"`
	EndsAt          string `json:"ends_at"` // "" = no time limit
	EndedAt         string `json:"ended_at"`
	// Live is computed by the read: not ended, and not past its time limit.
	// A Space past `ends_at` is over even before space-reap writes it so.
	Live int `json:"live"`
}

// NowSQL is the server's clock as an ISO-8601 millisecond string — the format
// every *_at column of these tables holds, so the strings compare as times.
const NowSQL = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`

// SpaceDevicesPerUser bounds how many devices of one account sit in a Space.
// They share one seat, but each writes rows and events.
const SpaceDevicesPerUser = 3

// SpaceLimits is what a host's tier gives a Space: the seat cap and the time
// limit in minutes (0 = none). FREE cannot host (CanHostSpace).
// PREMIUM 4 seats including the host and 60
// minutes; VIP no time limit and as many as the SFU takes (its cap is 100).
func SpaceLimits(tier string) (maxParticipants int, minutes int) {
	if tier == "VIP" {
		return 100, 0
	}
	return 4, 60
}

// CanHostSpace — only a paid tier hosts. Joining is open to every member.
func CanHostSpace(tier string) bool { return RequiresPaidTier(tier) }

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// IsUUID — a Space id is the client's, and it is also the SFU room id and a
// call-history id, so it must be a UUID and nothing that could name something
// else.
func IsUUID(s string) bool { return uuidRe.MatchString(s) }

// NewSeatKey names a device's seat the first time it takes one in a Space. It
// is random, not derived: device ids are served to every member in the rosters
// and are not unique across accounts, so a key computed from them would let a
// member map seats to devices — or claim a victim's key first and lock that
// device out. The server finds the seat again by (space, user, device).
func NewSeatKey() (string, bool) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", false
	}
	return hex.EncodeToString(b[:]), true
}

// MySeat is the caller device's seat in a Space, if it ever took one.
type MySeat struct {
	Found   bool
	SeatKey string
	// Held — the seat is taken now (not left).
	Held bool
	// JustLeft — freed less than 2 s ago: a rejoin waits, so join/leave cannot
	// be cycled into an announcement to every member at the gateway's rate.
	JustLeft bool
	// Kicked — its owner was removed from this Space.
	Kicked bool
	// SessionDeviceID — the session (the gateway's `did`) the seat admitted to
	// the room; "" for a seat taken before 0146.
	SessionDeviceID string
}

// SeatOf reads the seat of `deviceID` of `userID` in a Space. ok=false when the
// read failed.
func SeatOf(spaceID, userID, deviceID string) (MySeat, bool) {
	var rows []struct {
		SeatKey         string  `json:"seat_key"`
		Held            int     `json:"held"`
		JustLeft        int     `json:"just_left"`
		Kicked          int     `json:"kicked"`
		SessionDeviceID *string `json:"session_device_id"`
	}
	if !DBQueryInto(
		`SELECT seat_key, session_device_id,
		        CASE WHEN left_at IS NULL THEN 1 ELSE 0 END AS held,
		        CASE WHEN left_at IS NOT NULL
		              AND left_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 seconds')
		             THEN 1 ELSE 0 END AS just_left,
		        CASE WHEN kicked_at IS NULL THEN 0 ELSE 1 END AS kicked
		 FROM space_participants
		 WHERE space_id = ? AND user_id = ? AND device_id = ? LIMIT 1`,
		[]interface{}{spaceID, userID, deviceID},
		&rows,
	) {
		return MySeat{}, false
	}
	if len(rows) == 0 {
		return MySeat{}, true
	}
	r := rows[0]
	seat := MySeat{Found: true, SeatKey: r.SeatKey, Held: r.Held == 1,
		JustLeft: r.JustLeft == 1, Kicked: r.Kicked == 1}
	if r.SessionDeviceID != nil {
		seat.SessionDeviceID = *r.SessionDeviceID
	}
	return seat, true
}

// GroupRole is the caller's role in the GROUP conversation, or "" when they are
// not an accepted member of it or it is not a group. ok=false when the lookup
// failed: "could not tell" is not "not a member", and must not be answered as
// a refusal (or, on a heartbeat, as a lost seat).
func GroupRole(conversationID, userID string) (role string, ok bool) {
	if conversationID == "" || userID == "" {
		return "", true
	}
	var rows []struct {
		Role string `json:"role"`
	}
	if !DBQueryInto(
		`SELECT p.role FROM conversation_participants p
		 JOIN conversations c ON c.conversation_id = p.conversation_id
		 WHERE p.conversation_id = ? AND p.user_id = ? AND p.left_at IS NULL
		   AND (p.acceptance_status IS NULL OR p.acceptance_status = 'ACCEPTED')
		   AND c.conversation_type = 'GROUP'
		 LIMIT 1`,
		[]interface{}{conversationID, userID},
		&rows,
	) {
		return "", false
	}
	if len(rows) == 0 {
		return "", true
	}
	if rows[0].Role == "" {
		return "MEMBER", true
	}
	return rows[0].Role, true
}

// IsGroupAdmin — OWNER or ADMIN.
func IsGroupAdmin(role string) bool { return role == "OWNER" || role == "ADMIN" }

// Moderates — the host, or an OWNER/ADMIN of the group; either way still a
// member of it. A host who left the group keeps no power over the Space.
// ok=false when membership could not be read.
func Moderates(s Space, userID string) (may bool, ok bool) {
	role, ok := GroupRole(s.ConversationID, userID)
	if !ok || role == "" {
		return false, ok
	}
	return userID == s.HostUserID || IsGroupAdmin(role), true
}

// EndIfPastLimit ends a Space whose time limit has passed but that space-reap
// has not ended yet, at the limit, TIME_LIMIT — so nothing treats it as live
// in the meantime (a new start blocked by it, an end recorded as the host's).
// ended=true when the Space is over after the call.
func EndIfPastLimit(s Space) (ended bool, err error) {
	if s.EndedAt != "" {
		return true, nil
	}
	if s.Live == 1 || s.EndsAt == "" {
		return false, nil
	}
	if _, err := EndSpace(s, "TIME_LIMIT", s.EndsAt); err != nil {
		return false, err
	}
	return true, nil
}

// LoadSpace reads one Space. found=false when there is none; ok=false when the
// read failed — the two are never the same answer.
func LoadSpace(spaceID string) (s Space, found bool, ok bool) {
	var rows []Space
	if !DBQueryInto(
		`SELECT space_id, conversation_id, host_user_id, host_tier,
		        COALESCE(max_participants, 0) AS max_participants,
		        started_at, COALESCE(ends_at, '') AS ends_at,
		        COALESCE(ended_at, '') AS ended_at,
		        CASE WHEN ended_at IS NULL
		              AND (ends_at IS NULL OR ends_at > `+NowSQL+`)
		             THEN 1 ELSE 0 END AS live
		 FROM spaces WHERE space_id = ? LIMIT 1`,
		[]interface{}{spaceID},
		&rows,
	) {
		return Space{}, false, false
	}
	if len(rows) == 0 {
		return Space{}, false, true
	}
	return rows[0], true, true
}

// LiveSpaceOf is the not-yet-ended Space of a group, if any.
func LiveSpaceOf(conversationID string) (s Space, found bool, ok bool) {
	var rows []struct {
		SpaceID string `json:"space_id"`
	}
	if !DBQueryInto(
		`SELECT space_id FROM spaces
		 WHERE conversation_id = ? AND ended_at IS NULL LIMIT 1`,
		[]interface{}{conversationID},
		&rows,
	) {
		return Space{}, false, false
	}
	if len(rows) == 0 {
		return Space{}, false, true
	}
	return LoadSpace(rows[0].SpaceID)
}

// SpaceSeat is one participant row, as the functions read it.
type SpaceSeat struct {
	SeatKey   string `json:"seat_key"`
	UserID    string `json:"user_id"`
	HasLeft   int    `json:"has_left"`
	WasKicked int    `json:"was_kicked"`
}

// SpaceSeatsOf reads every participant row of a Space.
func SpaceSeatsOf(spaceID string) ([]SpaceSeat, bool) {
	var rows []SpaceSeat
	if !DBQueryInto(
		`SELECT seat_key, user_id,
		        CASE WHEN left_at IS NULL THEN 0 ELSE 1 END AS has_left,
		        CASE WHEN kicked_at IS NULL THEN 0 ELSE 1 END AS was_kicked
		 FROM space_participants WHERE space_id = ?`,
		[]interface{}{spaceID},
		&rows,
	) {
		return nil, false
	}
	return rows, true
}

// SeatedUsers is the set of users holding a seat (a device of theirs in the
// room). The cap counts USERS: a second device of one account takes no seat.
func SeatedUsers(seats []SpaceSeat) map[string]bool {
	out := map[string]bool{}
	for _, s := range seats {
		if s.HasLeft == 0 {
			out[s.UserID] = true
		}
	}
	return out
}

// WasKicked — the user was removed from this Space and may not come back.
func WasKicked(seats []SpaceSeat, userID string) bool {
	for _, s := range seats {
		if s.UserID == userID && s.WasKicked == 1 {
			return true
		}
	}
	return false
}

// SeatRefusal is why `userID` may not take the seat `seatKey` now ("" for a
// device taking its first seat), as an ack code and message, or "" when they
// may. The host always may: a Space's seats
// count the host, and the host's is held for them, so members filling the
// others can never lock the host out of their own Space.
func SeatRefusal(s Space, seats []SpaceSeat, userID, seatKey string) (string, string) {
	if WasKicked(seats, userID) {
		return "KICKED", "you were removed from this Space"
	}
	devices := 0
	for _, seat := range seats {
		if seat.UserID == userID && seat.HasLeft == 0 && seat.SeatKey != seatKey {
			devices++
		}
	}
	if devices >= SpaceDevicesPerUser {
		return "TOO_MANY_DEVICES", "too many of your devices are in this Space"
	}
	if userID == s.HostUserID || s.MaxParticipants == 0 {
		return "", ""
	}
	seated := SeatedUsers(seats)
	if seated[userID] {
		return "", ""
	}
	others := 0
	for u := range seated {
		if u != s.HostUserID {
			others++
		}
	}
	if others >= s.MaxParticipants-1 {
		return "SPACE_FULL", "this Space is full"
	}
	return "", ""
}

// spaceFanOutChunk bounds one transaction's feed topics, as message-create does.
const spaceFanOutChunk = 20

// SpaceCommit writes `rowOps` and a `space.*` event on every member's feed —
// the first chunk of feeds in the SAME transaction as the rows — and wakes the
// feeds that got it.
//
// `guard` is an SQL condition (with `guardArgs`) that holds exactly when the
// row change this call is about actually landed — "our seat row, with our
// joined_at, exists". The events in the first transaction are written only
// WHERE it holds, and it is read back at the end of that same transaction, so
// a join that lost the last seat to a concurrent one, or an end that another
// end beat, announces nothing. Rows guarded by a condition in their own WHERE
// clause (a cap, "not already ended") are what make the guard meaningful. Two
// identical calls in the same millisecond can both pass — a duplicate event a
// receiver applies twice to the same effect.
//
// Returns applied=false when the guard did not hold (the caller says why), and
// an error when the transaction did not commit. Feed chunks after the first
// are written after it, unguarded (the change is known to have landed); one
// that fails is logged — those members catch up on the Space's next event, and
// the LIVE read treats a Space past its time as over regardless.
//
// The event carries the full state receivers store (`data`), not ids. A seq
// allocated where the guard failed is left unused: receivers step over gaps.
func SpaceCommit(
	conversationID string,
	rowOps []DBOp,
	guard string,
	guardArgs []interface{},
	eventType string,
	data map[string]interface{},
) (bool, error) {
	members, ok := spaceMembers(conversationID)
	if !ok {
		// Nothing written: a change nobody hears is a change the members'
		// devices never learn of.
		return false, &DBError{Op: "db_query", Code: DBCodeUnavailable,
			Message: "could not read the group's members"}
	}
	topics := spaceFeedsSubjectFirst(members, data)
	now := NowMillis()
	seqs := map[string]uint64{}

	first := topics
	if len(first) > spaceFanOutChunk {
		first = topics[:spaceFanOutChunk]
	}
	ops := append([]DBOp{}, rowOps...)
	if len(first) > 0 {
		ops = append(ops, SeqAllocOpsMany(first)...)
		for _, t := range first {
			ops = append(ops, GuardedEventOp(t, eventType, data, guard, guardArgs))
		}
	}
	appliedIdx := len(ops)
	ops = append(ops, Query(`SELECT CASE WHEN `+guard+` THEN 1 ELSE 0 END AS applied`, guardArgs...))
	fetchIdx := -1
	if len(first) > 0 {
		fetchIdx = len(ops)
		ops = append(ops, SeqFetchAllOp(first))
	}
	res, err := DBTransaction(ops)
	if err != nil {
		return false, err
	}
	if !RowFlag(res.At(appliedIdx), "applied") {
		return false, nil
	}
	if fetchIdx >= 0 {
		for t, s := range ExtractSeqs(res.At(fetchIdx)) {
			seqs[t] = s
		}
	}

	for start := spaceFanOutChunk; start < len(topics); start += spaceFanOutChunk {
		end := start + spaceFanOutChunk
		if end > len(topics) {
			end = len(topics)
		}
		chunk := topics[start:end]
		cops := SeqAllocOpsMany(chunk)
		for _, t := range chunk {
			cops = append(cops, AppendEventOp(t, eventType, data))
		}
		idx := len(cops)
		cops = append(cops, SeqFetchAllOp(chunk))
		cres, cerr := DBTransaction(cops)
		if cerr != nil {
			LogError("space: " + eventType + " fan-out chunk failed: " + cerr.Error())
			continue
		}
		for t, s := range ExtractSeqs(cres.At(idx)) {
			seqs[t] = s
		}
	}

	ids := map[string]string{"conversation_id": conversationID}
	if id, ok := data["space_id"].(string); ok {
		ids["space_id"] = id
	}
	msgs := make([]TopicMessage, 0, len(topics))
	for _, t := range topics {
		s := seqs[t]
		if s == 0 {
			continue
		}
		msgs = append(msgs, TopicMessage{Topic: t, Data: WrapWake(t, WakeUp{
			Topic: t, Seq: s, Type: eventType, IDs: ids, ServerTimestamp: now,
		})})
	}
	if len(msgs) > 0 {
		PubSubPublishBatch(msgs)
	}
	return true, nil
}

// spaceFeedsSubjectFirst is the members' feeds with the event's subject's
// first — the person a kick removes (`target_user_id`), the one whose seat a
// leave frees (`user_id`) — so their feed is always in the first chunk, the
// one written in the change's own transaction. That event is the
// named notice of the end of their partyhood in the Space: signaling-relay
// stops delivering the room's frames to them at the same commit, and their
// device must hear why. A member past the first chunk is written after it; the
// person the change is about never is.
func spaceFeedsSubjectFirst(members []string, data map[string]interface{}) []string {
	subjects := map[string]bool{}
	for _, k := range []string{"target_user_id", "user_id"} {
		if uid, ok := data[k].(string); ok && uid != "" {
			subjects[uid] = true
		}
	}
	topics := make([]string, 0, len(members))
	rest := make([]string, 0, len(members))
	for _, uid := range members {
		if subjects[uid] {
			topics = append(topics, "user/"+uid+"/feed")
		} else {
			rest = append(rest, "user/"+uid+"/feed")
		}
	}
	return append(topics, rest...)
}

// spaceMembers is every accepted member of the group — ok=false when the read
// failed, which GetConversationParticipantUserIDs would report as "nobody".
func spaceMembers(conversationID string) ([]string, bool) {
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(
		`SELECT user_id FROM conversation_participants
		 WHERE conversation_id = ? AND left_at IS NULL
		   AND (acceptance_status IS NULL OR acceptance_status = 'ACCEPTED')`,
		[]interface{}{conversationID},
		&rows,
	) {
		return nil, false
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.UserID)
	}
	return out, true
}

// RowFlag is whether the first row of a query result holds a true `column`
// (1, or true) — the applied flag a guarded commit reads back.
func RowFlag(r DBOpResult, column string) bool {
	if len(r.Rows) == 0 {
		return false
	}
	switch v := r.Rows[0][column].(type) {
	case float64:
		return v == 1
	case int64:
		return v == 1
	case int:
		return v == 1
	case json.Number:
		return v.String() == "1"
	case string:
		return v == "1"
	}
	return false
}

// PlusMinutes adds minutes to an ISO-8601 time in the format NowSQL writes.
func PlusMinutes(iso string, minutes int) (string, bool) {
	t, err := time.Parse(time.RFC3339Nano, iso)
	if err != nil {
		return "", false
	}
	return t.Add(time.Duration(minutes) * time.Minute).UTC().Format("2006-01-02T15:04:05.000Z"), true
}

// EndSpace ends a live Space for `reason` (HOST, ADMIN, TIME_LIMIT, EMPTY) at
// `endedAt`: the row and every seat still held, then `space.ended` to every
// member (its history is each device's own). applied=false
// when it had already ended.
// A time limit ends at the limit, not when space-reap noticed it.
func EndSpace(s Space, reason, endedAt string) (bool, error) {
	ops := []DBOp{
		Exec(`UPDATE spaces SET ended_at = ?, end_reason = ?
		      WHERE space_id = ? AND ended_at IS NULL`, endedAt, reason, s.SpaceID),
		Exec(`UPDATE space_participants SET left_at = ?, hand_raised_at = NULL, on_stage_at = NULL
		      WHERE space_id = ? AND left_at IS NULL`, endedAt, s.SpaceID),
	}
	s.EndedAt = endedAt
	row := SpaceRow(s)
	row["end_reason"] = reason
	applied, err := SpaceCommit(s.ConversationID, ops,
		`EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND ended_at = ? AND end_reason = ?)`,
		[]interface{}{s.SpaceID, endedAt, reason},
		"space.ended", row)
	if err != nil || !applied {
		return applied, err
	}
	// The end stands whatever the SFU answers: every app leaves on
	// `space.ended`. A person not let go here is owed, for space-reap.
	if err := SettleSpaceRoom(s); err != nil {
		LogError("EndSpace: " + err.Error())
	}
	return applied, nil
}

// EndIfHostGone ends a live Space whose host has held a seat and holds none
// now: the host leaving is the end for everyone —
// by the button, a killed app (freed SILENT), or leaving the group (REMOVED). A
// Space whose host has not taken a seat yet (just started) is left alone; the
// EMPTY rule ends one nobody ever joined. ended=true when it ended here.
func EndIfHostGone(s Space) (bool, error) {
	if s.EndedAt != "" {
		return false, nil
	}
	var rows []struct {
		Seats int `json:"seats"`
		Held  int `json:"held"`
	}
	if !DBQueryInto(
		`SELECT COUNT(*) AS seats,
		        COALESCE(SUM(CASE WHEN left_at IS NULL THEN 1 ELSE 0 END), 0) AS held
		 FROM space_participants WHERE space_id = ? AND user_id = ?`,
		[]interface{}{s.SpaceID, s.HostUserID},
		&rows,
	) || len(rows) == 0 {
		return false, &DBError{Op: "db_query", Code: DBCodeUnavailable,
			Message: "could not read the host's seats"}
	}
	if rows[0].Seats == 0 || rows[0].Held > 0 {
		return false, nil
	}
	return EndSpace(s, "HOST", NowIso())
}

// SpaceRow is the event payload for a Space's own state — what a device stores.
func SpaceRow(s Space) map[string]interface{} {
	return map[string]interface{}{
		"space_id":         s.SpaceID,
		"conversation_id":  s.ConversationID,
		"host_user_id":     s.HostUserID,
		"host_tier":        s.HostTier,
		"max_participants": nullableInt(s.MaxParticipants),
		"started_at":       s.StartedAt,
		"ends_at":          nullableString(s.EndsAt),
		"ended_at":         nullableString(s.EndedAt),
	}
}

func nullableInt(v int) interface{} {
	if v == 0 {
		return nil
	}
	return v
}

func nullableString(v string) interface{} {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return v
}

// SpaceSeatRow is one held seat, as a joining device stores it.
type SpaceSeatRow struct {
	SeatKey        string      `json:"seat_key"`
	UserID         string      `json:"user_id"`
	JoinedAt       string      `json:"joined_at"`
	HandRaisedAt   interface{} `json:"hand_raised_at"`   // null = hand down
	HandChangedAt  interface{} `json:"hand_changed_at"`  // null = never changed
	OnStageAt      interface{} `json:"on_stage_at"`      // null = off the stage
	StageChangedAt interface{} `json:"stage_changed_at"` // null = never changed
}

// SpaceHeldSeatsOf is every seat held now — what a device joining stores, so
// its copy is the server's, seat by seat.
func SpaceHeldSeatsOf(spaceID string) ([]SpaceSeatRow, bool) {
	var rows []SpaceSeatRow
	if !DBQueryInto(
		`SELECT seat_key, user_id, joined_at, hand_raised_at, hand_changed_at,
		        on_stage_at, stage_changed_at
		 FROM space_participants
		 WHERE space_id = ? AND left_at IS NULL
		 ORDER BY joined_at`,
		[]interface{}{spaceID},
		&rows,
	) {
		return nil, false
	}
	return rows, true
}

// LeaveSeat frees one seat and tells every member (`space.participant_left`).
// `reason` is LEFT (the device said so), SILENT (it stopped answering) or
// REMOVED (its owner is no longer a member of the group, or the device was
// removed from the account) — the last two from space-reap, and REMOVED also
// from the roster writers that remove a device (FreeRevokedSeats). applied=false
// when the seat was already free, or, for SILENT, when the device answered
// since it was read (a heartbeat, a join). The caller settles the room after
// it (SettleRoom).
func LeaveSeat(s Space, userID, seatKey, reason string) (bool, error) {
	leftAt := NowIso()
	quiet := ""
	if reason == "SILENT" {
		quiet = ` AND last_seen_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')`
	}
	ops := []DBOp{Exec(
		`UPDATE space_participants SET left_at = ?, hand_raised_at = NULL, on_stage_at = NULL
		 WHERE space_id = ? AND seat_key = ? AND user_id = ? AND left_at IS NULL`+quiet,
		leftAt, s.SpaceID, seatKey, userID,
	)}
	return SpaceCommit(s.ConversationID, ops,
		`EXISTS (SELECT 1 FROM space_participants
		         WHERE space_id = ? AND seat_key = ? AND left_at = ?)`,
		[]interface{}{s.SpaceID, seatKey, leftAt},
		"space.participant_left",
		map[string]interface{}{
			"space_id":        s.SpaceID,
			"conversation_id": s.ConversationID,
			"user_id":         userID,
			"seat_key":        seatKey,
			"left_at":         leftAt,
			"reason":          reason,
		})
}

// SpaceStageSeats is how many people besides the host the stage holds (the
// panel the host brings people up to).
const SpaceStageSeats = 3

// StageOf is whether `userID` holds a seat in the Space and whether a seat of
// theirs is on the stage. ok=false when the read failed.
func StageOf(spaceID, userID string) (seated bool, onStage bool, ok bool) {
	var rows []struct {
		Held    int `json:"held"`
		OnStage int `json:"on_stage"`
	}
	if !DBQueryInto(
		`SELECT COUNT(*) AS held,
		        COALESCE(SUM(CASE WHEN on_stage_at IS NULL THEN 0 ELSE 1 END), 0) AS on_stage
		 FROM space_participants
		 WHERE space_id = ? AND user_id = ? AND left_at IS NULL`,
		[]interface{}{spaceID, userID},
		&rows,
	) || len(rows) == 0 {
		return false, false, false
	}
	return rows[0].Held > 0, rows[0].OnStage > 0, true
}

// StageCount is how many people other than the host and `exceptUserID` are on
// the stage now. ok=false when the read failed.
func StageCount(s Space, exceptUserID string) (int, bool) {
	var rows []struct {
		N int `json:"n"`
	}
	if !DBQueryInto(
		`SELECT COUNT(DISTINCT user_id) AS n FROM space_participants
		 WHERE space_id = ? AND left_at IS NULL AND on_stage_at IS NOT NULL
		   AND user_id NOT IN (?, ?)`,
		[]interface{}{s.SpaceID, s.HostUserID, exceptUserID},
		&rows,
	) || len(rows) == 0 {
		return 0, false
	}
	return rows[0].N, true
}

// PersonStage is a person's place on the stage over the seats they hold now:
// what a seat joining for them takes, so one person's seats never disagree
// (a device joining while they are on the stage is on it too). nil, nil when
// they hold no seat or were never on it. ok=false when the read failed.
func PersonStage(spaceID, userID string) (onStageAt interface{}, changedAt interface{}, ok bool) {
	var rows []struct {
		OnStageAt string `json:"on_stage_at"`
		ChangedAt string `json:"stage_changed_at"`
	}
	if !DBQueryInto(
		`SELECT COALESCE(MAX(on_stage_at), '') AS on_stage_at,
		        COALESCE(MAX(stage_changed_at), '') AS stage_changed_at
		 FROM space_participants
		 WHERE space_id = ? AND user_id = ? AND left_at IS NULL`,
		[]interface{}{spaceID, userID},
		&rows,
	) || len(rows) == 0 {
		return nil, nil, false
	}
	return nullableString(rows[0].OnStageAt), nullableString(rows[0].ChangedAt), true
}
