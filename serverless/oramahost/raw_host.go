//go:build !wasip1

// Host-side stand-ins for the WASM host functions.
//
// Every `//go:wasmimport` in raw_wasm.go has a twin here with an identical
// signature, so the ~120 function modules that sit on top of this package
// compile and run under plain `go test` on the developer's machine and in CI.
// Nothing in `serverless/` had any test coverage before this; `go vet` is
// static and cannot reach idempotency, seq allocation, auth gates or the
// atomicity of a write.
//
// THE TWO HALVES MUST STAY IN LOCK-STEP. A signature that drifts breaks the
// wasm build while `go test` stays green — the worst possible failure mode for
// a seam like this. `pnpm go:vet` builds every module under wasip1 and is what
// catches it.
//
// WHY THE PACKING IS DIFFERENT HERE, AND WHY IT HAS TO BE. The engine returns
// results as `ptr<<32 | len`, and raw_wasm.go decodes that by casting the top
// half straight back to an address. That is only sound because wasm32 pointers
// fit in 32 bits. A real host pointer does not — measured: 0x1027fa680 — so the
// same decode would silently read from a truncated, meaningless address. This
// file therefore hands out a TABLE INDEX in the high half instead of a pointer,
// and `readGuestBuffer` below decodes it symmetrically. That is also why
// readGuestBuffer is per-build rather than shared: putting build tags on only
// the imports would produce a seam that looks correct and reads garbage.
//
// The mock is deliberately dumb — scripted responses in, recorded calls out. It
// models the host's SHAPE, not a database. A test that needs real SQL semantics
// is testing the wrong layer.

package oramahost

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unsafe"
)

// =============================================================================
// Buffer table — the host-side counterpart to guest linear memory
// =============================================================================

var hostBuffers [][]byte

// packHost stores s and returns (index<<32 | len), mirroring the engine's
// WriteToGuest encoding with an index where the guest build has an address.
func packHost(s string) uint64 {
	if s == "" {
		return 0
	}
	hostBuffers = append(hostBuffers, []byte(s))
	return uint64(len(hostBuffers)-1)<<32 | uint64(len(s))
}

// readGuestBuffer is the host twin of the wasm decoder. Same call site, same
// contract, different transport — see the note at the top of this file.
func readGuestBuffer(packed uint64) string {
	if packed == 0 {
		return ""
	}
	idx, length := uint32(packed>>32), uint32(packed)
	if length == 0 || int(idx) >= len(hostBuffers) {
		return ""
	}
	return string(hostBuffers[idx][:length])
}

// readArg reconstructs a (*byte, uint32) argument. Unlike the return path this
// needs no translation: the pointer is a genuine Go pointer handed over by
// strPtr/bytePtr in the same process.
func readArg(ptr *byte, length uint32) string {
	if ptr == nil || length == 0 {
		return ""
	}
	return unsafe.String(ptr, length)
}

// =============================================================================
// The mock
// =============================================================================

// SQLCall is one query or statement as the function issued it.
type SQLCall struct {
	Query string
	Args  string // the JSON array the wrapper marshalled
}

// InvokeCall is one function invocation: the function and its payload.
type InvokeCall struct {
	Name    string
	Payload string
}

// WebRTCCall is one webrtc_* host call: "admit" (Device, TTLSeconds), "kick",
// "kick_device" (Device), "mute" or "mute_video" (Muted).
type WebRTCCall struct {
	Op         string
	Room       string
	User       string
	Device     string
	TTLSeconds int64
	Muted      bool
	// VideoMuted: admit_with_mutes only — the other calls name one kind.
	VideoMuted bool
}

// DeviceAdmissionCall is one approve_device, deny_device or revoke_device.
type DeviceAdmissionCall struct {
	// Op is "approve", "deny" or "revoke".
	Op      string
	Subject string
	Device  string
	// Evidence: revoke_device only — what the gateway keeps with the tombstone.
	Evidence string
}

// RawResponse is one set_http_response: what a raw-HTTP function answered with.
type RawResponse struct {
	Status uint32
	Body   string
}

// HTTPCall is one http_fetch: its method, URL, the headers sent (JSON, "" for
// none) and the body.
type HTTPCall struct {
	Method  string
	URL     string
	Headers string
	Body    string
}

// CapabilityMintCall is one capability_mint: the resource and the lifetime.
type CapabilityMintCall struct {
	Resource   string
	TTLSeconds int64
}

// PublishCall is one pubsub publish.
type PublishCall struct {
	Topic string
	Data  string
}

// PushCall is one push_send.
type PushCall struct {
	UserID  string
	Message string
}

