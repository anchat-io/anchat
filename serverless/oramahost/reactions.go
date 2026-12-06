package oramahost

import "strings"

// ReactionsOfMessagesOp reads every reaction row of the messages `ids` names —
// the removed ones included (migration 0135). The pages a
// device catches up from (the sync-backfill snapshot, messages-history) carry
// the rows as the server keeps them, and a removal the device missed is the
// row `removed = 1` at its seq: a read that left those out would hand the
// device the reaction it never learned was taken back. One read for both pages.
func ReactionsOfMessagesOp(ids []interface{}) DBOp {
	ph := make([]string, len(ids))
	for i := range ph {
		ph[i] = "?"
	}
	return Query(`SELECT * FROM message_reactions WHERE message_id IN (`+strings.Join(ph, ",")+`)`, ids...)
}
