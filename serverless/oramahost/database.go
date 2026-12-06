// Batched write helpers — collapse N sequential rqlite writes into ONE
// Raft commit. Source-of-truth for the WASM ABI:
// orama core/pkg/serverless/engine.go (hDBTransaction, hExecAndPublish)
// and core/pkg/serverless/hostfunctions/database.go.
//
// Why these exist: on a devnet namespace the 3 voters
// are cross-region with a 90-167ms WG-mesh RTT, so every rqlite write pays
// a full Raft round-trip (~450ms floor, ~10ms fsync, ~0.5ms SQL). A
// function doing 6 sequential oh.DBExecute calls takes 2.7s baseline and
// 6-15s with jitter — that's the source of the message-create timeouts.
// Bundling everything into a single host call drops it to one round-trip.
package oramahost

import (
	"encoding/json"
	"fmt"
)

// db_query_batch — N SELECTs in ONE local-leader round-trip (~340ms total
// vs ~340ms PER read with separate db_query calls). Added by orama for
// read-path latency.
// Per-op row cap: 10000, aggregate-bytes cap: 32 MiB, per-batch deadline 10s.
//

// DBOpKind selects the SQL mode for a batched statement.
type DBOpKind string

const (
	DBOpExec  DBOpKind = "exec"
	DBOpQuery DBOpKind = "query"
)

// DBOp is one statement in a batch. Mirrors orama's rqlite.BatchOp.
type DBOp struct {
	Kind DBOpKind      `json:"kind"`
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args,omitempty"`
}

// Exec builds an exec op (INSERT/UPDATE/DELETE/DDL).
func Exec(sql string, args ...interface{}) DBOp {
	noteSQL(sql)
	return DBOp{Kind: DBOpExec, SQL: sql, Args: args}
}

// Query builds a query op (SELECT) for use inside a batch where the
// per-op result is consumed via DBOpResult.Rows.
func Query(sql string, args ...interface{}) DBOp {
	noteSQL(sql)
	return DBOp{Kind: DBOpQuery, SQL: sql, Args: args}
}

// DBOpResult is the per-op result returned by the host. On rollback, ops
// up to and including the failing one are populated and the failing op
// carries a non-empty Error.
type DBOpResult struct {
	Kind         DBOpKind                 `json:"kind"`
	RowsAffected int64                    `json:"rows_affected,omitempty"`
	LastInsertID int64                    `json:"last_insert_id,omitempty"`
	Rows         []map[string]interface{} `json:"rows,omitempty"`
	Error        string                   `json:"error,omitempty"`
	// Code classifies Error (Orama 0.3): set with it, so a
	// caller branches on the code — CONSTRAINT_VIOLATION is how an insert
	// refused on a unique key reads — and only logs the SQLite wording.
	Code DBErrorCode `json:"code,omitempty"`
}

// DBTransactionResult is the envelope returned from db_transaction.
type DBTransactionResult struct {
	Results     []DBOpResult `json:"results"`
	Committed   bool         `json:"committed"`
	FailedIndex int          `json:"failed_index,omitempty"`

	// Error and Code carry a BATCH-level failure — see the classification
	// block below. Both are absent on success, so this stays byte-compatible
	// with the envelope every deployed function already decodes.
	Error string      `json:"error,omitempty"`
	Code  DBErrorCode `json:"code,omitempty"`
}

// At is the result of statement i, or the zero result when the envelope holds
// none for it — never a panic on a short envelope. A zero result reads as
// "no rows, nothing affected", which every caller treats as the write not
// having landed.
func (r DBTransactionResult) At(i int) DBOpResult {
	if i < 0 || i >= len(r.Results) {
		return DBOpResult{}
	}
	return r.Results[i]
}