// HostMock is the scripted host a test drives. Reset it with ResetHost.
type HostMock struct {
	// Identity + config the function reads.
	CallerWallet string
	CallerJWT    string
	// CallerAttestationVerdict is what get_caller_attestation_verdict answers:
	// the gateway's judgement of the caller's attestation under the
	// namespace's current policy, as JSON.
	CallerAttestationVerdict string
	// CallerDeviceID is what get_caller_device_id answers: the device the
	// caller's session is bound to (the gateway's `did`), "" for none.
	CallerDeviceID string
	// CallerDeviceState is what get_caller_device_state answers: "pending" for the restricted session of a device the
	// namespace has yet to admit, "active", "" for a session bound to none.
	CallerDeviceState string
	RequestID         string
	WSClientID        string
	Env               map[string]string
	Secrets           map[string]string

	// Scripted responses, consumed in order. An exhausted queue yields "",
	// which models a FAILED host call: DBQueryInto reports it as false. The
	// engine sends zero rows as `[]` or `null`, never "" — script `[]` for an
	// empty result.
	QueryResults   []string
	ExecuteResults []string // for the V2 envelope
	TxResults      []string
	BatchResults   []string
	InvokeResults  []string
	PushResults    []string // push_send_topic answers; "" = one device delivered
	HTTPResults    []string
	// HTTPResponder, when set, answers each http_fetch from its body instead of
	// HTTPResults: for a function whose calls' order is its own business and
	// whose answers depend on what each asks (nft-reconcile, by collection).
	HTTPResponder func(body string) string
	// HTTPCalls: every http_fetch the function made, in order. Each takes
	// HTTPTakesMs of the scripted clock (ClockMs, when set) — a storage network
	// that answers in 26 s, for a test of what a run does with its time.
	HTTPCalls   []HTTPCall
	HTTPTakesMs int64
	// TxTakesMs: each db_transaction takes this much of the scripted clock
	// (ClockMs, when set) — for a test of what a bounded prune does with its
	// time.
	TxTakesMs int64
	// PushTakesMs: each push_send_topic takes this much of the scripted clock
	// (ClockMs, when set) — a provider's round trip, for a test of what a
	// fan-out does with its invocation's time.
	PushTakesMs int64
	// TxAutoWhenEmpty: a transaction met with TxResults exhausted answers as
	// TxAuto instead of failing — for a test of many commits that are not its
	// subject (a fan-out's claims).
	TxAutoWhenEmpty bool
	// RawResponses: every set_http_response, in order.
	RawResponses []RawResponse

	// RowsAffected returned by the v1 db_execute (a bare count, not an envelope).
	RowsAffected uint32

	// TxReadRows answers a read inside a TxAuto commit whose SQL holds the key
	// with those rows (a JSON array) — for a commit that reads back what it
	// wrote. Unmatched reads answer as TxAuto always does.
	TxReadRows map[string]string

	// PushDevicesOf, when set, answers AccountPushDevicesSQL
	// without consuming QueryResults: the devices of each account the
	// statement names (and of the one device, when it names one), in the
	// statement's order. For a fan-out over many accounts, whose chunks each
	// read their devices. The read still lands in Queries.
	PushDevicesOf func(userID, deviceID string) []PushDevice
	// FeedPositionsOf, when set, answers FeedPositionsSQL without
	// consuming QueryResults: each account's own position of the event (0 for
	// none). The read still lands in Queries.
	FeedPositionsOf func(userID string) int64
	// Suspended answers CallerSuspendedSQL without
	// consuming QueryResults: the accounts a suspension holds for (none by
	// default, so a test that never thinks of suspension reads "not
	// suspended"). SuspensionReadFails makes the read fail;
	// SuspensionReads records the accounts asked about.
	Suspended           map[string]bool
	SuspensionReadFails bool
	SuspensionReads     []string

	// Everything the function did, in order.
	Queries []SQLCall
	// RecordLanded: the record a refusal's second look finds — a run of the
	// same request that committed after this one first looked. None when
	// empty.
	RecordLanded  string
	RecordRereads []SQLCall
	Executes      []SQLCall
	TxOps         []string
	Publishes     []PublishCall
	// PublishBatchesLand: pubsub_publish_batch answers success. Off, every
	// batch answers 0, as it always has here: the callers that ignore the
	// answer (a wake the sweep owes again) are tested on the failing path, and
	// one that acts on it (signaling-relay) says it needs this.
	PublishBatchesLand bool
	// PublishCount: messages published so far, as the host counts them;
	// PublishesRefused: those the host refused (past its per-invocation budget,
	// or in a batch past its size) — lost wakes.
	PublishCount     int
	PublishesRefused int
	Pushes           []PushCall
	// Invokes: every synchronous function_invoke the function made.
	Invokes []InvokeCall
	// AsyncInvokes: every function_invoke_async the function made. It is
	// accepted unless RejectAsyncInvokes (the host's backpressure).
	AsyncInvokes       []InvokeCall
	RejectAsyncInvokes bool
	// InvokeFailures: what function_invoke_last_error reads after each
	// function_invoke or function_invoke_async, in order, as the host's JSON
	// ({"error","code","retry_after"}); "" (or an exhausted queue) is a call
	// that failed nothing. Each invoke replaces the last, as the host's slot does.
	InvokeFailures   []string
	lastInvokeFailed string
	// DeviceAdmissions: every approve_device / deny_device / revoke_device the function made,
	// in order. Each succeeds unless RejectDeviceAdmissions (the gateway
	// answered 0: not the account's device, revoked, or a policy other than
	// `function`).
	DeviceAdmissions       []DeviceAdmissionCall
	RejectDeviceAdmissions bool
	// WebRTC: every webrtc_admit_with_mutes / webrtc_kick / webrtc_mute, in order. Each
	// succeeds unless RejectWebRTC (the host refused or the room store failed).
	WebRTC       []WebRTCCall
	RejectWebRTC bool
	// RejectWebRTCKicks: only webrtc_kick / webrtc_kick_device fail — an
	// admission that landed and could not be taken back.
	RejectWebRTCKicks bool
	// AdmissionAnswer, when set, is what webrtc_admit_with_mutes answers in
	// place of the gateway's own — an answer the call cannot read.
	AdmissionAnswer string
	// RejectAdmits: webrtc_admit_with_mutes answers 0 and the kicks still work
	// (the gateway's 0 after a commit, or before one).
	RejectAdmits bool
	// RejectAdmitsAfter, when > 0, refuses every webrtc_admit_with_mutes once
	// that many have been made — a refusal in a later round.
	RejectAdmitsAfter int
	Logs              []string
	// ErrorLogs holds what was logged at error, also in Logs: a test of what
	// must be said loudly checks the level, not only the words.
	ErrorLogs []string
	CacheSets map[string]string

	// Counter handed out by cache_incr, so an idempotency claim can be scripted.
	CacheCounter uint64

	// ClockMs, when set, is what NowMillis/NowIso answer: a test that judges
	// time (credential lapse) must not start failing the day its
	// fixtures' dates pass. Zero: the real clock.
	ClockMs int64

	// CallerCapability is what get_caller_capability answers: the grant of the
	// capability the caller's socket was opened with, as JSON, "" for a socket
	// opened on a credential.
	CallerCapability string
	// CapabilityMints: every capability_mint the function made, in order. Each
	// is answered with a grant made up from its resource unless
	// RejectCapabilityMints, or once RejectCapabilityMintsAfter (> 0) mints
	// were made — the gateway's 0 (an unattested device, no cluster secret).
	CapabilityMints            []CapabilityMintCall
	RejectCapabilityMints      bool
	RejectCapabilityMintsAfter int
	// FileFetchCapMints: every storage_fetch_cap_mint_file the function made,
	// in order (storedfile.go). Each is answered with `count` caps made up from
	// its file id unless the id is in RejectFileFetchCapMints — the host's 0 (a
	// file the namespace does not hold, an unattested device, no cluster secret).
	FileFetchCapMints       []FileFetchCapMintCall
	RejectFileFetchCapMints map[string]bool

	// WebSocket pubsub bridges: the topics bridged, and the ones a test makes
	// the host fail to bridge.
	Bridged        []string
	Unbridged      []string // WSPubSubUnbridge topics, in order
	BridgeFailures []string
}

// Host is the live mock. Tests read it after the call to assert.
var Host = newHostMock()

func newHostMock() *HostMock {
	return &HostMock{
		// Every scripted caller calls through one session, which every
		// scripted device of the caller is bound to (BoundToTheCaller).
		CallerDeviceID: TestSessionDeviceID,
		// An admitted session: what every scripted caller is unless a test
		// scripts a pending device.
		CallerDeviceState: "active",
		Env:               map[string]string{},
		Secrets:           map[string]string{},
		CacheSets:         map[string]string{},
	}
}

