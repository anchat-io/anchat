package oramahost

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
)

// EVERY COPY IS IN THE COMMIT; ONLY WHAT LEAVES THE DATABASE IS OWED.
//
// A change commits its own event and every copy of it other topics must hold
// — a member's feed, an inbox — in the same commit: each appended at its
// topic's next seq, set-based, so no commit grows in statements with a group. A topic's events are therefore in the order of the
// commits that wrote them, whatever path wrote them: a copy appended after its
// commit, by a retry or a sweep, could land behind a newer change to the same
// entity and undo it on every device that applies a topic in order. What the commit cannot do is reach outside the database:
// the wakes of the topics it appended to, a push trigger, a job on the storage
// network. Those are its fanout_owed rows (the transactional outbox), sent
// after it — by the change, by any later run of it, by fanout-sweep — a wake
// or a publish claimed once by deleting its row, a job run until it succeeds.

// Copy kinds (fanout_owed.kind, migration 0124).
const (
	// CopyEvent is appended to the topic's events at a seq of the topic's
	// own, in the change's commit, and its row left as the topic's wake
	// (AppendOwedEventsOps). No event row outlives the commit that wrote it.
	CopyEvent = "event"
	// CopyWake wakes a topic whose event the change's own commit appended
	// (a room's, Across): at most once, at the topic's seq when delivered.
	CopyWake = "wake"
	// CopyPublish is published to the topic as is, at most once — a push
	// trigger, which no device reads from an events log.
	CopyPublish = "publish"
)

// RowData is a payload the commit builds from rows as it wrote them: JSON, an
// SQL expression over the aliases of From — "FROM … WHERE …", whose arguments
// are Args. Never read after the commit (a payload read
// back after it carried another commit's state, at this one's seq). For a copy
// to many topics (ClientWrite.OweRows), Topic is the expression of each row's
// topic and IDs of its wake's ids. Topic, JSON, IDs and Part take no
// arguments: their values come from the rows (a join on a bound id, where one
// is needed).
type RowData struct {
	Topic string
	JSON  string
	IDs   string
	From  string
	Args  []interface{}
	// Part, for rows that owe one topic several copies (a room's to a
	// member's feed, one a room): the expression of each row's part, in place
	// of the copy's own.
	Part string
}

// Copy is what one copy a change owes is: its kind and type, its payload when
// it is the same for every topic (Data), the fields of it set inside the
// commit to the write's home seq (Stamp — the entity's own axis whichever topic
// delivers it), its wake's ids, and its Part: what tells apart, and orders,
// copies one change owes one topic ("" for one). Where it goes is the OweTo…
// call's. A plain value: the server SQL lint reads it from the code.
type Copy struct {
	Kind      string
	EventType string
	Data      map[string]interface{}
	IDs       map[string]string
	Stamp     Stamp
	Part      string
}

// owedTopicsPerStatement bounds one owed insert: one parameter a topic, well
// under SQLite's limit.
const owedTopicsPerStatement = 1000

// ONE ATTEMPT COUNT A CHANGE.
//
// The sweep counts attempts and backs off per change (SweepOwed, backOff,
// giveBack), but a change can gain rows after it has
// been tried — the groups of a vanish, each its own commit under one
// change_key; a device's prekey wake owed again after a refill while the last
// one is still unsent. A row added then used to start at attempts 0 with no
// wait: it counted from the beginning, reached the long wait later than the rest
// of its change, and backOff (which counts only the rows at the count it read)
// never touched it while the others stood higher. So EVERY statement that adds
// a row under a change_key takes the change's current count and wait from the
// rows it already has, in the same commit as the row itself: a change has one
// count and one wait. The writers are six — owedInsertOp, oweRowsOps,
// HomeWakeOp (here), the Across event wake (across.go), PrekeyLowOweSQL
// (prekeywake.go) and ArchiveWantOweSQL (archivewantwake.go) — and tests/specs/owed-sweep-overlap.test.ts finds any other
// by text. A change with no rows yet starts at 0, due at once.

