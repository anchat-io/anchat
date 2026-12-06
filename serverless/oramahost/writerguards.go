package oramahost

import "time"

// THE RIGHT TO A WRITE IS JUDGED IN ITS COMMIT.
//
// A reaction, a read cursor, a pin, a delete: each read the caller's
// membership or admin role BEFORE its commit and wrote on that read. A member
// removed, or an admin demoted, between the two was let through. The early
// read stays — it names the common refusal and spends nothing — and the commit
// guard is the authority (memberguard.go is the member half shared with
// message.create, adminguard.go the admin half; these are what those writes
// need besides them).

// RefuseUnless is the refusal of a write guarded by `c` and a guard of its
// own: AUTH_FORBIDDEN-style `code` for `reason` when `c` does not hold,
// `otherwise` when it did (its own guard refused).
func RefuseUnless(c Cond, code, reason string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN NOT `+c.SQL+` THEN `+RefusalSQL(code, reason)+` ELSE `+other+` END`,
		append(append([]interface{}{}, c.Args...), otherArgs...)...)
}

// MemberRefusal is the refusal of a write guarded by MemberStands and its own
// guard: not a participant (ReasonNotAParticipant), else `otherwise`. For a
// write a block does not close (a retraction: removing one's own reaction,
// moving one's own read cursor); a write a block closes uses
// MemberWriteRefusal.
func MemberRefusal(conversationID, userID string, otherwise Answer) Answer {
	return RefuseUnless(MemberStands(conversationID, userID), "AUTH_FORBIDDEN", ReasonNotAParticipant, otherwise)
}

// StampProblem says what is wrong with a client's own time stamp `value` of
// the field `field` (a deletion's, a reaction's, a pin's, a read's), or ""
// when it can be stored. The rule is SentAtProblem's, for the same reasons:
// every device stores and shows the value as it came, and orders by it as a
// string, so it has the one layout the client stamps
// (`Date.prototype.toISOString`) and leads the server's clock by minutes at
// most. Only the future is bounded: an action taken offline is flushed later
// with the time it was taken.
func StampProblem(field, value string, now time.Time) string {
	if value == "" {
		return field + " required"
	}
	t, err := time.Parse(SentAtLayout, value)
	if err != nil || t.UTC().Format(SentAtLayout) != value {
		return field + " must be UTC ISO-8601 with milliseconds"
	}
	if t.Sub(now) > MaxSentAtLead {
		return field + " is in the future"
	}
	return ""
}

// MaxReactionEmojiBytes bounds a reaction's emoji. The emoji
// is the one plaintext a reaction carries — stored, put on the conversation's
// events and the owner's feed — so an unbounded one is a channel for anything
// and an amplifier. The longest emoji a person picks (a family of four with
// skin tones: four 8-byte people joined by three 3-byte joiners, 41 bytes; a
// subdivision flag's tag sequence, 28) fits with room to spare.
const MaxReactionEmojiBytes = 64

// ReactionEmojiProblem says what is wrong with a reaction's emoji, or "".
func ReactionEmojiProblem(emoji string) string {
	if emoji == "" {
		return "emoji required"
	}
	if len(emoji) > MaxReactionEmojiBytes {
		return "emoji too long"
	}
	return ""
}