// ResetHost clears all state between tests. Call it in a t.Cleanup or at the
// top of every test — the mock and the buffer table are package-level, so a
// leftover scripted response is a cross-test dependency waiting to happen.
func ResetHost() {
	Host = newHostMock()
	StorageStats, StorageStatCalls = nil, nil
	FileStats, FileStatCalls = nil, nil
	FileDeletes, FileDeleteCalls, FileDeleteSequence, FileDeleteTakesMs = nil, nil, nil, 0
	FileDeleteImmediate, ObjectDeleteImmediate = nil, nil
	FileDeleteManyCalls, FileDeleteManyImmediate, FileDeleteManyAnswers = nil, nil, nil
	ObjectDeletes, ObjectDeleteCalls = nil, nil
	publishesMade = 0
	hostBuffers = nil
	googleAccessToken = ""
}

// next pops the head of a scripted queue, or "" when the queue is empty.
func next(queue *[]string) string {
	if len(*queue) == 0 {
		return ""
	}
	head := (*queue)[0]
	*queue = (*queue)[1:]
	return head
}

// =============================================================================
// Context
// =============================================================================

func rawGetCallerWallet() uint64     { return packHost(Host.CallerWallet) }
func rawGetCallerJwtSubject() uint64 { return packHost(Host.CallerJWT) }
func rawGetRequestID() uint64        { return packHost(Host.RequestID) }
func rawGetCallerAttestationVerdict() uint64 {
	return packHost(Host.CallerAttestationVerdict)
}
func rawGetCallerDeviceID() uint64 { return packHost(Host.CallerDeviceID) }
func rawGetCallerDeviceState() uint64 {
	return packHost(Host.CallerDeviceState)
}
func rawGetWSClientID() uint64 { return packHost(Host.WSClientID) }

func rawGetEnv(keyPtr *byte, keyLen uint32) uint64 {
	return packHost(Host.Env[readArg(keyPtr, keyLen)])
}

func rawGetSecret(namePtr *byte, nameLen uint32) uint64 {
	return packHost(Host.Secrets[readArg(namePtr, nameLen)])
}

// =============================================================================
// Database
// =============================================================================

func rawDBQuery(qp *byte, ql uint32, ap *byte, al uint32) uint64 {
	noteSQL(readArg(qp, ql))
	Host.Queries = append(Host.Queries, SQLCall{readArg(qp, ql), readArg(ap, al)})
	return packHost(next(&Host.QueryResults))
}

func rawDBQueryV2(qp *byte, ql uint32, ap *byte, al uint32) uint64 {
	q := readArg(qp, ql)
	noteSQL(q)
	if q == recordReadSQL && rereading {
		// A refusal's second look at the record
		// (refuseOpenWrite). It finds none unless the test says a run of the
		// same request committed in between (RecordLanded) — kept apart from
		// the scripted reads, which are the function's own.
		Host.RecordRereads = append(Host.RecordRereads, SQLCall{q, readArg(ap, al)})
		if Host.RecordLanded != "" {
			return packHost(Host.RecordLanded)
		}
		return packHost(NoRecord)
	}
	if q == CallerSuspendedSQL {
		return packHost(scriptedSuspension(readArg(ap, al)))
	}
	Host.Queries = append(Host.Queries, SQLCall{q, readArg(ap, al)})
	if q == AccountPushDevicesSQL && Host.PushDevicesOf != nil {
		return packHost(scriptedPushDevices(readArg(ap, al)))
	}
	if q == FeedPositionsSQL && Host.FeedPositionsOf != nil {
		return packHost(scriptedFeedPositions(readArg(ap, al)))
	}
	return packHost(next(&Host.QueryResults))
}

// scriptedSuspension answers CallerSuspendedSQL from Host.Suspended.
func scriptedSuspension(args string) string {
	var a []string
	if json.Unmarshal([]byte(args), &a) != nil || len(a) != 1 {
		return ""
	}
	Host.SuspensionReads = append(Host.SuspensionReads, a[0])
	if Host.SuspensionReadFails {
		return ""
	}
	holds := 0
	if Host.Suspended[a[0]] {
		holds = 1
	}
	out, _ := json.Marshal(map[string]interface{}{"rows": []map[string]int{{"holds": holds}}})
	return string(out)
}

// scriptedPushDevices answers AccountPushDevicesSQL from Host.PushDevicesOf.
func scriptedPushDevices(args string) string {
	var a []string
	var users []string
	if json.Unmarshal([]byte(args), &a) != nil || len(a) != 3 || json.Unmarshal([]byte(a[0]), &users) != nil {
		return ""
	}
	rows := []PushDevice{}
	for _, u := range users {
		rows = append(rows, Host.PushDevicesOf(u, a[1])...)
	}
	out, _ := json.Marshal(map[string]interface{}{"rows": rows})
	return string(out)
}

// scriptedFeedPositions answers FeedPositionsSQL from Host.FeedPositionsOf: the
// accounts are its last argument.
func scriptedFeedPositions(args string) string {
	var a []json.RawMessage
	var list string
	var users []string
	if json.Unmarshal([]byte(args), &a) != nil || len(a) == 0 ||
		json.Unmarshal(a[len(a)-1], &list) != nil || json.Unmarshal([]byte(list), &users) != nil {
		return ""
	}
	type row struct {
		UserID string `json:"user_id"`
		Seq    int64  `json:"seq"`
	}
	rows := []row{}
	for _, u := range users {
		rows = append(rows, row{u, Host.FeedPositionsOf(u)})
	}
	out, _ := json.Marshal(map[string]interface{}{"rows": rows})
	return string(out)
}

func rawDBExecute(qp *byte, ql uint32, ap *byte, al uint32) uint32 {
	noteSQL(readArg(qp, ql))
	Host.Executes = append(Host.Executes, SQLCall{readArg(qp, ql), readArg(ap, al)})
	return Host.RowsAffected
}

func rawDBExecuteV2(qp *byte, ql uint32, ap *byte, al uint32) uint64 {
	noteSQL(readArg(qp, ql))
	Host.Executes = append(Host.Executes, SQLCall{readArg(qp, ql), readArg(ap, al)})
	if r := next(&Host.ExecuteResults); r != "" {
		return packHost(r)
	}
	// Default to the success envelope the engine sends, so a test that only
	// cares about WHAT was executed does not have to script every statement.
	return packHost(fmt.Sprintf(`{"rows_affected":%d}`, Host.RowsAffected))
}

func rawDBTransaction(opsPtr *byte, opsLen uint32) uint64 {
	raw := readArg(opsPtr, opsLen)
	captureOps(raw)
	Host.TxOps = append(Host.TxOps, raw)
	if Host.ClockMs != 0 {
		Host.ClockMs += Host.TxTakesMs
	}
	r := next(&Host.TxResults)
	if r == "" && Host.TxAutoWhenEmpty {
		r = TxAuto
	}
	switch r {
	case TxAuto:
		r = autoTx(raw, 1)
	case TxAutoLost:
		r = autoTx(raw, 0)
	case TxAutoRefused:
		r = autoTx(raw, 2)
	}
	return packHost(r)
}

