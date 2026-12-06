// Batch-level failure classification for the batched DB host functions
// (gateway 0.122.103). Split out of database.go because it is a
// self-contained concern and that file is already over the size limit.
//
// A batched DB call fails in two distinct ways, and conflating them is what
// made the 23-member group incident take hours instead of minutes:
//
//   - a STATEMENT failed — reported at DBOpResult.Error[FailedIndex]. Always
//     deterministic: a constraint violation retries into the same violation.
//   - the BATCH failed — reported as Error + Code on the envelope. The
//     statements never ran. Some of these are transient (leader lost mid-call),
//     others are deterministic (over the 100-statement cap).
//
// Before 0.122.103 the second class came back as an EMPTY BUFFER, so every
// wrapper reported "host returned empty envelope" and every call site marked it
// retryable: true. A deterministic TOO_MANY_STATEMENTS then burned all eight
// outbox attempts before surfacing — minutes of "sending…" for a write that
// could never land, and a diagnosis that had to be done by hand-counting
// statements. Retryability is a property of the failure, so it is decided here,
// once, rather than re-guessed at twenty call sites.
package oramahost

import "fmt"

// DBErrorCode is the machine-readable classification of a batched DB failure.
// TOO_MANY_STATEMENTS..INTERNAL come from the host verbatim; the three below
// them are ours, for failures that happen before the host's envelope is
// readable at all.
type DBErrorCode string

const (
	// DBCodeTooManyStatements — over the per-batch cap (MaxBatchOps = 100).
	// Deterministic at 101. Split the batch; do not retry it.
	DBCodeTooManyStatements DBErrorCode = "TOO_MANY_STATEMENTS"
	// DBCodePayloadTooLarge — result rows or bytes over the caps. Paginate.
	DBCodePayloadTooLarge DBErrorCode = "PAYLOAD_TOO_LARGE"
	// DBCodeDeadlineExceeded — the call ran past its deadline. Transient.
	DBCodeDeadlineExceeded DBErrorCode = "DEADLINE_EXCEEDED"
	// DBCodeUnavailable — DB unreachable, or the Raft leader was lost
	// mid-call. Transient.
	DBCodeUnavailable DBErrorCode = "UNAVAILABLE"
	// DBCodeInvalidArgument — malformed request (bad JSON, unknown op kind).
	// A bug in this function; a retry reproduces it exactly.
	DBCodeInvalidArgument DBErrorCode = "INVALID_ARGUMENT"
	// DBCodeInternal — the host could not classify it. Read the message.
	DBCodeInternal DBErrorCode = "INTERNAL"
	// DBCodeConstraintViolation — a statement's own code, never a batch's: it
	// broke a UNIQUE, PRIMARY KEY, NOT NULL, CHECK or FOREIGN KEY constraint.
	// Deterministic. For an insert on a unique key it reads "already there"
	// (ConstraintFailedAt).
	DBCodeConstraintViolation DBErrorCode = "CONSTRAINT_VIOLATION"

	// DBCodeEmptyEnvelope — the host wrote nothing. As of 0.122.103 the empty
	// buffer is reserved for "the envelope could not be written into guest
	// memory", which is a genuinely different failure from a batch that did not
	// commit. Seeing this is worth reporting upstream.
	DBCodeEmptyEnvelope DBErrorCode = "EMPTY_ENVELOPE"
	// DBCodeMalformedEnvelope — bytes came back but did not parse.
	DBCodeMalformedEnvelope DBErrorCode = "MALFORMED_ENVELOPE"
	// DBCodeStatementFailed — a statement inside the batch failed and the
	// whole batch rolled back. Deterministic by construction.
	DBCodeStatementFailed DBErrorCode = "STATEMENT_FAILED"
)

// DBError is the typed failure every batched DB wrapper returns. Call sites
// that only need a message can keep using err.Error(); call sites that ack to
// a client should use AckDBError so the retryable flag follows the code.
type DBError struct {
	Op          string // host function name, e.g. "db_transaction"
	Code        DBErrorCode
	Message     string
	FailedIndex int // meaningful only when Code is DBCodeStatementFailed
	// StatementCode is the failed statement's own classification (with
	// DBCodeStatementFailed): DBCodeConstraintViolation, or "" when the host
	// gave none.
	StatementCode DBErrorCode
}

// ConstraintFailedAt reports whether err is a commit that rolled back because
// the statement at `index` broke a constraint — for an insert on a unique key,
// "a row with this key is already there".
func ConstraintFailedAt(err error, index int) bool {
	dbErr, ok := err.(*DBError)
	return ok && dbErr.Code == DBCodeStatementFailed && dbErr.FailedIndex == index &&
		dbErr.StatementCode == DBCodeConstraintViolation
}

func (e *DBError) Error() string {
	return e.Op + ": " + string(e.Code) + ": " + e.Message
}

// Retryable reports whether repeating the identical call could succeed.
//
// An unclassified failure (INTERNAL) counts as retryable: every batched write
// we issue carries an idempotency key, so a redundant retry is cheap, while
// dropping a write that would have gone through is not. The deterministic codes
// are the ones that must NOT retry — that is the whole point of this bug.
func (e *DBError) Retryable() bool {
	switch e.Code {
	case DBCodeDeadlineExceeded, DBCodeUnavailable, DBCodeInternal,
		DBCodeEmptyEnvelope, DBCodeMalformedEnvelope:
		return true
	default:
		return false
	}
}