// owedCarryCols are the two columns every insert into fanout_owed names after
// armed_at; owedCarry the values that go with them, bound to the change_key
// twice (owedCarryArgs).
const (
	owedCarryCols = `attempts, next_attempt_at`
	owedCarry     = `(SELECT COALESCE(MAX(attempts), 0) FROM fanout_owed WHERE change_key = ?),
		              (SELECT COALESCE(MAX(next_attempt_at), 0) FROM fanout_owed WHERE change_key = ?)`
)

func owedCarryArgs(changeKey string) []interface{} {
	return []interface{}{changeKey, changeKey}
}

// check: a copy built wrong is this code's fault and panics — tests meet it,
// never a client.
func (w ClientWrite) check(c Copy, home string) {
	switch c.Kind {
	case CopyEvent, CopyWake, CopyPublish, CopyJob:
	default:
		panic(w.op + ": copy " + c.EventType + ": unknown kind " + c.Kind)
	}
	if c.Stamp != 0 && home == "" {
		panic(w.op + ": copy " + c.EventType + ": a stamp with no home topic")
	}
}

func idsJSON(ids map[string]string) string {
	b, _ := json.Marshal(ids)
	return string(b)
}

// OweTo is the statements that record the copy `c` to each of `topics`,
// written only where the write applies — for Write.Owe. `home` is the write's
// home topic, whose seq a stamped copy carries.
func (w ClientWrite) OweTo(home string, c Copy, topics []string) []DBOp {
	w.check(c, home)
	return oweToOps(w.key, home, c, topics, w.Applied())
}

// oweToOps: OweTo under `changeKey`, written only where `applied` holds.
func oweToOps(changeKey, home string, c Copy, topics []string, applied Cond) []DBOp {
	data, _ := json.Marshal(c.Data)
	topics = distinct(topics)
	ops := make([]DBOp, 0, len(topics)/owedTopicsPerStatement+1)
	for start := 0; start < len(topics); start += owedTopicsPerStatement {
		end := start + owedTopicsPerStatement
		if end > len(topics) {
			end = len(topics)
		}
		rows := make([]string, 0, end-start)
		args := make([]interface{}, 0, end-start)
		for _, t := range topics[start:end] {
			rows = append(rows, "(?)")
			args = append(args, t)
		}
		ops = append(ops, owedInsertOp(changeKey, c, string(data), home,
			`SELECT column1 AS topic FROM (VALUES `+strings.Join(rows, ", ")+`)`, args, applied))
	}
	return ops
}

// OweToSelected is OweTo for the topics `topics` selects inside the commit —
// rows with a `topic` column: an audience read where the change is made.
func (w ClientWrite) OweToSelected(home string, c Copy, topics Cond) []DBOp {
	w.check(c, home)
	data, _ := json.Marshal(c.Data)
	return []DBOp{owedInsertOp(w.key, c, string(data), home, topics.SQL, topics.Args, w.Applied())}
}

// owedInsertOp: one owed row per topic `from` selects, the same payload each.
func owedInsertOp(changeKey string, c Copy, data, home, from string, fromArgs []interface{}, applied Cond) DBOp {
	body, bodyArgs := stampedExpr(`?`, []interface{}{data}, c.Stamp, home)
	args := []interface{}{changeKey, c.Part, c.Kind, c.EventType}
	args = append(args, bodyArgs...)
	args = append(args, idsJSON(c.IDs))
	args = append(args, owedCarryArgs(changeKey)...)
	args = append(args, fromArgs...)
	args = append(args, applied.Args...)
	return Exec(
		`INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, `+owedCarryCols+`)
		 SELECT DISTINCT ?, ?, t.topic, ?, ?, `+body+`, ?, (unixepoch('now') * 1000), `+owedCarry+`
		 FROM (`+from+`) t
		 WHERE `+applied.SQL,
		args...,
	)
}

// OweRows is the statements that record a copy for each row `rows` selects —
// its topic, payload, ids and part built by the commit from the rows as it
// wrote them — written only where the write applies. `c` gives its kind, type
// and stamp; its Data and IDs are the rows'.
func (w ClientWrite) OweRows(home string, c Copy, rows RowData) []DBOp {
	w.check(c, home)
	return oweRowsOps(w.key, home, c, rows, w.Applied())
}