// TestSessionDeviceID is the session (the gateway's `did`) every scripted
// caller calls through.
const TestSessionDeviceID = "did-test"

// BoundToTheCaller is CallerDeviceQueries' last two results for a device bound
// to the scripted caller's session: its binding, and the session's own-device
// read left empty — these fixtures are about the device named.
const BoundToTheCaller = `{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}`

// BoundRows is the binding's rows, for a batch built with BatchOf (followed by
// NoRows for the session's own-device read).
var BoundRows = []map[string]interface{}{{"session_device_id": TestSessionDeviceID}}

// NoRows is a read that found nothing, for a batch built with BatchOf.
var NoRows = []map[string]interface{}{}

// TxAuto, scripted as a transaction's answer, commits it with exactly one
// result per statement, as the host does: rows_affected 1 for every exec; for
// a read of `event_seq`, a next_seq of AutoSeq for every topic it names, so a
// test can assert the wakes; for a guard's read-back (`AS applied`), 1; no rows
// for any other read. For tests that
// assert what was written, not how many statements it took.
const TxAuto = "<tx-auto>"

// TxAutoLost is TxAuto whose FIRST statement changed nothing: a guarded write
// that found, at the moment of the write, that its state had moved.
const TxAutoLost = "<tx-auto-lost>"

// TxAutoRefused is TxAuto for a client write whose guard refused it in its
// commit: its record reads back applied 0, with its refusal.
const TxAutoRefused = "<tx-auto-refused>"

// AutoSeq is the seq TxAuto reads back for every topic.
const AutoSeq = 9

// firstAffected is the first statement's rows_affected; 2 is TxAutoRefused.
func autoTx(raw string, firstAffected int) string {
	var batch struct {
		Ops []struct {
			Kind string        `json:"kind"`
			SQL  string        `json:"sql"`
			Args []interface{} `json:"args"`
		} `json:"ops"`
	}
	if err := json.Unmarshal([]byte(raw), &batch); err != nil {
		panic("TxAuto: undecodable transaction: " + err.Error())
	}
	results := make([]map[string]interface{}, 0, len(batch.Ops))
	refused := firstAffected == 2
	if refused {
		firstAffected = 1
	}
	var record []interface{}
	recordSQL := ""
	for i, op := range batch.Ops {
		if op.Kind != string(DBOpQuery) && strings.HasPrefix(strings.TrimSpace(op.SQL), "INSERT INTO idempotency_log") &&
			!strings.Contains(op.SQL, "'account.vanish.group'") {
			record, recordSQL = op.Args, op.SQL
		}
		if op.Kind == string(DBOpQuery) && strings.HasPrefix(strings.TrimSpace(op.SQL), "SELECT request_digest") && record != nil {
			// A client write reading back its own record: as its insert wrote
			// it (ClientWrite) — applied at AutoSeq, or refused.
			results = append(results, map[string]interface{}{"kind": "query", "rows": []map[string]interface{}{
				recordRead(recordSQL, record, refused)}})
			continue
		}
		if op.Kind != string(DBOpQuery) {
			affected := 1
			if i == 0 {
				affected = firstAffected
			}
			results = append(results, map[string]interface{}{"kind": "exec", "rows_affected": affected})
			continue
		}
		rows := []map[string]interface{}{}
		if scripted, ok := txReadRows(op.SQL); ok {
			results = append(results, map[string]interface{}{"kind": "query", "rows": scripted})
			continue
		}
		if strings.Contains(op.SQL, "AS applied") {
			// A guarded write's read-back (SpaceCommit): it landed exactly when
			// the first statement changed something.
			rows = append(rows, map[string]interface{}{"applied": firstAffected})
		}
		if strings.Contains(op.SQL, "FROM event_seq") {
			for _, a := range op.Args {
				rows = append(rows, map[string]interface{}{"topic": a, "next_seq": AutoSeq})
			}
		} else if strings.Contains(op.SQL, "AS next_seq, applied FROM") {
			// A group change's part record: applied at AutoSeq, or — the
			// group no longer the owner's (TxAutoRefused) — not, with no seq.
			if refused {
				rows = append(rows, map[string]interface{}{"next_seq": nil, "applied": 0})
			} else {
				rows = append(rows, map[string]interface{}{"next_seq": AutoSeq, "applied": 1})
			}
		}
		results = append(results, map[string]interface{}{"kind": "query", "rows": rows})
	}
	out, err := json.Marshal(map[string]interface{}{"committed": true, "results": results})
	if err != nil {
		panic(err)
	}
	return string(out)
}

// recordRead is the row a client write's record insert (its SQL and args)
// reads back as: its digest, applied — at AutoSeq when it has a home topic —
// with its done answer, or refused with its refusal.
func recordRead(sql string, args []interface{}, refused bool) map[string]interface{} {
	// The home topic is the record's fourth argument after the guard's: a
	// write with none passes ''.
	home := false
	for i, a := range args {
		if s, ok := a.(string); ok && strings.HasPrefix(s, `{"result"`) && i > 0 {
			if h, ok := args[i-1].(string); ok && h != "" {
				home = true
			}
			break
		}
	}
	row := map[string]interface{}{"request_digest": args[2], "applied": 1, "server_seq": nil}
	if home {
		row["server_seq"] = AutoSeq
	}
	// The done answer is the first answer among the args; the refusal is
	// always the last arg (ClientWrite.ops).
	var done string
	for _, a := range args {
		if s, ok := a.(string); ok && strings.HasPrefix(s, `{"result"`) {
			done = s
			break
		}
	}
	// A refusal built in SQL (RefusedFrom) is no arg: the mock answers it as
	// one, named "refused".
	refusal, _ := args[len(args)-1].(string)
	if !strings.HasPrefix(refusal, `{"result"`) {
		refusal = `{"result":null,"error":{"code":"REFUSED","message":"refused","retryable":false,"details":{"reason":"refused"}}}`
	}
	if refused {
		row["applied"], row["server_seq"], row["answer"] = 0, nil, refusal
		return row
	}
	var answer map[string]map[string]interface{}
	if err := json.Unmarshal([]byte(done), &answer); err != nil {
		panic("TxAuto: a client write's done answer is not JSON: " + err.Error())
	}
	if home && answer["result"] != nil {
		answer["result"]["server_seq"] = AutoSeq
	}
	out, _ := json.Marshal(answer)
	row["answer"] = string(out)
	return row
}

func rawDBQueryBatch(opsPtr *byte, opsLen uint32) uint64 {
	captureOps(readArg(opsPtr, opsLen))
	Host.TxOps = append(Host.TxOps, readArg(opsPtr, opsLen))
	return packHost(next(&Host.BatchResults))
}

