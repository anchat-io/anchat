package oramahost

// ONE WRITE, EVERY ROOM OF A GROUP, ONE COMMIT.
//
// A member admitted to a group is admitted to each of its rooms, and one who
// leaves leaves them all: a room's members are exactly its group's accepted
// members. That used to take a commit per room after the group's own, each
// announced after it commits — so a member stood in the group and not yet in
// its rooms, or out of the group and still in them, and a run that stopped
// half-way left it so until something happened to repeat it.
//
// Across makes those changes in the write's own commit. The rooms are chosen
// once, before anything changes, and marked (commit_marks, migration 0125);
// each marked room's topic gets a seq of its own in the commit; the change's
// statements, its events and its copies all read the marks; the commit deletes
// them before it ends. A fixed number of statements, however many rooms.

// Across is a set of conversations a write changes at once, each at a seq of
// its own topic, 'conversation/' || ref: the rows Refs selects, column `ref`
// (a conversation id) — read when the commit starts, before anything changes,
// and only where the write applies. Its Event, when it has one, goes to every
// marked topic. ClientWrite.Across builds its statements.
type Across struct {
	Name  string
	Refs  Cond
	Event AcrossEvent
}

// AcrossEvent is an event on each marked conversation's topic at its seq: its
// payload built from the rows (JSON, over the aliases of AcrossFrom and Joins,
// `server_seq` set to the topic's seq), and each topic woken after the commit
// with IDs (a json_object over the same aliases). JoinArgs are Joins' own.
type AcrossEvent struct {
	Type     string
	JSON     string
	Joins    string
	IDs      string
	JoinArgs []interface{}
}

// In is a condition for a statement of the change: the conversation
// `refExpr` names is in the set `name`.
func (w ClientWrite) In(name, refExpr string) Cond {
	return Cond{refExpr + ` IN (SELECT ref FROM commit_marks WHERE key = ? AND name = ?)`,
		[]interface{}{w.key, name}}
}

// AcrossSeqOf is the seq the commit allocated on the topic of the
// conversation `refExpr` names, for a row the change stamps with it. No args.
func AcrossSeqOf(refExpr string) string {
	return `(SELECT next_seq FROM event_seq WHERE topic = 'conversation/' || ` + refExpr + `)`
}

// AcrossFrom is the FROM … WHERE of a statement over the set `name`: one row
// per marked conversation, `m.ref` its id, `m.topic` its topic, `s.next_seq`
// its seq, joined with `joins` (args `joinArgs`, before the set's own).
func (w ClientWrite) AcrossFrom(name, joins string, joinArgs ...interface{}) (string, []interface{}) {
	return `FROM commit_marks m JOIN event_seq s ON s.topic = m.topic ` + joins + `
	        WHERE m.key = ? AND m.name = ?`,
		append(append([]interface{}{}, joinArgs...), w.key, name)
}

// AcrossCopy is the statements of a copy each conversation of the set `name`
// owes another topic
// — a member's feed — its topic, payload and wake ids built from the rows
// (`topic`, `json` and `ids` over the aliases of AcrossFrom and `joins`), one
// part a conversation, `order` (a digit) placing it among a conversation's
// copies to the same topic.
func (w ClientWrite) AcrossCopy(name, eventType, topic, json, ids, joins, order string, joinArgs ...interface{}) []DBOp {
	from, args := w.AcrossFrom(name, joins, joinArgs...)
	return w.OweRows("", Copy{Kind: CopyEvent, EventType: eventType}, RowData{
		Topic: topic, JSON: json, IDs: ids, From: from, Args: args,
		Part: `'` + name + `/' || m.ref || '/` + order + `'`,
	})
}

// Across is the set `a`'s statements: its marks and their seqs, for
// Write.Marks, and its event on each marked topic with the wake each is owed,
// for Write.Owe.
func (w ClientWrite) Across(a Across) (marks, events []DBOp) {
	return w.AcrossWhere(w.Applied(), a)
}

// AcrossWhere is Across marking the set only where `cond` holds.
func (w ClientWrite) AcrossWhere(cond Cond, a Across) (marks, events []DBOp) {
	return w.markOps(a, cond), w.acrossEventOps(a)
}

// markOps: the marks, then a seq on each marked topic.
func (w ClientWrite) markOps(a Across, applied Cond) []DBOp {
	insert := append([]interface{}{w.key, a.Name}, a.Refs.Args...)
	insert = append(insert, applied.Args...)
	return []DBOp{
		Exec(`INSERT INTO commit_marks (key, name, ref, topic)
		      SELECT DISTINCT ?, ?, r.ref, 'conversation/' || r.ref FROM (`+a.Refs.SQL+`) r
		      WHERE `+applied.SQL, insert...),
		Exec(`INSERT INTO event_seq (topic, next_seq)
		      SELECT topic, 0 FROM commit_marks WHERE key = ? AND name = ?
		      ON CONFLICT(topic) DO NOTHING`, w.key, a.Name),
		Exec(`UPDATE event_seq SET next_seq = next_seq + 1
		      WHERE topic IN (SELECT topic FROM commit_marks WHERE key = ? AND name = ?)`, w.key, a.Name),
	}
}

// acrossEventOps: the set's event on each marked topic, and the wake each is
// owed.
func (w ClientWrite) acrossEventOps(a Across) []DBOp {
	ev := a.Event
	if ev.Type == "" {
		return nil
	}
	from, args := w.AcrossFrom(a.Name, ev.Joins, ev.JoinArgs...)
	return []DBOp{
		Exec(`INSERT INTO events (topic, seq, type, data, server_timestamp)
		      SELECT t.topic, t.seq, ?, json_set(t.data, '$.server_seq', t.seq), (unixepoch('now') * 1000)
		      FROM (SELECT m.topic AS topic, s.next_seq AS seq, `+ev.JSON+` AS data `+from+`) t`,
			append([]interface{}{ev.Type}, args...)...),
		Exec(`INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, `+owedCarryCols+`)
		      SELECT ?, ?, m.topic, 'wake', ?, '{}', `+ev.IDs+`, (unixepoch('now') * 1000), `+owedCarry+`
		      `+from,
			append(append([]interface{}{w.key, a.Name, ev.Type}, owedCarryArgs(w.key)...), args...)...),
	}
}
