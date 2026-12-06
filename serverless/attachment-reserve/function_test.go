//go:build !wasip1

// attachment.reserve judges an upload BEFORE a byte of it is sent: the sealed size the request states is an ANCHFILE v2 size (the
// server never learns the plaintext size), the tier's cap for one file and the
// storage quota (pinned bytes, claims and live reservations, all sealed bytes)
// hold, and the grant is recorded with the quota held again in its own commit.
// Executed against real SQLite by tests/specs/attachment-reserve-sql.test.ts
// (vectors_test.go writes the ops).
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const mb = 1024 * 1024

func body(sealed int64) string {
	return fmt.Sprintf(`{"attachment_id":"att-1","sealed_bytes":%d}`, sealed)
}

// reserve is the reservation of a file of `size` bytes of plaintext: its sealed
// size, the only size the request carries.
func reserve(size int64) string { return body(oh.SealedFileBytes(size)) }

// script answers, in order: the caller, the attachment's stored row, the
// reservations (holder, the caller's others), the tier (users, subscriptions),
// the pinned bytes.
func script(stored, reservations, tierRow, pinned string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-m"
	oh.Host.ClockMs = 1792764000000
	oh.Host.QueryResults = []string{
		`[{"user_id":"mallory","is_active":1}]`,
		stored,
		reservations,
		tierRow,
		`{"rows":[]}`,
		pinned,
	}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func plain() {
	script(`{"rows":[]}`, `{"rows":[{"holder":"","reserved":0}]}`, `{"rows":[]}`, `{"rows":[{"s":0}]}`)
}

func TestReserve_grantsAndRecordsItWithTheQuotaHeldInTheCommit(t *testing.T) {
	plain()
	ack := oh.RunMain(t, main, reserve(10*mb))
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, fmt.Sprintf(`"sealed_bytes":%d`, oh.SealedFileBytes(10*mb))) ||
		!strings.Contains(ack, fmt.Sprintf(`"expires_at":%d`, int64(1792764000000)+oh.ReservationTTLMs)) {
		t.Fatalf("a grant names what it reserved and until when; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO attachment_reservations")
	insert := oh.SQLOf(ops, "INSERT INTO attachment_reservations")
	// MUTATION: the quota judged only before the commit — two reserves sent at
	// once each pass against the same used amount.
	// The pinned bytes are the quota read's own expression, a
	// thumbnail counted with its file (oh.PinnedAttachmentBytesSQL).
	// MUTATION: the commit counting the files alone while the read counts the
	// thumbnails too.
	for _, part := range []string{oh.PinnedAttachmentBytesSQL, "COALESCE(ma.thumbnail_size, 0)", "SUM(r.sealed_bytes)", "r.expires_at > ?", "r.attachment_id <> ?", "<= ?"} {
		if !strings.Contains(insert, part) {
			t.Fatalf("the insert holds the quota in its commit (%s); got %s", part, insert)
		}
	}
	// MUTATION: another account's reservation of the id overwritten.
	if !strings.Contains(insert, "WHERE attachment_reservations.user_id = excluded.user_id") {
		t.Fatalf("a refresh is the holder's only; got %s", insert)
	}
	// MUTATION: no prune — expired rows pile up for good (no cron runs).
	if !strings.Contains(oh.SQLOf(ops, "DELETE FROM attachment_reservations WHERE user_id = ?"), "expires_at <= ?") {
		t.Fatal("the caller's expired reservations are pruned in the commit")
	}
	if !strings.Contains(oh.SQLOf(ops, "WHERE attachment_id IN (SELECT attachment_id FROM attachment_reservations"), "LIMIT ?") {
		t.Fatal("a bounded number of anyone's expired reservations go with it")
	}
}

func TestReserve_refusesBeforeAnyCommit(t *testing.T) {
	free := int64(50 * mb)
	// The smallest object above FREE's limit that a v2 file can have.
	over := oh.MaxSealedBytes("FREE") + 1
	for _, ok := oh.PaddedOfSealed(over); !ok; _, ok = oh.PaddedOfSealed(over) {
		over++
	}
	cases := []struct {
		name, body, want string
		setup            func()
	}{
		// MUTATION: the sealed size taken on the client's word — a size that is
		// not padded (the plaintext's own, say) states the plaintext size.
		{"a sealed size that is not padded", body(oh.SealedFileBytes(10) + 1), `"sealed_size_not_padded"`, plain},
		{"the plaintext size of a v1 file", body(10*mb + 73 + 160*16), `"sealed_size_not_padded"`, plain},
		{"no size", body(0), `"sealed_size_not_padded"`, plain},
		{"a negative size", body(-5), `"sealed_size_not_padded"`, plain},
		// MUTATION: the cap of the type, or none — the next v2 size above a
		// FREE file at its 50 MB cap.
		{"over the tier's cap", body(over), fmt.Sprintf(`"limit_bytes":%d`, free), plain},
		// MUTATION: the live reservations left out of the quota — two uploads
		// near the limit each pass against the pinned bytes alone.
		{"over the quota with what is reserved", reserve(10 * mb), `"storage_quota_exceeded"`, func() {
			script(`{"rows":[]}`, `{"rows":[{"holder":"","reserved":520000000}]}`, `{"rows":[]}`, `{"rows":[{"s":0}]}`)
		}},
		{"over the quota with what is pinned", reserve(10 * mb), `"storage_quota_exceeded"`, func() {
			script(`{"rows":[]}`, `{"rows":[{"holder":"","reserved":0}]}`, `{"rows":[]}`, `{"rows":[{"s":520000000}]}`)
		}},
		// MUTATION: another account's id reserved under the caller.
		{"an id another account reserved", reserve(10), `"taken"`, func() {
			script(`{"rows":[]}`, `{"rows":[{"holder":"alice","reserved":0}]}`, `{"rows":[]}`, `{"rows":[{"s":0}]}`)
		}},
		{"an id another account's message stores", reserve(10), `"taken"`, func() {
			script(`{"rows":[{"sender_id":"alice"}]}`, ``, ``, ``)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			c.setup()
			ack := oh.RunMain(t, main, c.body)
			if !strings.Contains(ack, c.want) || strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("refused final (%s) and nothing written; got %s tx=%v", c.want, ack, oh.Host.TxOps)
			}
		})
	}
}