// ExecAndPublishResult bundles the batch outcome with the assigned seq
// and the publish status (the latter is post-commit and may fail
// independently — the data is durable either way).
type ExecAndPublishResult struct {
	Results      []DBOpResult `json:"results"`
	Committed    bool         `json:"committed"`
	FailedIndex  int          `json:"failed_index,omitempty"`
	Seq          int64        `json:"seq,omitempty"`
	Published    bool         `json:"published,omitempty"`
	PublishError string       `json:"publish_error,omitempty"`

	// Batch-level failure. Before gateway 0.122.103 this struct had no field
	// capable of carrying one at all — a host-level failure arrived as an
	// empty buffer and nothing more.
	Error string      `json:"error,omitempty"`
	Code  DBErrorCode `json:"code,omitempty"`
}

type dbBatchRequest struct {
	// Consistency selects the rqlite read level for QUERY batches:
	//   ""     — default "weak": the read is forwarded to the Raft leader.
	//            Safe for read-after-write. On a cross-region test
	//            cluster this costs a full leader round-trip (~273ms/read).
	//   "none" — local follower read (~1ms). ~270× faster, but may read stale
	//            on a lagging follower. Use ONLY for pure read-only gathers
	//            with no read-after-write dependency. Per the platform's read semantics.
	// Honored only by db_query_batch (read path). DBTransaction / ExecAndPublish
	// leave it blank and always commit through the leader.
	//
	// NOTE: we deliberately do NOT use rqlite's explicit `freshness` param. It checks only last-leader-CONTACT time, so a follower that receives
	// the Raft log but lags on APPLYING it (replay lag — the cause of stale follower reads) still
	// passes. Plain "none" instead routes through the gateway's in-process
	// auto-degrade gate, which also checks the commit-applied gap and
	// degrades to a leader read when the follower is behind — strictly stronger.
	Consistency string `json:"consistency,omitempty"`
	Ops         []DBOp `json:"ops"`
}

// DBTransaction runs N statements in ONE Raft commit. All-or-nothing.
//
// Use this when you'd otherwise issue multiple sequential oh.DBExecute
// calls in the same function. Returns a non-nil error on rollback; the
// per-op SQL error (if any) is at result.Results[FailedIndex].Error.
// MaxBatchOps is the most statements Orama runs in one transaction or batch;
// it refuses a longer one whole.
const MaxBatchOps = 100

func DBTransaction(ops []DBOp) (DBTransactionResult, error) {
	var out DBTransactionResult
	if len(ops) == 0 {
		return out, fmt.Errorf("db_transaction: empty ops")
	}
	// Refused here, by name, rather than sent to be refused: a builder that
	// can exceed the limit is a bug that no retry ends.
	if len(ops) > MaxBatchOps {
		return out, fmt.Errorf("db_transaction: %d statements, over the %d a transaction holds", len(ops), MaxBatchOps)
	}
	payload, err := json.Marshal(dbBatchRequest{Ops: ops})
	if err != nil {
		return out, fmt.Errorf("db_transaction: marshal: %w", err)
	}
	raw := readGuestBuffer(rawDBTransaction(
		bytePtr(payload), uint32(len(payload)),
	))
	if raw == "" {
		return out, emptyEnvelope("db_transaction")
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return out, &DBError{Op: "db_transaction", Code: DBCodeMalformedEnvelope, Message: err.Error()}
	}
	// Order matters. A host-classified failure wins, because when the write
	// never reached a statement the host leaves FailedIndex at its zero value —
	// which reads as "op 0 failed", the most misleading answer available. Only
	// then does a rollback get attributed to a statement.
	if e := hostFailure("db_transaction", out.Code, out.Error); e != nil {
		return out, e
	}
	if !out.Committed {
		return out, notCommitted("db_transaction", out.Results, out.FailedIndex)
	}
	if out.Error != "" {
		return out, unclassifiedFailure("db_transaction", out.Error)
	}
	return out, nil
}