// oweRowsOps: OweRows under `changeKey`, written only where `applied` holds —
// for a commit that is not a ClientWrite's own (a vanish's group part,
// GroupChange).
func oweRowsOps(changeKey, home string, c Copy, rows RowData, applied Cond) []DBOp {
	part, partArgs := `?`, []interface{}{c.Part}
	if rows.Part != "" {
		part, partArgs = rows.Part, nil
	}
	ids, idsArgs := `?`, []interface{}{idsJSON(c.IDs)}
	if rows.IDs != "" {
		ids, idsArgs = rows.IDs, nil
	}
	body, bodyArgs := stampedExpr(`t.data`, nil, c.Stamp, home)
	args := []interface{}{changeKey, c.Kind, c.EventType}
	args = append(args, bodyArgs...)
	args = append(args, owedCarryArgs(changeKey)...)
	args = append(args, partArgs...)
	args = append(args, idsArgs...)
	args = append(args, rows.Args...)
	args = append(args, applied.Args...)
	return []DBOp{Exec(
		`INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, `+owedCarryCols+`)
		 SELECT DISTINCT ?, t.part, t.topic, ?, ?, `+body+`, t.ids, (unixepoch('now') * 1000), `+owedCarry+`
		 FROM (SELECT `+part+` AS part, `+rows.Topic+` AS topic, `+rows.JSON+` AS data,
		              `+ids+` AS ids `+rows.From+`) t
		 WHERE `+applied.SQL,
		args...,
	)}
}