// Every file within FREE's cap is reserved, padding and tags included: the
// file at the cap seals to the largest size the tier admits.
func TestReserve_aFileAtTheCapIsGranted(t *testing.T) {
	plain()
	// MUTATION: the plaintext cap compared with the sealed size.
	if ack := oh.RunMain(t, main, reserve(50*mb)); !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a FREE file of 50 MB is reserved; got %s", ack)
	}
}

func TestReserve_aFileStoredAlreadyNeedsNoReservation(t *testing.T) {
	script(`{"rows":[{"sender_id":"mallory"}]}`, ``, ``, ``)
	ack := oh.RunMain(t, main, reserve(10))
	if !strings.Contains(ack, `"already_stored":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a retry after the file was stored reserves nothing; got %s", ack)
	}
}

func TestReserve_aCommitThatLostTheRaceIsRefusedByWhatItLostTo(t *testing.T) {
	// The insert inserted nothing: between the reads and the commit, another
	// reservation took the quota, or another account took the id.
	lost := `{"committed":true,"results":[{"kind":"exec"},{"kind":"exec"},{"kind":"exec","rows_affected":0}]}`
	for name, c := range map[string]struct{ reread, want string }{
		"the quota":  {`{"rows":[{"holder":"","reserved":520000000}]}`, `"storage_quota_exceeded"`},
		"another id": {`{"rows":[{"holder":"alice","reserved":0}]}`, `"taken"`},
	} {
		plain()
		oh.Host.TxResults = []string{lost}
		oh.Host.QueryResults = append(oh.Host.QueryResults, c.reread, `{"rows":[{"s":0}]}`)
		ack := oh.RunMain(t, main, reserve(10*mb))
		// MUTATION: rows_affected unread — a reservation that was never recorded
		// answered as a grant, and the upload goes ahead on nothing.
		if strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, c.want) {
			t.Fatalf("%s: lost in the commit is refused by what it lost to; got %s", name, ack)
		}
	}
}