// ExecAndPublish runs ops atomically, allocates a new seq for `topic`,
// substitutes the literal `{{seq}}` in dataTemplate with the assigned
// seq, and publishes the rendered data to the topic — ALL in one Raft
// commit. Designed for the NextSeq + write + AppendEvent + PublishWake
// pattern.
//
// On rollback returns an error and the batch is fully rolled back (nothing
// published). On commit-but-publish-failure, the data IS durable but the
// wake-up did not go out — out.Committed=true && out.Published=false with
// out.PublishError set. Caller decides whether to surface that as a hard
// error; for sync events you typically don't, because next sync.deltas
// will catch the missed wake-up via the events log.
func ExecAndPublish(ops []DBOp, topic string, dataTemplate []byte) (ExecAndPublishResult, error) {
	var out ExecAndPublishResult
	if topic == "" {
		return out, fmt.Errorf("exec_and_publish: empty topic")
	}
	payload, err := json.Marshal(dbBatchRequest{Ops: ops})
	if err != nil {
		return out, fmt.Errorf("exec_and_publish: marshal: %w", err)
	}
	raw := readGuestBuffer(rawExecAndPublish(
		bytePtr(payload), uint32(len(payload)),
		strPtr(topic), uint32(len(topic)),
		bytePtr(dataTemplate), uint32(len(dataTemplate)),
	))
	if raw == "" {
		return out, emptyEnvelope("exec_and_publish")
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return out, &DBError{Op: "exec_and_publish", Code: DBCodeMalformedEnvelope, Message: err.Error()}
	}
	// Order matters. A host-classified failure wins, because when the write
	// never reached a statement the host leaves FailedIndex at its zero value —
	// which reads as "op 0 failed", the most misleading answer available. Only
	// then does a rollback get attributed to a statement.
	if e := hostFailure("exec_and_publish", out.Code, out.Error); e != nil {
		return out, e
	}
	if !out.Committed {
		return out, notCommitted("exec_and_publish", out.Results, out.FailedIndex)
	}
	if out.Error != "" {
		return out, unclassifiedFailure("exec_and_publish", out.Error)
	}
	return out, nil
}

// DBQueryBatchResult is the envelope returned from db_query_batch.
// Each entry in Results matches the input ops in order; per-op SQL errors
// surface in the per-op Error field rather than as a top-level error.
type DBQueryBatchResult struct {
	Results []DBOpResult `json:"results"`

	// Batch-level failure. As with exec_and_publish, this path previously
	// returned an empty buffer and no reason whatsoever.
	Error string      `json:"error,omitempty"`
	Code  DBErrorCode `json:"code,omitempty"`
}

// DBQueryBatch runs N SELECTs in ONE local-leader round-trip. Mirrors
// DBTransaction's wire shape — input is `{"ops":[{sql, args}, …]}` and the
// host auto-coerces each op's kind to `query`. Reference: orama
// core/pkg/serverless/hostfunctions/database.go#DBQueryBatch.
//
// Per-op caps: 10000 rows; aggregate 32 MiB across all ops; per-batch
// 10s timeout on the rqlite call (independent of the function's own
// invocation timeout). Going over the row cap surfaces a per-op error
// "row cap exceeded — paginate via LIMIT/OFFSET" — caller should
// paginate or narrow the projection.
//
// Returns a non-nil error only on transport/validation failures; per-op
// SQL errors are non-fatal at this level — inspect result.Results[i].Error.
func DBQueryBatch(ops []DBOp) (DBQueryBatchResult, error) {
	return DBQueryBatchConsistency(ops, "")
}

