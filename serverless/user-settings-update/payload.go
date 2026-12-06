package main

// settingsJSON is the `user-settings.updated` payload over `user_settings` as
// `s`: the settings row as the commit leaves it, every column a request can
// change and updated_at — the fields the client's settings apply reads, which
// a test holds. Its server_seq is the commit's stamp (oh.StampServerSeq). No
// arguments: it is placed inside ClientWrite.EventFrom. For wakesql.go, where
// the other payload expressions live.
func settingsJSON(s string) string {
	fields := `'user_id', ` + s + `.user_id`
	for _, c := range columns {
		// The pair code's tag is the server's, never the event's.
		if c == "invite_code_tag" {
			continue
		}
		fields += `, '` + c + `', ` + s + `.` + c
	}
	// The retired receipts switch, as Ghost Trail decides it: an older build
	// binds it into a column it cannot leave empty and gates its direct and
	// private-group receipts on it, so it follows the one flag and an account
	// left with the two disagreeing heals at its next settings event. Never the
	// stored column, which nothing writes any more.
	// And whether the server holds a pair code at this commit, never the code or
	// its tag: a clear reaches the owner's other devices as a fact of its own, so
	// a device drops a code the server dropped instead of keeping it.
	return `json_object(` + fields +
		`, 'read_receipts_enabled', CASE WHEN ` + s + `.ghost_trail_enabled = 1 THEN 0 ELSE 1 END` +
		`, 'invite_code_set', CASE WHEN ` + s + `.invite_code_tag IS NULL THEN 0 ELSE 1 END` +
		`, 'updated_at', ` + s + `.updated_at, 'server_timestamp', (unixepoch('now') * 1000))`
}