// hostFailure converts a host-classified batch failure into a DBError, or nil
// when the envelope carries no classification.
//
// It discriminates on CODE, never on the presence of a message, and that choice
// is load-bearing. The host we build against today leaves the top-level `error`
// empty on a statement rollback, so "message present" happens to mean "batch
// failure" — but nothing in the contract promises that. The moment a host
// populates `error` on a rollback (a natural thing to do: the rollback envelope
// already shares `committed: false`), a message-based test would classify every
// UNIQUE-constraint violation as INTERNAL, which Retryable() calls transient,
// which is precisely the eight-attempt burn this whole change exists to stop.
// A code is the field that carries the classification; read that one.
func hostFailure(op string, code DBErrorCode, msg string) *DBError {
	if code == "" {
		return nil
	}
	if msg == "" {
		msg = "host reported " + string(code) + " with no detail"
	}
	return &DBError{Op: op, Code: code, Message: msg}
}

// unclassifiedFailure is the last resort: the envelope carried a reason but no
// code, and no other field explained it. Retryable, because an unclassified
// failure with an idempotent write is cheaper to repeat than to drop.
func unclassifiedFailure(op, msg string) *DBError {
	return &DBError{Op: op, Code: DBCodeInternal, Message: msg}
}

// emptyEnvelope is the failure for a host call that wrote no bytes at all.
//
// Since 0.122.103 the host reserves the empty buffer for one thing: the
// envelope could not be written into guest memory. That is a different failure
// from a batch that did not commit, and it is worth reporting to orama rather than treating as an ordinary storage error.
func emptyEnvelope(op string) *DBError {
	return &DBError{Op: op, Code: DBCodeEmptyEnvelope, Message: "host wrote no envelope"}
}

// AckDBError acks a batched-DB failure with the retryability its code implies,
// logs the full detail server-side, and puts the code in details.db_code.
//
// Use this at every batched-DB call site instead of a hand-written AckError.
// Two things it decides, once, that were previously decided ad hoc at each site:
//
//   - RETRYABILITY. The flag is what makes the client outbox either retry or
//     mark the write permanently failed. Every site used to hardcode `true`, so
//     a deterministic TOO_MANY_STATEMENTS burned all eight attempts.
//   - WHAT THE CALLER LEARNS. The full message — which for a statement failure
//     embeds the raw SQLite error, and with it table, column and constraint
//     names — goes to the function log, where we can read it against a request
//     id. The client gets the operation, the code, and nothing about the
//     schema. A code is all a client can act on anyway.
func AckDBError(context string, err error) {
	if err == nil {
		// A caller that reaches an error path with no error would otherwise ack
		// nothing at all and hang the RPC to its timeout. Fail loudly instead.
		LogError("AckDBError: called with nil error, context=" + context)
		AckError("SERVER_ERROR", context+": internal error (no failure recorded)", false)
		return
	}
	// Deliberate type assertion rather than errors.As: these wrappers return
	// *DBError directly, never wrapped, and TinyGo's reflect subset is not
	// somewhere to take a needless dependency.
	dbErr, ok := err.(*DBError)
	if !ok {
		// Not a host-classified failure: empty ops, a marshal error, a length
		// mismatch. All caller bugs, none fixed by trying again.
		LogError(context + ": " + err.Error())
		AckError("STORAGE_ERROR", context, false)
		return
	}
	LogError(context + ": " + dbErr.Error())
	AckErrorWithDetails("STORAGE_ERROR", context+" ("+string(dbErr.Code)+")", dbErr.Retryable(),
		map[string]interface{}{"db_code": string(dbErr.Code)})
}

// notCommitted classifies a batch that rolled back.
//
// The two cases must not be conflated, because they retry differently:
//
//   - a statement reported an error → deterministic. A constraint violation
//     retries into the same violation, so retrying only burns outbox attempts.
//   - no statement reported anything → the write never reached a statement.
//     That is a commit-level failure (leadership lost during apply, commit
//     timeout) and it IS transient. Classifying it as a statement failure would
//     mark it permanent and silently drop a user write, which is strictly worse
//     than a redundant retry — every batched write we issue is idempotent.
//
// FailedIndex is `omitempty`, so an absent field decodes to 0. Reading it
// without checking whether op 0 actually failed is what produced the
// "op[0] failed" report for writes that never ran a statement at all.
func notCommitted(op string, results []DBOpResult, failedIndex int) *DBError {
	if failedIndex >= 0 && failedIndex < len(results) && results[failedIndex].Error != "" {
		return &DBError{
			Op:            op,
			Code:          DBCodeStatementFailed,
			Message:       fmt.Sprintf("not committed (op[%d]: %s)", failedIndex, results[failedIndex].Error),
			FailedIndex:   failedIndex,
			StatementCode: results[failedIndex].Code,
		}
	}
	return &DBError{
		Op:      op,
		Code:    DBCodeInternal,
		Message: "batch did not commit and no statement reported an error — commit-level failure",
	}
}