// DBQueryBatchConsistency is DBQueryBatch with an explicit rqlite read
// consistency level (see dbBatchRequest.Consistency).
//
// Pass "none" for PURE read-only gathers (sync.deltas, search, bootstrap
// backfill) to read locally on the follower (~1ms vs ~273ms weak) — orama
// NEVER pass "none" for a read that must observe a just-committed write
// (read-after-write): a lagging follower can return stale rows (e.g. a
// uniqueness check that gates an insert, or an idempotency-window read).
// Pass "" for the default weak (leader-forwarded) behaviour.
func DBQueryBatchConsistency(ops []DBOp, consistency string) (DBQueryBatchResult, error) {
	var out DBQueryBatchResult
	if len(ops) == 0 {
		return out, fmt.Errorf("db_query_batch: empty ops")
	}
	payload, err := json.Marshal(dbBatchRequest{Consistency: consistency, Ops: ops})
	if err != nil {
		return out, fmt.Errorf("db_query_batch: marshal: %w", err)
	}
	raw := readGuestBuffer(rawDBQueryBatch(
		bytePtr(payload), uint32(len(payload)),
	))
	if raw == "" {
		return out, emptyEnvelope("db_query_batch")
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return out, &DBError{Op: "db_query_batch", Code: DBCodeMalformedEnvelope, Message: err.Error()}
	}
	// A read batch has no Committed flag on success, so the batch-level fields
	// are the only thing that can say the reads did not run. Until 0.122.103
	// there was no such field: the host signalled a batch failure by writing
	// nothing, which the empty-envelope check above caught but could not
	// explain — every over-cap read and every lost leader arrived as the same
	// unexplained failure.
	if e := hostFailure("db_query_batch", out.Code, out.Error); e != nil {
		return out, e
	}
	if out.Error != "" {
		return out, unclassifiedFailure("db_query_batch", out.Error)
	}
	return out, nil
}

// DBQueryBatchInto is a convenience helper for the common case of "run N
// queries, decode each into a typed slice." Pass parallel slices of SQL
// statements + args + destination pointers. Returns a non-nil error if
// any op produced a per-op SQL error or if the host call itself failed.
// The destination at index i must be `*[]T` where T is JSON-decodable
// from the row shape.
func DBQueryBatchInto(ops []DBOp, dests []interface{}) error {
	return DBQueryBatchIntoConsistency(ops, dests, "")
}

// DBQueryBatchIntoConsistency is DBQueryBatchInto with an explicit rqlite read
// consistency. Pass "none" for pure read-only gathers; see
// DBQueryBatchConsistency for the read-after-write caveat.
func DBQueryBatchIntoConsistency(ops []DBOp, dests []interface{}, consistency string) error {
	if len(ops) != len(dests) {
		return fmt.Errorf("db_query_batch_into: ops/dests length mismatch (%d vs %d)",
			len(ops), len(dests))
	}
	res, err := DBQueryBatchConsistency(ops, consistency)
	if err != nil {
		return err
	}
	return decodeBatchInto(res, ops, dests)
}

// decodeBatchInto decodes a DBQueryBatchResult into the parallel `dests` slices
// (each `*[]T`), failing on any per-op SQL error. Shared by the consistency +
// freshness Into helpers.
func decodeBatchInto(res DBQueryBatchResult, ops []DBOp, dests []interface{}) error {
	if len(res.Results) != len(ops) {
		return fmt.Errorf("db_query_batch_into: result length mismatch (got %d, want %d)",
			len(res.Results), len(ops))
	}
	for i, r := range res.Results {
		if r.Error != "" {
			return &DBError{
				Op:          "db_query_batch_into",
				Code:        DBCodeStatementFailed,
				Message:     fmt.Sprintf("op[%d] sql error: %s", i, r.Error),
				FailedIndex: i,
			}
		}
		if dests[i] == nil {
			continue
		}
		// Re-marshal the rows into JSON then decode into the typed slice.
		// Cheap (in-process) compared to the network round-trip we just saved.
		rowsJSON, err := json.Marshal(r.Rows)
		if err != nil {
			return fmt.Errorf("db_query_batch_into: op[%d] re-marshal rows: %w", i, err)
		}
		if err := json.Unmarshal(rowsJSON, dests[i]); err != nil {
			return fmt.Errorf("db_query_batch_into: op[%d] decode into dest: %w", i, err)
		}
	}
	return nil
}