func distinct(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

// HomePart is the part of the wake a change owes the topic of its own event —
// sent before any other of its wakes.
const HomePart = "#home"

// HomeWakeOp owes `topic`, where the commit appended the change's own event,
// its wake — only where `applied` holds.
func HomeWakeOp(changeKey, topic, eventType string, ids map[string]string, applied Cond) DBOp {
	args := []interface{}{changeKey, HomePart, topic, eventType, idsJSON(ids)}
	args = append(args, owedCarryArgs(changeKey)...)
	args = append(args, applied.Args...)
	return Exec(
		`INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, `+owedCarryCols+`)
		 SELECT ?, ?, ?, 'wake', ?, '', ?, (unixepoch('now') * 1000), `+owedCarry+`
		 WHERE `+applied.SQL,
		args...,
	)
}

// HomeEventWhereAppended is the home event `e` of a commit that may append none
// (an EventFrom whose `from` selects no row: a departure that was a join
// request's end; a ban of someone who was in nothing): the event, and
// its wake owed only where the event was appended at the home seq. HomeWakeOp
// wakes the topic whatever the event did, and a wake names its type and ids —
// a member's socket heard of a departure the topic never held. For Write.Owe,
// first, with Write.Event left empty.
func (w ClientWrite) HomeEventWhereAppended(home string, e Event) []DBOp {
	appended := Cond{
		SQL:  `SELECT ? AS topic WHERE EXISTS (SELECT 1 FROM events WHERE topic = ? AND seq = ` + SeqRefSQL() + `)`,
		Args: []interface{}{home, home, home},
	}
	return append([]DBOp{e.Op}, w.OweToSelected(home,
		Copy{Kind: CopyWake, EventType: e.Type, IDs: e.IDs, Part: HomePart}, appended)...)
}

// owedChunk is how many wakes and triggers one claim commit carries: one
// statement each and the seqs' read, MaxBatchOps in all — and at most one
// publish each, so a chunk's wakes are one host batch (HostMaxPublishBatch).
const owedChunk = MaxBatchOps - 1

type owedRow struct {
	Part      string `json:"part"`
	Topic     string `json:"topic"`
	Kind      string `json:"kind"`
	EventType string `json:"event_type"`
	Data      string `json:"data"`
	IDs       string `json:"ids"`
}

// AppendOwedEventsOps appends, in the commit that owes them, every event copy
// `changeKey` owes: each topic's at the seqs following its own — several to
// one topic in the order of their parts — and leaves each row as the topic's
// wake, sent after the commit. Four statements, whatever the copies.
func AppendOwedEventsOps(changeKey string) []DBOp {
	const owed = `change_key = ? AND kind = 'event'`
	return []DBOp{
		Exec(`INSERT INTO event_seq (topic, next_seq) SELECT DISTINCT topic, 0 FROM fanout_owed WHERE `+owed+`
		      ON CONFLICT(topic) DO NOTHING`, changeKey),
		Exec(`INSERT INTO events (topic, seq, type, data, server_timestamp)
		      SELECT o.topic, s.next_seq + ROW_NUMBER() OVER (PARTITION BY o.topic ORDER BY o.part),
		             o.event_type, o.data, (unixepoch('now') * 1000)
		      FROM fanout_owed o JOIN event_seq s ON s.topic = o.topic
		      WHERE o.change_key = ? AND o.kind = 'event'`, changeKey),
		Exec(`UPDATE event_seq SET next_seq = next_seq +
		        (SELECT COUNT(*) FROM fanout_owed o WHERE o.topic = event_seq.topic AND o.change_key = ? AND o.kind = 'event')
		      WHERE topic IN (SELECT topic FROM fanout_owed WHERE `+owed+`)`, changeKey, changeKey),
		Exec(`UPDATE fanout_owed SET kind = 'wake', data = '' WHERE `+owed, changeKey),
	}
}

// WHAT A WRITE SENDS BEFORE IT ANSWERS: everything the invocation's publish
// budget holds (a public group of 1024 members).
//
// It used to be 10 claims of 50, 500 wakes: a number of its own, set so that a
// vanish waking thousands did not keep the client waiting into its timeout —
// and it left half of a 1024-member group's feeds to fanout-sweep, up to a
// minute and a half late for every message. The bound that is real is the
// host's: HostMaxPublishesPerInvocation (1000) messages an invocation, every
// one past it refused, its wake lost with its row already claimed. So a drain
// sends while that budget holds (PublishesLeft, less publishReserve) and leaves
// the rest owed (errMoreOwed), never past it — in the request, in fanout-sweep
// (one budget across every change of a run) and in every other drain.
//
// The cost in the request: 1000 claims are 11 claim commits of up to 99 and 11
// host batches — a second or so on devnet, where a commit is tens of
// milliseconds, inside the 30 s a client gives a request. A 1024-member group
// owes 1026 for a message (each member's feed, the conversation, the push
// trigger): 984 go in the request, the last 42 are fanout-sweep's, and so is
// anything left by a vanish that wakes thousands.
//
// publishReserve is what a drain leaves of the budget for the function's own
// publishes after it.
const publishReserve = 16

// errMoreOwed: a drain stopped at its budget with sends still owed.
var errMoreOwed = errors.New("more owed than one run sends")

// WHERE AN OWED JOB RUNS: ONLY WHERE THERE IS TIME FOR IT.
//
// A job is an HTTP call to the storage network, and on devnet each takes 15-26
// s. A client's request has 30 s, so a job run before its answer was killed by
// the client's timeout before it recorded one file, the outbox sent the request
// again, and the retry redid the same unpins from scratch — while the long
// request also starved the device's socket. A request therefore NEVER waits on
// the storage network: its drain (jobsDeadlineMs 0) delivers its wakes and
// triggers and leaves its jobs, still owed, to fanout-sweep, the one caller
// that has a time budget for them (SweepOwed).
//
// A deadline is the unix millisecond by which every call a job starts must be
// over. A job starts a storage call only while the deadline leaves room for
// that call's worst case (storageCallFits), and stops with errMoreOwed — never
// a failure — when it does not.

// storageCallWorstCaseMs is the longest one storage call is allowed to take
// when judging whether the next one fits: the slowest observed on devnet is
// about 26 s (Orama's storage side), with a margin.
const storageCallWorstCaseMs = 28 * 1000

// SweepTimeoutSeconds is fanout-sweep's function timeout
// (serverless/fanout-sweep/function.yaml; its test holds the two equal).
const SweepTimeoutSeconds = 60

// sweepReserveMs is what a sweep run keeps back from its timeout for what
// follows its last storage call: the release commits of the jobs, the other
// changes' wakes, the answer.
const sweepReserveMs = 5 * 1000

// storageCallFits reports whether a storage call started now ends before
// `deadlineMs`. A zero deadline is no budget: no call fits.
func storageCallFits(deadlineMs int64) bool {
	return deadlineMs != 0 && NowMillis()+storageCallWorstCaseMs <= deadlineMs
}

// DrainOwed sends everything still owed under `changeKey` that a request may
// send before it answers: its wakes and its push triggers, as far as the
// invocation's publish budget holds (errMoreOwed past it) — not its jobs (see
// above), which stay owed for the sweep. The first failure is returned, what
// it did not send left owed.
func DrainOwed(changeKey string) error { return DrainOwedUpTo(changeKey, 0, 0) }

// DrainOwedUpTo is DrainOwed sending at most `maxChunks` chunks of wakes and
// triggers (0: all). More left owed reads as errMoreOwed, never as done.
// `jobsDeadlineMs` is the deadline of the change's jobs (see above): 0 runs no
// job, and a job left owed for that reason is not an error — the sweep's.
func DrainOwedUpTo(changeKey string, maxChunks int, jobsDeadlineMs int64) error {
	var rows []owedRow
	if err := DBQueryV2(
		`SELECT part, topic, kind, event_type, data, ids FROM fanout_owed
		 WHERE change_key = ? ORDER BY part != '`+HomePart+`', kind, part, topic`,
		[]interface{}{changeKey}, &rows,
	); err != nil {
		return fmt.Errorf("could not read what %s owes: %w", changeKey, err)
	}
	var claims, jobs []owedRow
	for _, r := range rows {
		switch r.Kind {
		case CopyJob:
			jobs = append(jobs, r)
		case CopyWake, CopyPublish:
			claims = append(claims, r)
		default:
			// An event row past its commit: the commit that owed it did not
			// append it — this code's fault, said, never sent as a wake.
			LogError("owed: an event copy of " + changeKey + " to " + r.Topic + " outlived its commit")
		}
	}
	if len(jobs) > 0 && jobsDeadlineMs == 0 {
		LogInfo("owed: " + fmt.Sprint(len(jobs)) + " job(s) of " + changeKey +
			" are the sweep's: a request never waits on the storage network")
		jobs = nil
	}
	// The wakes and triggers first, and the jobs whatever they did: a job that
	// keeps failing (a storage outage, an unpin refused) never holds back the
	// change's wakes, nor a wake the change's jobs. Each
	// is safe on its own — a wake at most once, a job at least once.
	claimErr := deliverClaims(changeKey, claims, maxChunks)
	// The first real failure of a job, ahead of a job's "more owed": a job
	// that failed must count toward its back-off.
	var jobErr error
	for _, j := range jobs {
		err := deliverJob(changeKey, j, jobsDeadlineMs)
		if err != nil && (jobErr == nil || (errors.Is(jobErr, errMoreOwed) && !errors.Is(err, errMoreOwed))) {
			jobErr = err
		}
	}
	// A job that failed is the answer even when the wakes stopped at their
	// budget: "sent its share" would give the change its attempt back, and the
	// failing job would be retried every run with no back-off.
	if jobErr != nil && (claimErr == nil || errors.Is(claimErr, errMoreOwed)) {
		return jobErr
	}
	return claimErr
}

// deliverJob runs an owed job and, once it succeeded, deletes its row — at
// least once: a job that ran and whose row could not be deleted runs again,
// which every job is safe to. A job that stopped at its deadline (errMoreOwed)
// keeps its row.
func deliverJob(changeKey string, r owedRow, deadlineMs int64) error {
	if err := runJob(changeKey, r.EventType, r.Data, deadlineMs); err != nil {
		if !errors.Is(err, errMoreOwed) {
			LogError("owed: job " + r.EventType + " of " + changeKey + " failed; it stays owed: " + err.Error())
		}
		return err
	}
	_, err := DBExecuteV2(
		`DELETE FROM fanout_owed WHERE change_key = ? AND part = ? AND kind = 'job' AND topic = ?`,
		[]interface{}{changeKey, r.Part, r.Topic},
	)
	return err
}

func idsOf(changeKey string, r owedRow) map[string]string {
	var ids map[string]string
	if err := json.Unmarshal([]byte(r.IDs), &ids); err != nil {
		LogError("owed: unreadable ids on a copy of " + changeKey + " to " + r.Topic)
	}
	return ids
}

// deliverClaims claims each wake and publish by deleting its row — one claim
// a row, so only the run whose delete took sends it — then sends the ones it
// claimed, a chunk at a time: one statement a claim, and a change owes one wake
// a room of its group, however many rooms that is. At most once: a push
// trigger delivered twice rings twice, and a wake lost costs only the wait for
// the next. The first chunk that fails stops it, its claims and the rest left
// owed.
func deliverClaims(changeKey string, claims []owedRow, maxChunks int) error {
	for start, chunks := 0, 0; start < len(claims); chunks++ {
		if maxChunks > 0 && chunks == maxChunks {
			return errMoreOwed
		}
		// At most one publish a claim: never a chunk the host would refuse
		// part of (HostMaxPublishesPerInvocation).
		room := PublishesLeft() - publishReserve
		if room <= 0 {
			return errMoreOwed
		}
		end := start + owedChunk
		if end > start+room {
			end = start + room
		}
		if end > len(claims) {
			end = len(claims)
		}
		if err := deliverClaimChunk(changeKey, claims[start:end]); err != nil {
			return err
		}
		start = end
	}
	return nil
}

func deliverClaimChunk(changeKey string, claims []owedRow) error {
	ops := make([]DBOp, 0, len(claims)+1)
	var wakeTopics []string
	for _, r := range claims {
		ops = append(ops, Exec(
			`DELETE FROM fanout_owed WHERE change_key = ? AND part = ? AND kind = ? AND topic = ?`,
			changeKey, r.Part, r.Kind, r.Topic,
		))
		if r.Kind == CopyWake {
			wakeTopics = append(wakeTopics, r.Topic)
		}
	}
	fetchAt := len(ops)
	if len(wakeTopics) > 0 {
		ops = append(ops, SeqFetchAllOp(distinct(wakeTopics)))
	}
	result, err := DBTransaction(ops)
	if err != nil {
		LogError("owed: the wakes and triggers of " + changeKey + " could not be claimed; they stay owed")
		return err
	}
	var seqs map[string]uint64
	if len(wakeTopics) > 0 {
		seqs = ExtractSeqs(result.At(fetchAt))
	}
	now := NowMillis()
	var wakes []TopicMessage
	woken := map[string]bool{}
	for i, r := range claims {
		if result.At(i).RowsAffected != 1 {
			continue
		}
		switch r.Kind {
		case CopyPublish:
			PubSubPublish(r.Topic, []byte(r.Data))
		case CopyWake:
			// One wake a topic: it makes readers fetch from where they are,
			// and they find every copy on the way.
			if s := seqs[r.Topic]; s != 0 && !woken[r.Topic] {
				woken[r.Topic] = true
				wakes = append(wakes, TopicMessage{
					Topic: r.Topic,
					Data:  WrapWake(r.Topic, WakeUp{Topic: r.Topic, Seq: s, Type: r.EventType, IDs: idsOf(changeKey, r), ServerTimestamp: now}),
				})
			}
		}
	}
	if len(wakes) > 0 {
		PubSubPublishBatch(wakes)
	}
	return nil
}

// sweepChunks bounds what one sweep run sends of one change, so a vanish
// owing thousands of wakes does not hold the others back past the run's time;
// the next run carries on. A run's publishes are one budget across its changes
// (PublishesLeft): a change past it is given its attempt back and carried on.
const sweepChunks = 10

// SweepOwed sends what changes owe for longer than `olderThanMs` — the ones
// whose change will never run again: its sending failed and no retry came, a
// client that ran out of attempts, an app wiped after the commit. Bounded per
// run, and fair — first due, first tried: a change never tried is due when it
// was armed (never ahead of one waiting since before it), one that sent its
// share goes to the back of the line (giveBack), and
// one whose sending fails is backed off (a minute, doubling to an hour), so
// neither a big group's wakes nor changes that keep failing hold the others
// back. A wake or a trigger owed past
// the events log's own retention (7 days, prune-events-log) is dropped and
// said: its event is gone, and the table must not keep an id longer than the
// log does. A job is never dropped — what it
// frees stays pinned until it runs — and one failing for an hour is said
// loudly on every run.
//
// The sweep is the one place jobs run (see "where an owed job runs"): its
// deadline is its own start plus the function's timeout, less what it keeps
// for the end of the run. A job that finds no room before it stops with
// errMoreOwed, which gives the change its attempt back — the next run carries
// on from what the last recorded.
func SweepOwed(olderThanMs int64, limit int) (drained, failed int, err error) {
	jobsDeadlineMs := NowMillis() + SweepTimeoutSeconds*1000 - sweepReserveMs
	expired, err := DBExecuteV2(
		`DELETE FROM fanout_owed WHERE kind != 'job' AND armed_at < (unixepoch('now', '-7 days') * 1000)`, nil)
	if err != nil {
		return 0, 0, fmt.Errorf("could not drop the expired owed copies: %w", err)
	}
	if expired > 0 {
		LogError("fanout sweep: dropped " + fmt.Sprint(expired) + " wakes and triggers owed past the events log's retention, never sent")
	}
	// Two lanes, read apart: the changes that owe a wake or a trigger first,
	// then the changes that owe only jobs. A job that keeps failing is never
	// given up (backOff), so the jobs a long storage outage leaves behind must
	// never take the places of the wakes and triggers people are waiting for.
	changes, err := dueChanges(olderThanMs, limit, 0)
	if err != nil {
		return 0, 0, err
	}
	jobsOnly, err := dueChanges(olderThanMs, jobChangesPerRun, 1)
	if err != nil {
		return 0, 0, err
	}
	changes = append(changes, jobsOnly...)
	for _, ch := range changes {
		// The attempt is counted before it is made: a run its timeout kills
		// mid-send (a storage gateway that hangs) still backs the change off,
		// never leaving it first in line for every run after. Counted only from the count this run read — a claim: a
		// sweep overlapping this one that counted first has the change, and
		// this one leaves it.
		if !backOff(ch.ChangeKey, ch.Attempts) {
			continue
		}
		if err := DrainOwedUpTo(ch.ChangeKey, sweepChunks, jobsDeadlineMs); err != nil {
			if errors.Is(err, errMoreOwed) {
				// Sent its share, failing nothing: the attempt this run
				// counted given back — the next run carries on.
				giveBack(ch.ChangeKey, ch.Attempts+1)
				drained++
				continue
			}
			if ch.Stuck == 1 {
				LogError("fanout sweep: STUCK over an hour, undelivered: " + ch.ChangeKey + ": " + err.Error())
			} else {
				LogError("fanout sweep: " + ch.ChangeKey + ": " + err.Error())
			}
			failed++
			continue
		}
		drained++
	}
	return drained, failed, nil
}

// jobChangesPerRun: the changes owing only jobs one run tries, after the
// changes owing wakes and triggers (SweepOwed's second lane).
const jobChangesPerRun = 25

// owedChange is one change a run reads as due.
type owedChange struct {
	ChangeKey string `json:"change_key"`
	Stuck     int    `json:"stuck"`
	Attempts  int64  `json:"attempts"`
}

// dueChanges reads up to `limit` changes owed longer than `olderThanMs` and
// due now, first due first: those owing a wake or a trigger when `jobsOnly`
// is 0, those owing only jobs when it is 1.
func dueChanges(olderThanMs int64, limit int, jobsOnly int) ([]owedChange, error) {
	var changes []owedChange
	if err := DBQueryV2(
		`SELECT change_key, MAX(attempts) AS attempts,
		        (MIN(armed_at) < (unixepoch('now') * 1000) - 3600000) AS stuck
		 FROM fanout_owed
		 WHERE armed_at < (unixepoch('now') * 1000) - ?
		 GROUP BY change_key
		 HAVING MAX(next_attempt_at) <= (unixepoch('now') * 1000)
		    AND MIN(kind = 'job') = ?
		 ORDER BY MAX(CASE WHEN next_attempt_at = 0 THEN armed_at ELSE next_attempt_at END), MIN(armed_at)
		 LIMIT ?`,
		[]interface{}{olderThanMs, jobsOnly, limit}, &changes,
	); err != nil {
		return nil, fmt.Errorf("could not read the owed copies: %w", err)
	}
	return changes, nil
}

// A JOB IS NEVER GIVEN UP.
//
// Every job erases what a person asked to be gone (jobs.go): a file a clearing
// or a vanish marked, an avatar nothing shows any more. Dropped, its file would
// stay stored for good while the account or the person believes it gone. So a
// job that keeps failing is only backed off: a minute, doubling to an hour, and
// after jobLongWaitAfter attempts (about two days) every jobLongWaitMs. It
// stays loud ("STUCK over an hour") on every run that tries it, and it keeps to
// the jobs' own lane (dueChanges), behind every wake and trigger.
const (
	jobLongWaitAfter = 48
	jobLongWaitMs    = 6 * 3600000
)

// backOffWaitSQL is the wait backOff sets, in the text the SQL lint reads:
// jobLongWaitAfter and jobLongWaitMs written out (owed_test.go holds the two
// to it).
const backOffWaitSQL = `CASE WHEN attempts >= 48 THEN 21600000
		                       ELSE MIN(3600000, 60000 * (1 << MIN(attempts, 6))) END`

// backOff counts an attempt at a change and puts it behind the others: its
// next try a minute after this one, doubling with each attempt, an hour at
// most, and jobLongWaitMs after jobLongWaitAfter attempts. It counts from
// `seen`, the count the run read, and only from it: false when another run
// counted first (the change is that run's) or the count could not be written
// (said; the change is tried again next run). It never deletes a row.
func backOff(changeKey string, seen int64) bool {
	counted, err := DBExecuteV2(
		`UPDATE fanout_owed
		 SET attempts = attempts + 1,
		     next_attempt_at = (unixepoch('now') * 1000) + `+backOffWaitSQL+`
		 WHERE change_key = ? AND attempts = ?`,
		[]interface{}{changeKey, seen},
	)
	if err != nil {
		LogError("fanout sweep: could not back " + changeKey + " off: " + err.Error())
		return false
	}
	return counted > 0
}

// giveBack returns the attempt this run counted (`counted`, its count after
// backOff) when the change sent its share without failing (errMoreOwed), and
// makes it due now — behind every change already waiting: a big group's
// message, owing thousands of wakes, takes its turn and goes to the back of
// the line, never ahead of a call's ring whose own send failed. Only that attempt: one another run counted since stands. Said when it could not be written — the change then waits
// its back-off, nothing lost.
func giveBack(changeKey string, counted int64) {
	if _, err := DBExecuteV2(
		`UPDATE fanout_owed SET attempts = MAX(attempts - 1, 0), next_attempt_at = (unixepoch('now') * 1000)
		 WHERE change_key = ? AND attempts = ?`,
		[]interface{}{changeKey, counted},
	); err != nil {
		LogError("fanout sweep: could not give " + changeKey + " its attempt back: " + err.Error())
	}
}

// OwePushTrigger owes the push-trigger topic `topic` the wake its handler
// reads, published as PublishWake always shaped it —
// `{kind:"event", topic, data:{topic, seq, type, ids, server_timestamp}}` —
// with the write's home seq as its seq and the commit's time as its
// timestamp, both built in the commit. Nothing is appended to the trigger
// topic, and no seq of its own is taken: no device reads it from an events
// log, and a seq with no event behind it is a gap every reader of the topic
// would wait on.
//
// The timestamp is the commit's, never the delivery's: a push handler that
// hands it on lets the device see a late wake for as old as it is.
func (w ClientWrite) OwePushTrigger(home, topic, eventType string, ids map[string]string) []DBOp {
	raw, _ := json.Marshal(ids)
	return w.OweRows(home, Copy{Kind: CopyPublish, EventType: eventType}, RowData{
		Topic: `tr.topic`,
		JSON: `json_object('kind', 'event', 'topic', tr.topic, 'data', json_object(
		         'topic', tr.topic, 'seq', s.next_seq, 'type', tr.type, 'ids', json(tr.ids),
		         'server_timestamp', (unixepoch('now') * 1000)))`,
		From: `FROM (SELECT ? AS topic, ? AS type, ? AS ids) tr JOIN event_seq s ON s.topic = ?`,
		Args: []interface{}{topic, eventType, string(raw), home},
	})
}
