package oramahost

// A PARTICIPANT ROW CARRIES THE SEQ OF THE EVENT THAT CHANGED IT.
//
// Clients keep membership as last-writer-wins on `server_seq`, and every event
// that changes a member's row tells them the conversation topic's seq it was
// announced at. The row on the server must say the same — the backfill and the
// participants snapshot hand clients the row's own `server_seq`, and a row whose
// seq did not move with its role or its membership reads older than an event a
// device already applied, so the device could not tell a missed change from a
// stale one. (The interim answer, an unguarded role write on the backfill path,
// is gone with this.)
//
// So a write that changes membership or role allocates the conversation topic's
// next seq IN ITS OWN COMMIT, before the write, stamps the row with it
// (RowSeqSQL), and is announced at exactly that seq. A room's rows stand on the
// ROOM's topic, never the parent group's: every change to them is announced
// there.
//
// Deliberately not stamped, each because no device compares the row again:
//   - terminal departures with no event on the row's topic — a deleted group's
//     rooms (ConversationDeleteOps), a deleted room (room-delete), a vanished
//     account (account-vanish: its own tombstone governs every device);
//   - writes that change neither membership nor role — read cursors (stamped
//     where they announce on the conversation topic, receipt-cursor-update),
//     seen cursors, Ghost Trail flags.

// RowSeqSQL is the conversation topic's seq allocated earlier in the same
// commit — for `server_seq = ` + RowSeqSQL() in a participant write, with the
// topic as its one argument.
func RowSeqSQL() string { return SeqRefSQL() }