// =============================================================================
// Batched op builders — mirror legacy NextSeq / AppendEvent
// / IdempotencyRecord helpers but RETURN ops instead of executing them, so
// callers can combine many writes across many topics into a single
// DBTransaction call.
//
// The seq value is per-topic (matches the legacy NextSeq semantics — clients
// rely on per-topic monotonic counters for sync.deltas cursors). Within a
// batch, ops that follow SeqAllocOps for a topic can reference the freshly
// allocated value via the SeqRefSQL subquery.
// =============================================================================

// SeqAllocOps returns the seed + increment ops for a topic's per-topic seq.
// After these run in a batch, subsequent ops for the same topic can read the
// new value via SeqRefSQL().
func SeqAllocOps(topic string) []DBOp {
	return []DBOp{
		Exec(
			`INSERT INTO event_seq (topic, next_seq) VALUES (?, 0)
			 ON CONFLICT(topic) DO NOTHING`,
			topic,
		),
		Exec(
			`UPDATE event_seq SET next_seq = next_seq + 1 WHERE topic = ?`,
			topic,
		),
	}
}

// SeqRefSQL returns the SQL fragment that reads the freshly allocated seq
// for a topic from within the same batch. Use as a column value or
// placeholder substitute; supply the topic as the corresponding arg.
//
// Example:
//
//	Exec(`INSERT INTO foo (x, server_seq) VALUES (?, `+SeqRefSQL()+`)`,
//	    xValue, topic)
func SeqRefSQL() string {
	return `(SELECT next_seq FROM event_seq WHERE topic = ?)`
}

// SeqFetchOp returns a Query op that retrieves the assigned seq for a topic
// at the end of a batch (so the caller can use it for off-batch PubSub
// publishes). Result is in `results[i].Rows[0]["next_seq"]`.
func SeqFetchOp(topic string) DBOp {
	return Query(
		`SELECT next_seq FROM event_seq WHERE topic = ?`,
		topic,
	)
}

// AppendEventOp returns an Exec op that inserts into the events log using
// the per-topic seq allocated earlier in the same batch. `data` is
// JSON-marshalled. Idempotent on (topic, seq).
func AppendEventOp(topic, eventType string, data interface{}) DBOp {
	dataBytes, _ := json.Marshal(data)
	return Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 VALUES (?, `+SeqRefSQL()+`, ?, ?, (unixepoch('now') * 1000))
		 ON CONFLICT(topic, seq) DO NOTHING`,
		topic, topic, eventType, string(dataBytes),
	)
}

// GuardedEventOp is AppendEventOp written only WHERE `guard` holds — the event
// of a write that may not land (a guarded INSERT or UPDATE), in its commit:
// a write that changed nothing announces nothing.
func GuardedEventOp(topic, eventType string, data map[string]interface{}, guard string, guardArgs []interface{}) DBOp {
	dataBytes, _ := json.Marshal(data)
	args := []interface{}{topic, topic, eventType, string(dataBytes)}
	args = append(args, guardArgs...)
	return Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 SELECT ?, `+SeqRefSQL()+`, ?, ?, (unixepoch('now') * 1000)
		 WHERE `+guard+`
		 ON CONFLICT(topic, seq) DO NOTHING`,
		args...,
	)
}

