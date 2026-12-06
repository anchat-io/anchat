package oramahost

import "time"

// SentAtLayout is the one shape a message's `sent_at` may take: what the client
// stamps (`Date.prototype.toISOString`, UTC, milliseconds).
const SentAtLayout = "2006-01-02T15:04:05.000Z"

// MaxSentAtLead is how far ahead of the server's clock a sender's `sent_at` may
// be. A phone's clock runs a little fast; minutes, not hours.
const MaxSentAtLead = 10 * time.Minute

// SentAtProblem says what is wrong with a sender's `sent_at`, or "" when it can
// be stored.
//
// WHY THE SERVER JUDGES A VALUE THE CLIENT OWNS. `sent_at` is the sender's to
// state (the client owns event time), and every device ORDERS and DISPLAYS by
// it. Read state no longer depends on it — cursors and unread counts compare
// `created_seq`, which the server assigns (migration 0067); before that, a date
// in the year 9999 pinned every reader's cursor for good. What is
// left for a far-future date to break is where a message sits in
// the chat and the chat list: one dated ahead stays at the bottom, above every
// later message, for as long as its date is ahead. Bounding the lead to minutes
// bounds that to minutes.
//
// Only the future is bounded. A message written offline is flushed hours later
// with the time it was written, and it is shown at the time it was written.
//
// The exact layout, not merely "parses": `sent_at` values are compared as
// strings wherever the chat sorts by them, on the server and on devices alike,
// and only one fixed shape sorts in time order.
func SentAtProblem(sentAt string, now time.Time) string {
	if sentAt == "" {
		return "sent_at required"
	}
	t, err := time.Parse(SentAtLayout, sentAt)
	if err != nil || t.UTC().Format(SentAtLayout) != sentAt {
		return "sent_at must be UTC ISO-8601 with milliseconds"
	}
	if t.Sub(now) > MaxSentAtLead {
		return "sent_at is in the future"
	}
	return ""
}