func rawExecAndPublish(opsPtr *byte, opsLen uint32, tp *byte, tl uint32, dp *byte, dl uint32) uint64 {
	captureOps(readArg(opsPtr, opsLen))
	Host.TxOps = append(Host.TxOps, readArg(opsPtr, opsLen))
	Host.Publishes = append(Host.Publishes, PublishCall{readArg(tp, tl), readArg(dp, dl)})
	return packHost(next(&Host.TxResults))
}

// =============================================================================
// Cache
// =============================================================================

func rawCacheGet(kp *byte, kl uint32) uint64 { return packHost(Host.CacheSets[readArg(kp, kl)]) }

func rawCacheSet(kp *byte, kl uint32, vp *byte, vl uint32, _ uint64) {
	Host.CacheSets[readArg(kp, kl)] = readArg(vp, vl)
}

func rawCacheIncr(_ *byte, _ uint32) uint64 {
	Host.CacheCounter++
	return Host.CacheCounter
}

func rawCacheIncrBy(_ *byte, _ uint32, delta uint64) uint64 {
	Host.CacheCounter += delta
	return Host.CacheCounter
}

// =============================================================================
// Network
// =============================================================================

func rawHTTPFetch(mp *byte, ml uint32, up *byte, ul uint32, hp *byte, hl uint32, bp *byte, bl uint32) uint64 {
	Host.HTTPCalls = append(Host.HTTPCalls, HTTPCall{readArg(mp, ml), readArg(up, ul), readArg(hp, hl), readArg(bp, bl)})
	if Host.ClockMs != 0 {
		Host.ClockMs += Host.HTTPTakesMs
	}
	if Host.HTTPResponder != nil {
		return packHost(Host.HTTPResponder(readArg(bp, bl)))
	}
	return packHost(next(&Host.HTTPResults))
}

func rawAnyoneFetch(_ *byte, _ uint32, _ *byte, _ uint32, _ *byte, _ uint32, _ *byte, _ uint32) uint64 {
	return packHost(next(&Host.HTTPResults))
}

func rawSetHTTPResponse(status uint32, _ *byte, _ uint32, bp *byte, bl uint32) uint32 {
	Host.RawResponses = append(Host.RawResponses, RawResponse{status, readArg(bp, bl)})
	return 0
}

func rawFunctionInvoke(np *byte, nl uint32, pp *byte, pl uint32) uint64 {
	Host.Invokes = append(Host.Invokes, InvokeCall{readArg(np, nl), readArg(pp, pl)})
	Host.lastInvokeFailed = next(&Host.InvokeFailures)
	return packHost(next(&Host.InvokeResults))
}

func rawFunctionInvokeAsync(np *byte, nl uint32, pp *byte, pl uint32) uint32 {
	Host.AsyncInvokes = append(Host.AsyncInvokes, InvokeCall{readArg(np, nl), readArg(pp, pl)})
	Host.lastInvokeFailed = next(&Host.InvokeFailures)
	if Host.RejectAsyncInvokes {
		return 0
	}
	return 1
}

func rawFunctionInvokeLastError() uint64 { return packHost(Host.lastInvokeFailed) }

func rawTurnCredentials() uint64 { return packHost(next(&Host.HTTPResults)) }

func rawWebRTCAdmitWithMutes(rp *byte, rl uint32, up *byte, ul uint32, dp *byte, dl uint32, ttl int64, muted, videoMuted uint32) uint64 {
	room, user, device := readArg(rp, rl), readArg(up, ul), readArg(dp, dl)
	made := 0
	for _, c := range Host.WebRTC {
		if c.Op == "admit_with_mutes" {
			made++
		}
	}
	Host.WebRTC = append(Host.WebRTC, WebRTCCall{Op: "admit_with_mutes", Room: room, User: user, Device: device,
		TTLSeconds: ttl, Muted: muted != 0, VideoMuted: videoMuted != 0})
	if Host.RejectWebRTC || Host.RejectAdmits || (Host.RejectAdmitsAfter > 0 && made >= Host.RejectAdmitsAfter) {
		return 0
	}
	if Host.AdmissionAnswer != "" {
		return packHost(Host.AdmissionAnswer)
	}
	// The gateway's own answer: the admission with the mutes
	// it recorded, stated whichever way.
	return packHost(fmt.Sprintf(
		`{"room":%q,"user_id":%q,"device_id":%q,"expires_at":1,"muted":%t,"video_muted":%t}`,
		room, user, device, muted != 0, videoMuted != 0))
}

func rawWebRTCKick(rp *byte, rl uint32, up *byte, ul uint32) uint32 {
	Host.WebRTC = append(Host.WebRTC, WebRTCCall{Op: "kick", Room: readArg(rp, rl), User: readArg(up, ul)})
	if Host.RejectWebRTC || Host.RejectWebRTCKicks {
		return 0
	}
	return 1
}

func rawWebRTCMute(rp *byte, rl uint32, up *byte, ul uint32, muted uint32) uint32 {
	Host.WebRTC = append(Host.WebRTC, WebRTCCall{Op: "mute", Room: readArg(rp, rl), User: readArg(up, ul), Muted: muted != 0})
	if Host.RejectWebRTC {
		return 0
	}
	return 1
}

func rawWebRTCKickDevice(rp *byte, rl uint32, up *byte, ul uint32, dp *byte, dl uint32) uint32 {
	Host.WebRTC = append(Host.WebRTC, WebRTCCall{Op: "kick_device", Room: readArg(rp, rl), User: readArg(up, ul), Device: readArg(dp, dl)})
	if Host.RejectWebRTC || Host.RejectWebRTCKicks {
		return 0
	}
	return 1
}

func rawWebRTCMuteVideo(rp *byte, rl uint32, up *byte, ul uint32, muted uint32) uint32 {
	Host.WebRTC = append(Host.WebRTC, WebRTCCall{Op: "mute_video", Room: readArg(rp, rl), User: readArg(up, ul), Muted: muted != 0})
	if Host.RejectWebRTC {
		return 0
	}
	return 1
}

// =============================================================================
// Capabilities
// =============================================================================

func rawGetCallerCapability() uint64 { return packHost(Host.CallerCapability) }

// rawCapabilityMint answers as the gateway does (hostfunctions/capability.go):
// the token and the grant, the capability id 32 hex characters, issued by the
// caller's session device. The id and the token are numbered by the mint, so
// a test can tell them apart and match them to their resource.
func rawCapabilityMint(rp *byte, rl uint32, ttl int64) uint64 {
	resource := readArg(rp, rl)
	made := len(Host.CapabilityMints)
	Host.CapabilityMints = append(Host.CapabilityMints, CapabilityMintCall{Resource: resource, TTLSeconds: ttl})
	if Host.RejectCapabilityMints || (Host.RejectCapabilityMintsAfter > 0 && made >= Host.RejectCapabilityMintsAfter) {
		return 0
	}
	out, err := json.Marshal(map[string]interface{}{
		"token":         fmt.Sprintf("cap-token-%d", made),
		"cap_id":        fmt.Sprintf("%032x", made+1),
		"resource":      resource,
		"issuer_device": Host.CallerDeviceID,
		"expires_at":    hostNowMillis()/1000 + ttl,
	})
	if err != nil {
		panic(err)
	}
	return packHost(string(out))
}