// AppendEventStampedOp is AppendEventOp whose payload carries, as
// `server_seq`, the seq `axis` was just allocated in the same batch — the
// entity's own version, whichever topic delivers it (the rule: a
// multi-topic entity is last-writer-wins on its canonical seq, never on the
// delivering topic's).
func AppendEventStampedOp(topic, eventType string, data interface{}, axis string) DBOp {
	dataBytes, _ := json.Marshal(data)
	return Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 VALUES (?, `+SeqRefSQL()+`, ?, json_set(?, '$.server_seq', `+SeqRefSQL()+`), (unixepoch('now') * 1000))
		 ON CONFLICT(topic, seq) DO NOTHING`,
		topic, topic, eventType, string(dataBytes), axis,
	)
}

// ExtractSeq pulls the assigned seq value out of a SeqFetchOp result row.
// Returns 0 if the result is missing or malformed (caller should error).
func ExtractSeq(result DBOpResult) uint64 {
	if len(result.Rows) == 0 {
		return 0
	}
	raw, ok := result.Rows[0]["next_seq"]
	if !ok {
		return 0
	}
	return coerceSeq(raw)
}

// SeqFetchAllOp returns ONE Query op that fetches `next_seq` for every topic
// in `topics` in a single statement. Pair with ExtractSeqs to get a map.
func SeqFetchAllOp(topics []string) DBOp {
	placeholders := make([]byte, 0, len(topics)*2)
	args := make([]interface{}, 0, len(topics))
	for i, t := range topics {
		if i > 0 {
			placeholders = append(placeholders, ',')
		}
		placeholders = append(placeholders, '?')
		args = append(args, t)
	}
	return Query(
		"SELECT topic, next_seq FROM event_seq WHERE topic IN ("+string(placeholders)+")",
		args...,
	)
}

// ExtractSeqs pulls topic→seq pairs from a SeqFetchAllOp result.
func ExtractSeqs(result DBOpResult) map[string]uint64 {
	out := make(map[string]uint64, len(result.Rows))
	for _, row := range result.Rows {
		topic, _ := row["topic"].(string)
		if topic == "" {
			continue
		}
		out[topic] = coerceSeq(row["next_seq"])
	}
	return out
}

func coerceSeq(raw interface{}) uint64 {
	switch v := raw.(type) {
	case float64:
		return uint64(v)
	case int64:
		return uint64(v)
	case uint64:
		return v
	case int:
		return uint64(v)
	}
	return 0
}

// SeqAllocOpsMany allocates the next seq for MANY topics in two statements
// instead of two per topic.
//
// `message.create` fans out to one topic per participant, so SeqAllocOps was
// emitting 2*(N+2) statements — 50 of the ~105 in a 23-member group's single
// Raft commit. That commit is all-or-nothing and it stopped completing on
// testnet: `db_transaction: host returned empty envelope`, meaning the
// host produced no response at all, while 3-member conversations committed in
// 85ms alongside it. Sending in that group became impossible.
//
// This is a pure statement-count reduction. The seed is one multi-row INSERT
// with the same ON CONFLICT DO NOTHING, the bump is one UPDATE over the same
// topic set, and the ordering (seed before bump, both before any SeqRefSQL
// read) is unchanged — so every seq lands exactly as it did before.
func SeqAllocOpsMany(topics []string) []DBOp {
	if len(topics) == 0 {
		return nil
	}
	seedVals := make([]byte, 0, len(topics)*10)
	seedArgs := make([]interface{}, 0, len(topics))
	inList := make([]byte, 0, len(topics)*2)
	bumpArgs := make([]interface{}, 0, len(topics))
	for i, t := range topics {
		if i > 0 {
			seedVals = append(seedVals, ',', ' ')
			inList = append(inList, ',')
		}
		seedVals = append(seedVals, "(?, 0)"...)
		seedArgs = append(seedArgs, t)
		inList = append(inList, '?')
		bumpArgs = append(bumpArgs, t)
	}
	return []DBOp{
		Exec(
			"INSERT INTO event_seq (topic, next_seq) VALUES "+string(seedVals)+
				" ON CONFLICT(topic) DO NOTHING",
			seedArgs...,
		),
		Exec(
			"UPDATE event_seq SET next_seq = next_seq + 1 WHERE topic IN ("+string(inList)+")",
			bumpArgs...,
		),
	}
}
