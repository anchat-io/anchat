//go:build !wasip1

package oramahost

import "strings"

// GuardOf is the guard a commit's record judged — the `applied` expression of
// its idempotency_log insert, apart from the refusal built beside it — in the
// statements `ops`; "" when they hold no record. A test that a fact is the
// commit's AUTHORITY asks this, not the whole record: the refusal names the same
// fact, so the record's text holds it whether or not the guard does.
func GuardOf(ops []TxOp) string {
	record := SQLOf(ops, "INSERT INTO idempotency_log")
	const head = "VALUES (?, ?, ?, "
	i := strings.Index(record, head)
	if i < 0 {
		return ""
	}
	rest := record[i+len(head):]
	j := strings.Index(rest, ",\n\t\t         CASE WHEN ")
	if j < 0 {
		return ""
	}
	return rest[:j]
}