// =============================================================================
// Device admission
// =============================================================================

func rawApproveDevice(sp *byte, sl uint32, dp *byte, dl uint32) uint32 {
	Host.DeviceAdmissions = append(Host.DeviceAdmissions,
		DeviceAdmissionCall{Op: "approve", Subject: readArg(sp, sl), Device: readArg(dp, dl)})
	if Host.RejectDeviceAdmissions {
		return 0
	}
	return 1
}

func rawDenyDevice(sp *byte, sl uint32, dp *byte, dl uint32) uint32 {
	Host.DeviceAdmissions = append(Host.DeviceAdmissions,
		DeviceAdmissionCall{Op: "deny", Subject: readArg(sp, sl), Device: readArg(dp, dl)})
	if Host.RejectDeviceAdmissions {
		return 0
	}
	return 1
}

func rawRevokeDevice(sp *byte, sl uint32, dp *byte, dl uint32, ep *byte, el uint32) uint32 {
	Host.DeviceAdmissions = append(Host.DeviceAdmissions, DeviceAdmissionCall{
		Op: "revoke", Subject: readArg(sp, sl), Device: readArg(dp, dl), Evidence: readArg(ep, el),
	})
	if Host.RejectDeviceAdmissions {
		return 0
	}
	return 1
}

// =============================================================================
// PubSub + push
// =============================================================================

func rawPubSubPublish(tp *byte, tl uint32, dp *byte, dl uint32) uint32 {
	Host.Publishes = append(Host.Publishes, PublishCall{readArg(tp, tl), readArg(dp, dl)})
	// The host's count, and its refusal past it (pubsub.go, 0.3.13).
	if Host.PublishCount++; Host.PublishCount > HostMaxPublishesPerInvocation {
		Host.PublishesRefused++
		return 0
	}
	// 1 is success (`PubSubPublish` compares against it). Returning 0 made
	// every publish in every test a failed one, so no test could observe a
	// function acting on a publish that worked.
	return 1
}

func rawPubSubPublishBatch(mp *byte, ml uint32) uint32 {
	Host.Publishes = append(Host.Publishes, PublishCall{Topic: "<batch>", Data: readArg(mp, ml)})
	var entries []json.RawMessage
	_ = json.Unmarshal([]byte(readArg(mp, ml)), &entries)
	// The host's bounds (pubsub.go, 0.3.13): a batch past HostMaxPublishBatch
	// is refused whole, and every message past the invocation's budget.
	if len(entries) > HostMaxPublishBatch {
		Host.PublishesRefused += len(entries)
		return 0
	}
	if Host.PublishCount += len(entries); Host.PublishCount > HostMaxPublishesPerInvocation {
		Host.PublishesRefused += len(entries)
		return 0
	}
	if Host.PublishBatchesLand {
		return 1
	}
	return 0
}

// =============================================================================
// WebSocket
// =============================================================================

func rawWSSend(cp *byte, cl uint32, dp *byte, dl uint32) uint32 {
	Host.Publishes = append(Host.Publishes, PublishCall{"ws:" + readArg(cp, cl), readArg(dp, dl)})
	return 0
}

func rawWSBroadcast(tp *byte, tl uint32, dp *byte, dl uint32) uint32 {
	Host.Publishes = append(Host.Publishes, PublishCall{"ws-broadcast:" + readArg(tp, tl), readArg(dp, dl)})
	return 0
}

// rawWSPubSubBridge records the topic and bridges it, unless the test named it
// in BridgeFailures.
func rawWSPubSubBridge(_ *byte, _ uint32, tp *byte, tl uint32) uint32 {
	topic := readArg(tp, tl)
	for _, failing := range Host.BridgeFailures {
		if failing == topic {
			return 0
		}
	}
	Host.Bridged = append(Host.Bridged, topic)
	return 1
}

func rawWSPubSubUnbridge(_ *byte, _ uint32, tp *byte, tl uint32) uint32 {
	Host.Unbridged = append(Host.Unbridged, readArg(tp, tl))
	return 1
}

// =============================================================================
// Ephemeral state
// =============================================================================

func rawEphemeralStateSet(tp *byte, tl uint32, kp *byte, kl uint32, vp *byte, vl uint32, _ int64) uint32 {
	Host.CacheSets[readArg(tp, tl)+"/"+readArg(kp, kl)] = readArg(vp, vl)
	return 0
}

func rawEphemeralStateClear(tp *byte, tl uint32, kp *byte, kl uint32) uint32 {
	delete(Host.CacheSets, readArg(tp, tl)+"/"+readArg(kp, kl))
	return 0
}

func rawEphemeralStateList(tp *byte, tl uint32) uint64 {
	_ = readArg(tp, tl)
	return packHost(next(&Host.QueryResults))
}

// =============================================================================
// Logging
// =============================================================================

func rawLogInfo(ptr *byte, size uint32) { Host.Logs = append(Host.Logs, readArg(ptr, size)) }
func rawLogError(ptr *byte, size uint32) {
	msg := readArg(ptr, size)
	Host.Logs = append(Host.Logs, msg)
	Host.ErrorLogs = append(Host.ErrorLogs, msg)
}

// txReadRows is the scripted answer to a read inside a TxAuto commit, if any.
func txReadRows(sql string) ([]map[string]interface{}, bool) {
	for key, raw := range Host.TxReadRows {
		if !strings.Contains(sql, key) {
			continue
		}
		var rows []map[string]interface{}
		if err := json.Unmarshal([]byte(raw), &rows); err != nil {
			panic("TxReadRows: undecodable rows for " + key + ": " + err.Error())
		}
		return rows, true
	}
	return nil, false
}

// hostNowMillis — the scripted clock when a test set one, the real one else.
func hostNowMillis() int64 {
	if Host.ClockMs != 0 {
		return Host.ClockMs
	}
	return time.Now().UnixMilli()
}

// =============================================================================
// Push to a topic (pushtopic.go)
// =============================================================================

// rawPushSendTopic records the send in Host.Pushes with the topic as
// "topic:<id>" (the PushCall's UserID field: no push names an account), takes
// PushTakesMs of the scripted clock, and answers from Host.PushResults ("" =
// one device delivered).
func rawPushSendTopic(tp *byte, tl uint32, mp *byte, ml uint32) uint64 {
	Host.Pushes = append(Host.Pushes, PushCall{"topic:" + readArg(tp, tl), readArg(mp, ml)})
	if Host.ClockMs != 0 {
		Host.ClockMs += Host.PushTakesMs
	}
	if r := next(&Host.PushResults); r != "" {
		return packHost(r)
	}
	// The field the envelope's reader takes (devices_succeeded): a fake that
	// answered another name left every test on the "no device got it" path.
	return packHost(`{"ok":true,"devices_attempted":1,"devices_succeeded":1}`)
}

// =============================================================================
// Storage fetch capabilities (fetchcaps.go)
// =============================================================================

// FileFetchCapMintCall is one storage_fetch_cap_mint_file: the file, how many,
// for how long (the lifetime word).
type FileFetchCapMintCall struct {
	FileID   string
	Count    int32
	Lifetime string
}

// rawStorageFetchCapMintFile answers as the host function is asked to
// (storedfile.go): {"namespace","file_id","lifetime","caps":[{"id","token",
// "revoke_key","expires_at":null}]}, each token numbered by the mint and its
// cap so a test can tell them apart.
func rawStorageFetchCapMintFile(ip *byte, il uint32, count int32, lp *byte, ll uint32) uint64 {
	fileID := readArg(ip, il)
	lifetime := readArg(lp, ll)
	made := len(Host.FileFetchCapMints)
	Host.FileFetchCapMints = append(Host.FileFetchCapMints,
		FileFetchCapMintCall{FileID: fileID, Count: count, Lifetime: lifetime})
	if Host.RejectFileFetchCapMints[fileID] || count < 1 {
		return 0
	}
	caps := make([]map[string]interface{}, count)
	for i := range caps {
		caps[i] = map[string]interface{}{
			"id":         fmt.Sprintf("%032x", made*100+i+1),
			"token":      fmt.Sprintf("fcap-%d-%d.%s", made, i, fileID),
			"revoke_key": fmt.Sprintf("rk-%d-%d", made, i),
			"expires_at": nil,
		}
	}
	out, err := json.Marshal(map[string]interface{}{
		"namespace": "example-ns", "file_id": fileID, "lifetime": lifetime, "caps": caps,
	})
	if err != nil {
		panic(err)
	}
	return packHost(string(out))
}

// =============================================================================
// Concealed capabilities (groupcalls.go)
// =============================================================================

// ConcealedMints: every capability_mint_concealed the function made, in order
// (a test resets it with the host). Each is also counted in
// Host.CapabilityMints, so RejectCapabilityMints refuses it as it refuses a
// plain mint.
var ConcealedMints []CapabilityMintCall

// rawCapabilityMintConcealed answers as the gateway does for a concealed mint
// (hostfunctions/capability.go): capability_mint's answer without
// "issuer_device".
func rawCapabilityMintConcealed(rp *byte, rl uint32, ttl int64) uint64 {
	resource := readArg(rp, rl)
	made := len(Host.CapabilityMints)
	Host.CapabilityMints = append(Host.CapabilityMints, CapabilityMintCall{Resource: resource, TTLSeconds: ttl})
	ConcealedMints = append(ConcealedMints, CapabilityMintCall{Resource: resource, TTLSeconds: ttl})
	if Host.RejectCapabilityMints || (Host.RejectCapabilityMintsAfter > 0 && made >= Host.RejectCapabilityMintsAfter) {
		return 0
	}
	out, err := json.Marshal(map[string]interface{}{
		"token":      fmt.Sprintf("cap-token-%d", made),
		"cap_id":     fmt.Sprintf("%032x", made+1),
		"resource":   resource,
		"expires_at": hostNowMillis()/1000 + ttl,
	})
	if err != nil {
		panic(err)
	}
	return packHost(string(out))
}

// =============================================================================
// Stored object size (storagestat.go)
// =============================================================================

// StorageStats scripts what storage_stat answers per content id: the gateway's
// JSON envelope as it is ({"cid","size_bytes"} or {"error","code"}). A cid with
// no entry answers 0, the host's failure. StorageStatCalls records every cid
// asked, in order (a test resets them with the host).
var (
	StorageStats     map[string]string
	StorageStatCalls []string
)

// rawStorageStat answers as the gateway does (hostfunctions/storage.go).
func rawStorageStat(cp *byte, cl uint32) uint64 {
	cid := readArg(cp, cl)
	StorageStatCalls = append(StorageStatCalls, cid)
	if r, ok := StorageStats[cid]; ok {
		return packHost(r)
	}
	return 0
}

// StoredAs scripts storage_stat answering `cid` with `size` bytes.
func StoredAs(cid string, size int64) {
	if StorageStats == nil {
		StorageStats = map[string]string{}
	}
	StorageStats[cid] = fmt.Sprintf(`{"cid":%q,"size_bytes":%d}`, cid, size)
}

// StatRefusedAs scripts storage_stat refusing `cid` with `code`
// (CONTENT_NOT_YET_VISIBLE, NOT_FOUND, FORBIDDEN, SERVICE_UNAVAILABLE...).
func StatRefusedAs(cid, code string) {
	if StorageStats == nil {
		StorageStats = map[string]string{}
	}
	StorageStats[cid] = fmt.Sprintf(`{"error":"refused","code":%q}`, code)
}

// =============================================================================
// Stored files (storedfile.go)
// =============================================================================

// FileStats scripts what storage_file_stat answers per file id: the host's JSON
// envelope as it is ({"file_id","state","size"} or {"error","code"}, Orama 0.4.10). An
// id with no entry answers 0, the host's failure. FileStatCalls records every
// id asked, in order (a test resets them with the host).
var (
	FileStats     map[string]string
	FileStatCalls []string
)

// rawStorageFileStat answers as the host function is asked to (storedfile.go).
func rawStorageFileStat(ip *byte, il uint32) uint64 {
	id := readArg(ip, il)
	FileStatCalls = append(FileStatCalls, id)
	if r, ok := FileStats[id]; ok {
		return packHost(r)
	}
	return 0
}

// FileStoredAs scripts storage_file_stat answering `id` as a file in `state`
// ("complete", "uploading") of `size` bytes.
func FileStoredAs(id, state string, size int64) {
	if FileStats == nil {
		FileStats = map[string]string{}
	}
	FileStats[id] = fmt.Sprintf(`{"file_id":%q,"state":%q,"size":%d}`, id, state, size)
}

// FileDeletes scripts what storage_file_delete answers per file id: the host's JSON envelope as
// it is ({"ok","file_id","status"} or {"error","code"}, Orama 0.4.13). An id with no entry answers
// as deleted ("ok"); FileDeleteRefusedAs and FileDeleteAnswers script the rest. FileDeleteCalls
// records every id asked, in order (a test resets them with the host).
var (
	FileDeletes     map[string]string
	FileDeleteCalls []string
	// FileDeleteSequence, when not empty, answers the calls in order before FileDeletes is read
	// (a test that scripts a run's answers, not each file's).
	FileDeleteSequence []string
	// FileDeleteTakesMs of the scripted clock (Host.ClockMs, when set) each call takes, as
	// HTTPTakesMs does for a request: a run's time budget counts the host's storage calls too.
	FileDeleteTakesMs int64
	// FileDeleteImmediate records, call by call with FileDeleteCalls, whether the call was
	// storage_file_delete_immediate (the blocks evicted at once) or storage_file_delete.
	FileDeleteImmediate []bool
)

// rawStorageFileDeleteImmediate answers as storage_file_delete_immediate: as rawStorageFileDelete,
// recorded as immediate.
func rawStorageFileDeleteImmediate(ip *byte, il uint32) uint64 {
	FileDeleteImmediate = append(FileDeleteImmediate, true)
	return storageFileDeleteAnswer(ip, il)
}

// rawStorageFileDelete answers as the host function is asked to (storedfile.go).
func rawStorageFileDelete(ip *byte, il uint32) uint64 {
	FileDeleteImmediate = append(FileDeleteImmediate, false)
	return storageFileDeleteAnswer(ip, il)
}

func storageFileDeleteAnswer(ip *byte, il uint32) uint64 {
	id := readArg(ip, il)
	FileDeleteCalls = append(FileDeleteCalls, id)
	if Host.ClockMs != 0 {
		Host.ClockMs += FileDeleteTakesMs
	}
	if len(FileDeleteSequence) > 0 {
		r := FileDeleteSequence[0]
		FileDeleteSequence = FileDeleteSequence[1:]
		if r == "" {
			return 0
		}
		return packHost(strings.ReplaceAll(r, "{id}", id))
	}
	if r, ok := FileDeletes[id]; ok {
		if r == "" {
			return 0
		}
		return packHost(r)
	}
	if FileDeleteImmediate[len(FileDeleteImmediate)-1] {
		return packHost(fmt.Sprintf(`{"ok":true,"file_id":%q,"status":"ok","evicted":"pending"}`, id))
	}
	return packHost(fmt.Sprintf(`{"ok":true,"file_id":%q,"status":"ok"}`, id))
}

// FileDeleteManyCalls records the ids of each storage_file_delete_many call, and
// FileDeleteManyImmediate its flag. FileDeleteManyAnswers, when not empty, answers
// the calls in order, as they are ("" is no answer); else each file is answered
// from FileDeletes, or as deleted (with `evicted: pending` when immediate).
var (
	FileDeleteManyCalls     [][]string
	FileDeleteManyImmediate []bool
	FileDeleteManyAnswers   []string
)

// rawStorageFileDeleteMany answers as storage_file_delete_many.
func rawStorageFileDeleteMany(ip *byte, il uint32, immediate uint32) uint64 {
	var ids []string
	_ = json.Unmarshal([]byte(readArg(ip, il)), &ids)
	FileDeleteManyCalls = append(FileDeleteManyCalls, ids)
	FileDeleteManyImmediate = append(FileDeleteManyImmediate, immediate == 1)
	if Host.ClockMs != 0 {
		Host.ClockMs += FileDeleteTakesMs
	}
	if len(FileDeleteManyAnswers) > 0 {
		r := FileDeleteManyAnswers[0]
		FileDeleteManyAnswers = FileDeleteManyAnswers[1:]
		if r == "" {
			return 0
		}
		return packHost(r)
	}
	results := make([]string, 0, len(ids))
	for _, id := range ids {
		if r, ok := FileDeletes[id]; ok {
			// A single call's answer, as one item of the list: named by its file.
			item := map[string]interface{}{}
			_ = json.Unmarshal([]byte(r), &item)
			item["file_id"] = id
			b, _ := json.Marshal(item)
			results = append(results, string(b))
			continue
		}
		if immediate == 1 {
			results = append(results, fmt.Sprintf(`{"file_id":%q,"ok":true,"status":"ok","evicted":"pending"}`, id))
		} else {
			results = append(results, fmt.Sprintf(`{"file_id":%q,"ok":true,"status":"ok"}`, id))
		}
	}
	return packHost(`{"ok":true,"results":[` + strings.Join(results, ",") + `]}`)
}

// FileDeleteAnswers scripts storage_file_delete answering `id` with `raw` as it is ("" is the
// host's failure: no answer).
func FileDeleteAnswers(id, raw string) {
	if FileDeletes == nil {
		FileDeletes = map[string]string{}
	}
	FileDeletes[id] = raw
}

// FileDeleteRefusedAs scripts storage_file_delete refusing `id` with `code`
// (NOT_FOUND, FORBIDDEN, SERVICE_UNAVAILABLE...).
func FileDeleteRefusedAs(id, code string) {
	FileDeleteAnswers(id, fmt.Sprintf(`{"error":"refused","code":%q}`, code))
}

// ObjectDeletes scripts what storage_delete answers per content id ({"ok":true} or
// {"error","code"}); a cid with no entry answers released. ObjectDeleteCalls records every cid.
var (
	ObjectDeletes     map[string]string
	ObjectDeleteCalls []string
	// ObjectDeleteImmediate records, call by call with ObjectDeleteCalls, whether the call was
	// storage_delete_immediate.
	ObjectDeleteImmediate []bool
)

// rawStorageDelete answers as the host function is asked to (rpc.go UnpinCID).
func rawStorageDelete(cp *byte, cl uint32) uint64 {
	ObjectDeleteImmediate = append(ObjectDeleteImmediate, false)
	return storageDeleteAnswer(cp, cl)
}

// rawStorageDeleteImmediate answers as storage_delete_immediate: as rawStorageDelete, recorded as
// immediate.
func rawStorageDeleteImmediate(cp *byte, cl uint32) uint64 {
	ObjectDeleteImmediate = append(ObjectDeleteImmediate, true)
	return storageDeleteAnswer(cp, cl)
}

func storageDeleteAnswer(cp *byte, cl uint32) uint64 {
	cid := readArg(cp, cl)
	ObjectDeleteCalls = append(ObjectDeleteCalls, cid)
	if Host.ClockMs != 0 {
		Host.ClockMs += FileDeleteTakesMs
	}
	if r, ok := ObjectDeletes[cid]; ok {
		if r == "" {
			return 0
		}
		return packHost(r)
	}
	return packHost(`{"ok":true}`)
}

// ObjectDeleteAnswers scripts storage_delete answering `cid` with `raw` ("" is no answer).
func ObjectDeleteAnswers(cid, raw string) {
	if ObjectDeletes == nil {
		ObjectDeletes = map[string]string{}
	}
	ObjectDeletes[cid] = raw
}

// FileStatRefusedAs scripts storage_file_stat refusing `id` with `code`
// (NOT_FOUND, SERVICE_UNAVAILABLE...).
func FileStatRefusedAs(id, code string) {
	if FileStats == nil {
		FileStats = map[string]string{}
	}
	FileStats[id] = fmt.Sprintf(`{"error":"refused","code":%q}`, code)
}
