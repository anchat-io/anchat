//go:build !wasip1

package oramahost

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// The group log's handlers against the mock host: what each reads, commits,
// charges and answers.

func glogHost() {
	ResetHost()
	Host.ClockMs = glogClock
	GlogTestSecrets()
}

func glogBody(v interface{}) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// glogStateBatch is readGlogAppendState's answer: the log, what stands at the
// rev, the token's membership, the day's counts, the spent hashes.
func glogStateBatch(log map[string]interface{}, at []map[string]interface{}, inSet bool, counts, spent []map[string]interface{}) string {
	logs := []map[string]interface{}{}
	if log != nil {
		logs = append(logs, log)
	}
	tokens := []map[string]interface{}{}
	if inSet {
		tokens = append(tokens, map[string]interface{}{"token_pub": "t"})
	}
	for _, p := range []*[]map[string]interface{}{&at, &counts, &spent} {
		if *p == nil {
			*p = []map[string]interface{}{}
		}
	}
	return BatchOf(logs, at, tokens, counts, spent)
}

func (f glogFx) logRow() map[string]interface{} {
	return GlogLogRowOf(f.logHex(), f.owner, f.admin, f.tailRev, glogHex(f.tailHash), f.setGen)
}

func (f glogFx) tokenBody(e GlogTestEntry, tokens []string, extra map[string]interface{}) string {
	b := map[string]interface{}{"log_id": f.logHex(), "clear": e.Clear, "sealed": e.Sealed, "token_pub": GlogPubHex(f.token),
		"sig_token": GlogSignB64(f.token, e.AppendMsg), "write_tokens": tokens}
	if e.Removal != "" {
		b["removal_sealed"] = e.Removal
	}
	for k, v := range extra {
		b[k] = v
	}
	return glogBody(b)
}

func glogTx(t *testing.T, i int) []TxOp {
	t.Helper()
	if i >= len(Host.TxOps) {
		t.Fatalf("no transaction %d among %d", i, len(Host.TxOps))
	}
	var batch struct {
		Ops []TxOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(Host.TxOps[i]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func glogWrites(t *testing.T) int { return len(WriteTxs(t)) }

func run(t *testing.T, main func(), body string) map[string]interface{} {
	t.Helper()
	out := RunMain(t, main, body)
	var ans map[string]interface{}
	if err := json.Unmarshal([]byte(out), &ans); err != nil {
		t.Fatalf("not an answer: %q", out)
	}
	return ans
}

func code(ans map[string]interface{}) string {
	if e, ok := ans["error"].(map[string]interface{}); ok {
		return e["code"].(string)
	}
	return ""
}

func details(ans map[string]interface{}) map[string]interface{} {
	e, _ := ans["error"].(map[string]interface{})
	d, _ := e["details"].(map[string]interface{})
	return d
}

func result(ans map[string]interface{}) map[string]interface{} {
	r, _ := ans["result"].(map[string]interface{})
	return r
}

func glogMustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func appendMain() { glogRunAppend(GlogFakeCrypto{}) }

func TestGlogAppendMain_landsWholeAndAnswersItsReceipt(t *testing.T) {
	f := newGlogFx()
	e := GlogBuild(f.clear(nil), GlogClass16K, nil, nil, nil)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
	Host.TxResults = []string{TxAuto}
	ans := run(t, appendMain, f.tokenBody(e, []string{"h0"}, nil))
	r := result(ans)
	if r == nil || r["rev"] != float64(5) || r["entry_hash"] != e.EntryHash || r["tokens_spent"] != float64(1) || r["duplicate"] != false {
		t.Fatalf("landed at rev 5: %v", ans)
	}
	if !ed25519.Verify(GlogTestReceiptPub(), GlogReceiptMsg(f.logID, 5, unhex(t, e.EntryHash)), glogMustB64(t, r["receipt"].(string))) {
		t.Fatal("the receipt verifies under the namespace's receipt key")
	}
	ops := CommitWith(t, "SET tail_rev = ?", "INSERT INTO group_log_entries", "INSERT INTO group_log_spent")
	head := ops[0].Args
	// MUTATION: the CAS dropped from the head's guard — two appends at one rev.
	if !strings.Contains(ops[0].SQL, "tail_rev = ? AND tail_hash = ?") || head[12] != float64(4) || head[13] != glogHex(f.tailHash) {
		t.Fatalf("the head moves from (4, tail): %v", head)
	}
	if head[0] != float64(5) || head[1] != e.EntryHash || head[7] != "live" {
		t.Fatalf("to (5, entry): %v", head)
	}
	mark := head[9]
	for _, op := range ops[1:] {
		// MUTATION: a statement after the head unguarded — a lost CAS still
		// writes its entry or spends its tokens.
		if op.Args[len(op.Args)-1] != mark || !strings.Contains(op.SQL, "commit_mark = ?") {
			t.Fatalf("every later statement is guarded by the head's mark: %s %v", op.SQL, op.Args)
		}
	}
	entry := ops[1].Args
	if entry[7] != glogHex(glogH(e.SealedRaw)) || entry[8] != glogHex(glogH(nil)) {
		t.Fatalf("the halves' hashes are kept beside the clear: %v %v", entry[7], entry[8])
	}
	for _, frag := range []string{"group_log_slots", "group_log_tokens (", "DELETE FROM group_log_entries"} {
		if SQLOf(ops, frag) != "" {
			t.Fatalf("a member entry touches %s", frag)
		}
	}
}

func TestGlogAppendMain_aRekeyReplacesTheSetAndMovesTheSlots(t *testing.T) {
	f := newGlogFx()
	next := GlogTestKey(9)
	e := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token, next) }), GlogClass64K, nil, f.admin, nil)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
	Host.TxResults = []string{TxAuto}
	ans := run(t, appendMain, f.tokenBody(e, nil, nil))
	if result(ans)["tokens_spent"] != float64(0) {
		t.Fatalf("an admin-key rekey spends no token: %v", ans)
	}
	ops := CommitWith(t, "DELETE FROM group_log_slots_prev", "INSERT INTO group_log_slots_prev", "DELETE FROM group_log_slots",
		"DELETE FROM group_log_tokens", "INSERT INTO group_log_tokens", "DELETE FROM group_log_boxes", "INSERT INTO group_log_counters")
	if ops[0].Args[2] != float64(3) {
		t.Fatalf("set_gen moves to 3: %v", ops[0].Args)
	}
	tokens := ArgsOf(ops, "INSERT INTO group_log_tokens")
	if !strings.Contains(tokens, GlogPubHex(next)) || !strings.Contains(tokens, GlogPubHex(f.token)) {
		t.Fatalf("the new set, whole: %s", tokens)
	}
	if got := ArgsOf(ops, "DELETE FROM group_log_boxes"); !strings.Contains(got, " 2 ") {
		t.Fatalf("boxes below the previous generation go: %s", got)
	}
	if SQLOf(ops, "INSERT INTO group_log_spent") != "" {
		t.Fatal("no spend for an admin-paid rekey")
	}
	if got := ArgsOf(ops, "INSERT INTO group_log_counters"); !strings.Contains(got, "admin_day") {
		t.Fatalf("the rekey counts against the day's 64: %s", got)
	}
}

func TestGlogAppendMain_leaveDropsItsTokenAndAFinalEntryEndsTheLog(t *testing.T) {
	f := newGlogFx()
	leave := GlogBuild(f.clear(func(c *GlogClear) { c.EndsSelf = true }), GlogClass4K, nil, nil, nil)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
	Host.TxResults = []string{TxAuto}
	run(t, appendMain, f.tokenBody(leave, []string{"h0"}, nil))
	ops := CommitWith(t, "DELETE FROM group_log_tokens WHERE log_id = ? AND token_pub = ?")
	if got := ArgsOf(ops, "token_pub = ? AND"); !strings.Contains(got, GlogPubHex(f.token)) {
		t.Fatalf("ends_self drops the appending token: %s", got)
	}
	adminDel := GlogBuild(f.clear(func(c *GlogClear) { c.Final = "delete" }), GlogClass4K, nil, f.admin, nil)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
	if ans := run(t, appendMain, f.tokenBody(adminDel, []string{"h0"}, nil)); code(ans) != GlogBadOwner {
		t.Fatalf("an admin's delete is refused, only the owner deletes: %v", ans)
	}
	del := GlogBuild(f.clear(func(c *GlogClear) { c.Final = "delete" }), GlogClass4K, nil, nil, f.owner)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
	Host.TxResults = []string{TxAuto}
	if ans := run(t, appendMain, f.tokenBody(del, []string{"h0"}, nil)); result(ans) == nil {
		t.Fatalf("the owner's delete lands: %v", ans)
	}
	// MUTATION: the owner chain swept with the rest, or kept whole — a member behind a transfer
	// cannot verify the new owner's delete, or the sealed halves outlive the log.
	ops = CommitWith(t, "DELETE FROM group_log_entries WHERE log_id = ? AND rev <> ? AND is_owner_change = 0",
		"SET sealed = NULL, removal_sealed = NULL, whole = 0", "DELETE FROM group_log_slots_prev")
	if ops[0].Args[7] != "deleted" || ops[0].Args[8] != float64(glogDay) {
		t.Fatalf("the log is deleted today: %v", ops[0].Args)
	}
	if got := ArgsOf(ops, "is_owner_change = 1 AND"); !strings.Contains(got, f.logHex()) {
		t.Fatalf("the owner chain is stripped to its clears: %s", got)
	}
}

// An entry whose clear changes the owner key is marked as such (migration 0242):
// what an ended log keeps of its past.
func TestGlogAppendMain_anOwnerChangeIsMarked(t *testing.T) {
	f := newGlogFx()
	isOwnerChange := func(e GlogTestEntry) interface{} {
		glogHost()
		Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
		Host.TxResults = []string{TxAuto}
		if ans := run(t, appendMain, f.tokenBody(e, []string{"h0"}, nil)); result(ans) == nil {
			t.Fatalf("the entry lands: %v", ans)
		}
		ops := CommitWith(t, "INSERT INTO group_log_entries")
		for _, op := range ops {
			if strings.Contains(op.SQL, "INSERT INTO group_log_entries") {
				return op.Args[18]
			}
		}
		return nil
	}
	rotate := GlogBuild(f.clear(func(c *GlogClear) {
		c.Owner = &GlogClearOwner{OwnerGen: 1, OwnerPubNext: GlogPubOf(GlogTestKey(0x5e)), OwnerKemNext: GlogTestKem(5)}
	}), GlogClass4K, nil, nil, f.owner)
	// MUTATION: is_owner_change bound to 0 — a rotation is swept at the final.
	if got := isOwnerChange(rotate); got != float64(1) {
		t.Fatalf("an owner rotation is an owner change: %v", got)
	}
	if got := isOwnerChange(GlogBuild(f.clear(nil), GlogClass4K, nil, nil, nil)); got != float64(0) {
		t.Fatalf("a plain entry is not: %v", got)
	}
}

func TestGlogAppendMain_aLostCommitIsJudgedAgain(t *testing.T) {
	f := newGlogFx()
	e := GlogBuild(f.clear(nil), GlogClass4K, nil, nil, nil)
	moved := f.logRow()
	moved["tail_rev"], moved["tail_hash"] = 5, e.EntryHash
	glogHost()
	Host.BatchResults = []string{
		glogStateBatch(f.logRow(), nil, true, nil, nil),
		glogStateBatch(moved, []map[string]interface{}{{"rev": 5, "entry_hash": e.EntryHash, "receipt": "r5"}},
			true, nil, []map[string]interface{}{{"token_hash": "h0"}}),
	}
	Host.TxResults = []string{TxAutoLost}
	ans := run(t, appendMain, f.tokenBody(e, []string{"h0"}, nil))
	if result(ans)["duplicate"] != true || result(ans)["receipt"] != "r5" || glogWrites(t) != 1 {
		t.Fatalf("a twin that landed is answered its receipt: %v", ans)
	}
	glogHost()
	Host.BatchResults = []string{
		glogStateBatch(f.logRow(), nil, true, nil, nil),
		glogStateBatch(moved, []map[string]interface{}{{"rev": 5, "entry_hash": "x", "receipt": "r"}}, true, nil, nil),
	}
	Host.TxResults = []string{TxAutoLost, TxAuto}
	ans = run(t, appendMain, f.tokenBody(e, []string{"h0"}, nil))
	if code(ans) != GlogStale || details(ans)["tail_rev"] != float64(5) {
		t.Fatalf("a lost CAS: %v", ans)
	}
	charge := glogTx(t, len(Host.TxOps)-1)
	if len(charge) != 1 || !strings.Contains(charge[0].SQL, "VALUES (?, ?)") || charge[0].Args[0] != "h0" {
		t.Fatalf("one token spent: %v", charge)
	}
}

func TestGlogAppendMain_freeRefusalsReadAndSpendNothing(t *testing.T) {
	f := newGlogFx()
	e := GlogBuild(f.clear(nil), GlogClass4K, nil, nil, nil)
	rekey := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass64K, nil, nil, nil)
	big := GlogBuild(f.clear(nil), GlogClass512K, nil, nil, nil)
	notCanonical := strings.Replace(f.tokenBody(e, []string{"h0"}, nil), e.Clear, glogB64Enc(append(append([]byte{}, e.ClearRaw...), 0)), 1)
	cases := []struct {
		name, body, code, reason string
		setup                    func()
		main                     func()
	}{
		{"no receipt key", f.tokenBody(e, []string{"h0"}, nil), "NAMESPACE_MISCONFIGURED", ReasonGlogReceiptMissing,
			func() { delete(Host.Secrets, GlogReceiptKeySecret) }, nil},
		{"no VOPRF seed", f.tokenBody(e, []string{"h0"}, nil), "NAMESPACE_MISCONFIGURED", ReasonGlogSeedMissing,
			func() { delete(Host.Secrets, GlogOprfSeedSecret) }, nil},
		{"tokens of another day", f.tokenBody(e, []string{"h0"}, nil), GlogKeyDay, "", nil,
			func() { glogRunAppend(GlogFakeCrypto{Refusal: GlogKeyDay, Current: glogDay}) }},
		{"tokens that are not genuine", f.tokenBody(e, []string{"h0"}, nil), GlogBudget, "", nil,
			func() { glogRunAppend(GlogFakeCrypto{Refusal: GlogBudget}) }},
		{"a set without the admin key", f.tokenBody(rekey, GlogTestTokens("h", 4), nil), GlogBadAdmin, "", nil, nil},
		{"a member entry of 512 KiB", f.tokenBody(big, GlogTestTokens("h", 32), nil), GlogTooLarge, "", nil, nil},
		{"a clear with a byte after its frames", notCanonical, GlogMalformed, "clear_wire", nil, nil},
		{"another log's id", f.tokenBody(e, []string{"h0"}, map[string]interface{}{"log_id": glogHex(GlogTestLogID(8))}), GlogMalformed, "header", nil, nil},
		{"tokens off the class", f.tokenBody(e, []string{"h0", "h1"}, nil), "VALIDATION_FAILED", glogReasonWriteTokens, nil, nil},
		{"two credentials", f.tokenBody(e, []string{"h0"}, map[string]interface{}{"owner_call": map[string]interface{}{"minute": 1, "counter": 1, "sig": "x"}}),
			"VALIDATION_FAILED", glogReasonCredential, nil, nil},
		{"genesis through append", f.tokenBody(GlogBuild(glogGenesis(f), GlogClass16K, nil, f.admin, f.owner), []string{"h0"}, nil), GlogMalformed, "rev", nil, nil},
	}
	for _, c := range cases {
		glogHost()
		if c.setup != nil {
			c.setup()
		}
		main := c.main
		if main == nil {
			main = appendMain
		}
		ans := run(t, main, c.body)
		if code(ans) != c.code || (c.reason != "" && details(ans)["reason"] != c.reason) {
			t.Errorf("%s: %v", c.name, ans)
		}
		if len(Host.TxOps) != 0 {
			t.Errorf("%s: read or wrote %d", c.name, len(Host.TxOps))
		}
	}
	glogHost()
	ans := run(t, func() { glogRunAppend(GlogFakeCrypto{Refusal: GlogKeyDay, Current: glogDay}) }, f.tokenBody(e, []string{"h0"}, nil))
	if details(ans)["current"] != float64(glogDay) {
		t.Fatalf("GLOG_KEY_DAY carries current: %v", ans)
	}
}

func (f glogFx) ownerBody(e GlogTestEntry, minute, counter int64, signer ed25519.PrivateKey) string {
	return glogBody(map[string]interface{}{"log_id": f.logHex(), "clear": e.Clear, "sealed": e.Sealed,
		"owner_call": map[string]interface{}{"minute": minute, "counter": counter,
			"sig": GlogSignB64(signer, GlogOwnerCallMsg(GlogFnAppend, f.logID, glogH(e.AppendMsg), minute, counter))}})
}

func glogOwnerRows(replayed bool, perMin, perDay int64) string {
	replay := []map[string]interface{}{}
	if replayed {
		replay = append(replay, map[string]interface{}{"taken": 1})
	}
	return BatchOf(replay, []map[string]interface{}{{"kind": "owner_min", "n": perMin}, {"kind": "owner_day", "n": perDay}})
}

func TestGlogAppendMain_theOwnerKeyWritesWithoutAToken(t *testing.T) {
	f := newGlogFx()
	minute := glogClock / 60000
	e := GlogBuild(f.clear(func(c *GlogClear) {
		c.Set = f.set(3, f.token)
		c.Admin = &GlogClearAdmin{AdminGen: 1, AdminPubNext: GlogPubOf(GlogTestKey(8))}
		c.Root = &GlogClearRoot{RootSeq: 1, PrevRootHash: GlogZero, AdminsCommit: GlogZero}
		c.Restate = true
	}), GlogClass64K, nil, nil, f.owner)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, false, nil, nil), glogOwnerRows(false, 0, 0)}
	Host.TxResults = []string{TxAuto, TxAuto}
	ans := run(t, appendMain, f.ownerBody(e, minute, 7, f.owner))
	if result(ans) == nil || result(ans)["tokens_spent"] != float64(0) {
		t.Fatalf("a forced admin key and restate by the owner: %v", ans)
	}
	sig := ed25519.Sign(f.owner, GlogOwnerCallMsg(GlogFnAppend, f.logID, glogH(e.AppendMsg), minute, 7))
	take := glogTx(t, 2) // [0] and [1] are the read batches
	if !strings.Contains(take[0].SQL, "INSERT INTO group_log_replay") || take[0].Args[0] != glogSigHash(sig) {
		t.Fatalf("the owner call is taken by its signature's hash: %v", take[0])
	}
	commit := CommitWith(t, "SET tail_rev = ?")
	// MUTATION: the token check on for an owner append — an owner locked out
	// of the set cannot repair.
	if commit[0].Args[14] != float64(0) {
		t.Fatalf("no token is asked of the owner: %v", commit[0].Args)
	}
	if got := ArgsOf(commit, "INSERT INTO group_log_counters"); !strings.Contains(got, "root_day") {
		t.Fatalf("the root entry is counted: %s", got)
	}
	for name, c := range map[string]struct {
		setup func()
		body  string
		code  string
		calls int
	}{
		"a minute two off": {nil, f.ownerBody(e, minute-2, 7, f.owner), GlogClock, 0},
		"another key's call": {func() { Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, false, nil, nil)} },
			f.ownerBody(e, minute, 7, f.admin), GlogBadOwner, 1},
		"the same call again": {func() {
			Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, false, nil, nil), glogOwnerRows(true, 0, 0)}
		}, f.ownerBody(e, minute, 7, f.owner), GlogReplay, 2},
		"the minute's 60 taken": {func() {
			Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, false, nil, nil), glogOwnerRows(false, 60, 60)}
		}, f.ownerBody(e, minute, 7, f.owner), GlogBudget, 2},
		"an owner append whose clear the owner key did not sign": {nil,
			f.ownerBody(GlogBuild(f.clear(func(c *GlogClear) { c.Keys = true }), GlogClass4K, nil, nil, nil), minute, 7, f.owner), GlogBadOwner, 0},
	} {
		glogHost()
		if c.setup != nil {
			c.setup()
		}
		ans := run(t, appendMain, c.body)
		if code(ans) != c.code || len(Host.TxOps) != c.calls {
			t.Errorf("%s: %v after %d host calls", name, ans, len(Host.TxOps))
		}
	}
	glogHost()
	if ans := run(t, appendMain, f.ownerBody(e, minute+2, 7, f.owner)); details(ans)["server_minute"] != float64(minute) {
		t.Fatalf("GLOG_CLOCK carries server_minute: %v", ans)
	}
}

func TestGlogCreateMain(t *testing.T) {
	f := newGlogFx()
	g := GlogBuild(glogGenesis(f), GlogClass16K, nil, f.admin, f.owner)
	body := glogBody(map[string]interface{}{"log_id": f.logHex(), "clear": g.Clear, "sealed": g.Sealed,
		"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, g.AppendMsg), "write_tokens": []string{"h0"}})
	glogHost()
	Host.BatchResults = []string{glogStateBatch(nil, nil, false, nil, nil)}
	Host.TxResults = []string{TxAuto}
	ans := run(t, func() { glogRunCreate(GlogFakeCrypto{}) }, body)
	if result(ans)["rev"] != float64(0) || result(ans)["entry_hash"] != g.EntryHash {
		t.Fatalf("a new log: %v", ans)
	}
	ops := CommitWith(t, "INSERT INTO group_logs", "INSERT INTO group_log_entries", "INSERT INTO group_log_tokens", "INSERT INTO group_log_spent")
	if ops[0].Args[3] != GlogPubHex(f.owner) || ops[0].Args[4] != GlogPubHex(f.admin) {
		t.Fatalf("the log records the genesis keys: %v", ops[0].Args)
	}
	if !strings.Contains(ArgsOf(ops, "INSERT INTO group_log_tokens"), GlogPubHex(f.token)) {
		t.Fatal("the first set")
	}
	row := f.logRow()
	row["genesis_hash"] = g.EntryHash
	glogHost()
	Host.BatchResults = []string{glogStateBatch(row, []map[string]interface{}{{"rev": 0, "entry_hash": g.EntryHash, "receipt": "r0"}},
		false, nil, []map[string]interface{}{{"token_hash": "h0"}})}
	ans = run(t, func() { glogRunCreate(GlogFakeCrypto{}) }, body)
	if result(ans)["duplicate"] != true || result(ans)["receipt"] != "r0" || glogWrites(t) != 0 {
		t.Fatalf("an idempotent create: %v", ans)
	}
}

// --- reads ---------------------------------------------------------------------------

func TestGlogReadMain(t *testing.T) {
	f := newGlogFx()
	entry := map[string]interface{}{"rev": 5, "prev_hash": glogHex(f.tailHash), "entry_hash": "e5", "clear": "Yw==", "sealed": "cw==",
		"removal_sealed": nil, "sealed_hash": "sh", "removal_hash": "rh", "token_pub": "t", "sig_token": "s", "receipt": "r5",
		"at_day": glogDay, "whole": 1, "has_removal": 0}
	genesis := map[string]interface{}{"rev": 0, "prev_hash": glogHex(GlogZero), "entry_hash": "e0", "clear": "Zw==",
		"sealed_hash": "s0", "removal_hash": "r0", "receipt": "g0", "at_day": glogDay}
	body := glogBody(map[string]interface{}{"log_id": f.logHex(), "since_rev": 5, "read_token": "h0"})
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}),
		BatchOf(glogMarkRows("m1"), []map[string]interface{}{genesis}, []map[string]interface{}{entry})}
	ans := run(t, func() { glogRunRead(GlogFakeCrypto{}) }, body)
	r := result(ans)
	entries, _ := r["entries"].([]interface{})
	g, _ := r["genesis"].(map[string]interface{})
	if len(entries) != 1 || r["more"] != false || g["receipt"] != "g0" || g["sealed_hash"] != "s0" {
		t.Fatalf("a page with genesis as a kept clear: %v", ans)
	}
	if _, has := entries[0].(map[string]interface{})["removal_sealed"]; has {
		t.Fatal("an absent removal copy is omitted")
	}
	spend := glogTx(t, 0)
	if !strings.Contains(spend[0].SQL, "INSERT INTO group_log_spent") || spend[0].Args[0] != "h0" {
		t.Fatalf("the read token is spent before the read: %v", spend)
	}
	page := glogTx(t, 2)
	if page[2].Args[1] != float64(5) || page[2].Args[3] != float64(GlogPageBytes) {
		t.Fatalf("the page from rev 5, bounded: %v", page[1].Args)
	}
	// The kept clears, on request: a page and whether more follow.
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}),
		BatchOf(glogMarkRows("m1"), []map[string]interface{}{genesis}, []map[string]interface{}{entry}, []map[string]interface{}{genesis}),
		BatchOf([]map[string]interface{}{{"more": 1}})}
	ans = run(t, func() { glogRunRead(GlogFakeCrypto{}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "since_rev": 5, "want_kept": true, "read_token": "h0"}))
	if kept, _ := result(ans)["kept"].([]interface{}); len(kept) != 1 || result(ans)["kept_more"] != true || result(ans)["kept_next"] != float64(1) {
		t.Fatalf("the kept page: %v", ans)
	}
	glogHost()
	Host.TxResults = []string{TxAutoLost}
	if ans := run(t, func() { glogRunRead(GlogFakeCrypto{}) }, body); code(ans) != GlogBudget || len(Host.TxOps) != 1 {
		t.Fatalf("a spent read token: %v", ans)
	}
	gone := f.logRow()
	gone["state"] = "deleted"
	glogHost()
	Host.TxResults = []string{TxAuto}
	transfer := map[string]interface{}{"rev": 3, "prev_hash": "p", "entry_hash": "e3", "clear": "Yw==", "sealed": nil,
		"sealed_hash": "sh", "removal_hash": "rh", "receipt": "r3", "at_day": glogDay, "whole": 0, "has_removal": 0}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{gone}),
		BatchOf([]map[string]interface{}{entry}, []map[string]interface{}{transfer})}
	ans = run(t, func() { glogRunRead(GlogFakeCrypto{}) }, body)
	chain, _ := details(ans)["owner_chain"].([]interface{})
	// MUTATION: the gone answer without the owner chain — a member behind a transfer never
	// verifies the new owner's delete.
	if code(ans) != GlogGone || details(ans)["state"] != "deleted" || details(ans)["final"] == nil ||
		len(chain) != 1 || chain[0].(map[string]interface{})["receipt"] != "r3" {
		t.Fatalf("a deleted log: %v", ans)
	}
	if _, whole := chain[0].(map[string]interface{})["whole"]; whole {
		t.Fatalf("the chain is kept clears: %v", chain[0])
	}
	chainRead := glogTx(t, 2)
	if !strings.Contains(chainRead[1].SQL, "is_owner_change = 1") || chainRead[1].Args[2] != float64(GlogOwnerChainMax+1) {
		t.Fatalf("the chain is read in the final's batch, one past its cap: %v", chainRead)
	}
	// A chain past the cap is said by name, never cut short.
	long := make([]map[string]interface{}, GlogOwnerChainMax+1)
	for i := range long {
		long[i] = transfer
	}
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{gone}), BatchOf([]map[string]interface{}{entry}, long)}
	ans = run(t, func() { glogRunRead(GlogFakeCrypto{}) }, body)
	// MUTATION: the cap dropped, or the chain truncated to it.
	if code(ans) != GlogInternal || details(ans)["reason"] != GlogInternalOwnerChain {
		t.Fatalf("a chain past the cap: %v", ans)
	}
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{})}
	if ans := run(t, func() { glogRunRead(GlogFakeCrypto{}) }, body); code(ans) != GlogUnknown {
		t.Fatalf("no such log: %v", ans)
	}
	minute := glogClock / 60000
	oc := map[string]interface{}{"minute": minute, "counter": 1,
		"sig": GlogSignB64(f.owner, GlogOwnerCallMsg(GlogFnRead, f.logID, glogH(GlogReadReq(f.logID, 5, false, 0)), minute, 1))}
	glogHost()
	asked := []string{}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}), glogOwnerRows(false, 0, 0),
		BatchOf(glogMarkRows("m1"), []map[string]interface{}{genesis}, []map[string]interface{}{entry})}
	Host.TxResults = []string{TxAuto}
	ans = run(t, func() { glogRunRead(GlogFakeCrypto{Asked: &asked}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "since_rev": 5, "owner_call": oc}))
	if result(ans) == nil || len(asked) != 0 {
		t.Fatalf("an owner read, no token judged: %v %v", ans, asked)
	}
}

func TestGlogSlotAndBoxReads(t *testing.T) {
	f := newGlogFx()
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}),
		BatchOf(glogMarkRows("m1"), []map[string]interface{}{{"token_pub": "a", "set_gen": 2, "put_count": 1, "blob_hash": "b", "receipt": "r"}},
			[]map[string]interface{}{{"token_pub": "c", "set_gen": 1, "put_count": 4, "blob_hash": "d", "receipt": "q"}})}
	ans := run(t, func() { glogRunSlotIndex(GlogFakeCrypto{}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "read_token": "h0"}))
	if slots, _ := result(ans)["slots"].([]interface{}); len(slots) != 2 || result(ans)["set_gen"] != float64(2) {
		t.Fatalf("both generations in one list: %v", ans)
	}
	many := make([]string, GlogSlotGetMax+1)
	for i := range many {
		many[i] = glogHex(GlogTestLogID(byte(i + 1)))
	}
	glogHost()
	if ans := run(t, func() { glogRunSlotGet(GlogFakeCrypto{}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "blob_hashes": many, "read_token": "h0"})); details(ans)["reason"] != "blob_hashes" || len(Host.TxOps) != 0 {
		t.Fatalf("17 blobs: %v", ans)
	}
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}), BatchOf(glogMarkRows("m1"), []map[string]interface{}{{"box_id": "x", "set_gen": 2, "bytes": 561}})}
	ans = run(t, func() { glogRunBoxIndex(GlogFakeCrypto{}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "read_token": "h0"}))
	boxes, _ := result(ans)["boxes"].([]interface{})
	if len(boxes) != 1 || boxes[0].(map[string]interface{})["bytes"] != float64(561) || result(ans)["more"] != false {
		t.Fatalf("the box index: %v", ans)
	}
	glogHost()
	if ans := run(t, func() { glogRunBoxGet(GlogFakeCrypto{}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "box_ids": []string{f.logHex()}})); details(ans)["reason"] != glogReasonCredential {
		t.Fatalf("a box read with no token: %v", ans)
	}
}

func TestGlogSlotPutMain(t *testing.T) {
	f := newGlogFx()
	blob := make([]byte, GlogSlotBytes)
	body := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 2, "expected_put_count": 0, "blob": glogB64Enc(blob),
		"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogSlotMsg(f.logID, 2, 0, blob)), "write_tokens": []string{"h0"}})
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{},
		[]map[string]interface{}{{"token_pub": "t"}}, []map[string]interface{}{})}
	Host.TxResults = []string{TxAuto}
	ans := run(t, func() { glogRunSlotPut(GlogFakeCrypto{}) }, body)
	r := result(ans)
	if r["put_count"] != float64(1) {
		t.Fatalf("the first put: %v", ans)
	}
	if !ed25519.Verify(GlogTestReceiptPub(), GlogSlotReceiptMsg(f.logID, GlogPubOf(f.token), 2, 1, glogH(blob)), glogMustB64(t, r["receipt"].(string))) {
		t.Fatal("the slot receipt verifies")
	}
	ops := CommitWith(t, "UPDATE group_logs SET commit_mark", "INSERT INTO group_log_slots", "INSERT INTO group_log_spent")
	if !strings.Contains(ops[0].SQL, "put_count FROM group_log_slots") || ops[0].Args[8] != float64(0) {
		t.Fatalf("CAS on the put count: %v", ops[0].Args)
	}
	glogHost()
	small := strings.Replace(body, glogB64Enc(blob), glogB64Enc(make([]byte, 4096)), 1)
	if ans := run(t, func() { glogRunSlotPut(GlogFakeCrypto{}) }, small); code(ans) != GlogTooLarge {
		t.Fatalf("a 4 KiB slot: %v", ans)
	}
}

func TestGlogBoxPutMain(t *testing.T) {
	f := newGlogFx()
	blob := make([]byte, 1700)
	blob[0] = 1
	body := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 2, "blob": glogB64Enc(blob),
		"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogBoxPutMsg(f.logID, 2, blob)), "write_tokens": []string{"h0"}})
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{{"token_pub": "t"}},
		[]map[string]interface{}{}, []map[string]interface{}{{"n": 0}}, []map[string]interface{}{})}
	Host.TxResults = []string{TxAuto}
	ans := run(t, func() { glogRunBoxPut(GlogFakeCrypto{}) }, body)
	if result(ans)["box_id"] != glogHex(GlogBoxID(blob)) {
		t.Fatalf("a box by the hash of its bytes: %v", ans)
	}
	ops := CommitWith(t, "INSERT INTO group_log_boxes")
	if got := ArgsOf(ops, "INSERT INTO group_log_boxes"); strings.Contains(got, GlogPubHex(f.token)) {
		t.Fatalf("a box row names no token: %s", got)
	}
	glogHost()
	big := strings.Replace(body, glogB64Enc(blob), glogB64Enc(make([]byte, 5000)), 1)
	if ans := run(t, func() { glogRunBoxPut(GlogFakeCrypto{}) }, big); code(ans) != GlogTooLarge || len(Host.TxOps) != 0 {
		t.Fatalf("a box over 4 KiB: %v", ans)
	}
}

// --- the index -------------------------------------------------------------------------

func TestGlogIndexPut(t *testing.T) {
	sign := GlogTestKey(6)
	pub := GlogPubOf(sign)
	indexID := glogHex(glogH(pub))
	entry := glogB64Enc([]byte("sealed entry"))
	facts := func(entries, present, puts int) []map[string]interface{} {
		return []map[string]interface{}{{"entries": entries, "present": present, "puts": puts}}
	}
	first := GlogIndexPutRequest{IndexID: indexID, Entry: entry, IndexSignPub: glogHex(pub),
		ClaimSig: GlogSignB64(sign, GlogIndexClaimMsg("user-1"))}
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, facts(0, 0, 0))}
	Host.TxResults = []string{TxAuto}
	if ans := run(t, func() { GlogIndexPut("user-1", first) }, ""); result(ans)["entry_id"] == nil {
		t.Fatalf("the first put: %v", ans)
	}
	ops := CommitWith(t, "INSERT INTO group_index_pins", "INSERT INTO group_index (", "INSERT INTO group_index_puts")
	if !strings.Contains(ArgsOf(ops, "INSERT INTO group_index_pins"), "user-1") {
		t.Fatal("the index is pinned to the account")
	}
	pinned := []map[string]interface{}{{"user_id": "user-1", "index_sign_pub": glogHex(pub)}}
	for name, c := range map[string]struct {
		caller string
		req    GlogIndexPutRequest
		batch  string
		code   string
	}{
		// MUTATION: the claim unchecked — any session claims another's index.
		"a claim signed for another account": {"user-2", first, BatchOf([]map[string]interface{}{}, facts(0, 0, 0)), "AUTH_FORBIDDEN"},
		"another account's index":            {"user-2", GlogIndexPutRequest{IndexID: indexID, Entry: entry}, BatchOf(pinned, facts(1, 0, 0)), "AUTH_FORBIDDEN"},
		"a full index":                       {"user-1", GlogIndexPutRequest{IndexID: indexID, Entry: entry}, BatchOf(pinned, facts(256, 0, 0)), GroupIndexFull},
		"the day's 16 puts":                  {"user-1", GlogIndexPutRequest{IndexID: indexID, Entry: entry}, BatchOf(pinned, facts(3, 0, 16)), "RATE_LIMITED"},
	} {
		glogHost()
		Host.BatchResults = []string{c.batch}
		if ans := run(t, func() { GlogIndexPut(c.caller, c.req) }, ""); code(ans) != c.code || glogWrites(t) != 0 {
			t.Errorf("%s: %v", name, ans)
		}
	}
	glogHost()
	Host.BatchResults = []string{BatchOf(pinned, facts(3, 1, 0))}
	if ans := run(t, func() { GlogIndexPut("user-1", GlogIndexPutRequest{IndexID: indexID, Entry: entry}) }, ""); result(ans)["duplicate"] != true {
		t.Fatalf("an entry put twice: %v", ans)
	}
}

// The claim alone pins the index (no entry, no put counted), so a read's
// GROUP_INDEX_UNKNOWN means the account never had an index.
func TestGlogIndexPut_theClaimAlonePinsTheIndex(t *testing.T) {
	sign := GlogTestKey(6)
	pub := GlogPubOf(sign)
	indexID := glogHex(glogH(pub))
	facts := []map[string]interface{}{{"entries": 0, "present": 0, "puts": 16}}
	fresh := []map[string]interface{}{{"entries": 0, "present": 0, "puts": 3}}
	claim := GlogIndexPutRequest{IndexID: indexID, IndexSignPub: glogHex(pub),
		ClaimSig: GlogSignB64(sign, GlogIndexClaimMsg("user-1"))}
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, fresh)}
	Host.TxResults = []string{TxAuto}
	// MUTATION: an empty entry refused as malformed — the pin waits for the first group.
	if ans := run(t, func() { GlogIndexPut("user-1", claim) }, ""); result(ans)["pinned"] != true {
		t.Fatalf("the claim alone: %v", ans)
	}
	ops := CommitWith(t, "INSERT INTO group_index_pins", "INSERT INTO group_index_puts")
	// The budget is judged in the commit: the pin is written only below the day's bound.
	if !strings.Contains(ops[0].SQL, "< ?") {
		t.Fatalf("the pin is conditional on the day's puts: %s", ops[0].SQL)
	}
	if strings.Contains(ArgsOf(ops, "INSERT INTO group_index ("), indexID) {
		t.Fatal("the claim alone writes no entry")
	}
	// Raced: the commit's pin found the day's puts spent (another pin landed between the read and
	// the commit): refused, never written past the bound.
	// MUTATION: checked then written — two concurrent pins overshoot the day's bound.
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, fresh)}
	Host.TxResults = []string{TxAutoLost}
	if ans := run(t, func() { GlogIndexPut("user-1", claim) }, ""); code(ans) != "RATE_LIMITED" {
		t.Fatalf("a pin that lost the race for the last put: %v", ans)
	}
	// A NEW pin is a put of the day's budget: spent, it is refused, nothing written.
	// MUTATION: unmetered — a session pins fresh index ids without bound.
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, facts)}
	if ans := run(t, func() { GlogIndexPut("user-1", claim) }, ""); code(ans) != "RATE_LIMITED" || glogWrites(t) != 0 {
		t.Fatalf("a new pin past the day's puts: %v", ans)
	}
	pinned := []map[string]interface{}{{"user_id": "user-1", "index_sign_pub": glogHex(pub)}}
	glogHost()
	Host.BatchResults = []string{BatchOf(pinned, facts)}
	if ans := run(t, func() { GlogIndexPut("user-1", GlogIndexPutRequest{IndexID: indexID}) }, ""); result(ans)["pinned"] != true || glogWrites(t) != 0 {
		t.Fatalf("the claim again, the index the caller's: %v", ans)
	}
	for name, c := range map[string]struct {
		caller string
		req    GlogIndexPutRequest
		batch  string
		code   string
	}{
		// MUTATION: the claim unchecked on the claim-only path — any session pins another's index.
		"a claim signed for another account": {"user-2", claim, BatchOf([]map[string]interface{}{}, facts), "AUTH_FORBIDDEN"},
		"no claim on an index never pinned":  {"user-1", GlogIndexPutRequest{IndexID: indexID}, BatchOf([]map[string]interface{}{}, facts), "VALIDATION_FAILED"},
		"another account's index":            {"user-2", GlogIndexPutRequest{IndexID: indexID}, BatchOf(pinned, facts), "AUTH_FORBIDDEN"},
	} {
		glogHost()
		Host.BatchResults = []string{c.batch}
		if ans := run(t, func() { GlogIndexPut(c.caller, c.req) }, ""); code(ans) != c.code || glogWrites(t) != 0 {
			t.Errorf("%s: %v", name, ans)
		}
	}
}

func TestGlogIndexGet(t *testing.T) {
	sign := GlogTestKey(6)
	pub := GlogPubOf(sign)
	indexID := glogH(pub)
	minute := glogClock / 60000
	body := func(k ed25519.PrivateKey, m int64) string {
		return glogBody(map[string]interface{}{"index_id": glogHex(indexID), "page": 0, "minute": m, "counter": 2,
			"sig": GlogSignB64(k, GlogIndexReadMsg(indexID, 0, m, 2))})
	}
	pinned := BatchOf([]map[string]interface{}{{"user_id": "user-1", "index_sign_pub": glogHex(pub)}})
	glogHost()
	Host.BatchResults = []string{pinned, BatchOf([]map[string]interface{}{{"entry_id": "e", "blob": "b", "at_day": 1}}, []map[string]interface{}{{"n": 1}})}
	Host.TxResults = []string{TxAuto}
	if ans := run(t, glogRunIndexGet, body(sign, minute)); result(ans)["count"] != float64(1) || result(ans)["more"] != false {
		t.Fatalf("a page: %v", ans)
	}
	for name, c := range map[string]struct {
		setup func()
		body  string
		code  string
	}{
		"never put to":        {func() { Host.BatchResults = []string{BatchOf([]map[string]interface{}{})} }, body(sign, minute), GroupIndexUnknown},
		"another key":         {func() { Host.BatchResults = []string{pinned} }, body(GlogTestKey(7), minute), GlogBadSignature},
		"a stale minute":      {nil, body(sign, minute-5), GlogClock},
		"the same read again": {func() { Host.BatchResults = []string{pinned}; Host.TxResults = []string{TxAutoLost} }, body(sign, minute), GlogReplay},
	} {
		glogHost()
		if c.setup != nil {
			c.setup()
		}
		if ans := run(t, glogRunIndexGet, c.body); code(ans) != c.code {
			t.Errorf("%s: %v", name, ans)
		}
	}
}

// --- prune -------------------------------------------------------------------------------

func TestGlogPrune_everyPassRunsWithItsBounds(t *testing.T) {
	glogHost()
	passes := GlogPrunePasses(glogClock)
	for range passes {
		Host.TxResults = append(Host.TxResults, TxAuto)
	}
	ans := run(t, GlogPrune, "")
	if got, _ := result(ans)["passes"].(map[string]interface{}); len(got) != len(passes) {
		t.Fatalf("every pass answers: %v", ans)
	}
	byName, order := map[string]PrunePass{}, map[string]int{}
	for i, p := range passes {
		byName[p.Name], order[p.Name] = p, i
	}
	// MUTATION: the windows off — entries kept for ever, spent tokens pruned at once.
	if a := byName["oldest_rev"].Args; a[0] != glogDay-30 || a[1] != glogDay-30 {
		t.Fatalf("a rekey older than 30 days: %v", a)
	}
	if a := byName["spent"].Args; a[0] != glogDay-1 {
		t.Fatalf("spent tokens kept through day + 1: %v", a)
	}
	if a := byName["issued"].Args; a[0] != glogDay {
		t.Fatalf("issued counts kept through their day: %v", a)
	}
	if a := byName["replay"].Args; a[0] != glogClock/60000-4 {
		t.Fatalf("taken signatures kept 4 minutes: %v", a)
	}
	if order["oldest_rev"] > order["entries_pruned"] || order["entries_pruned"] > order["entries_stripped"] {
		t.Fatal("oldest_rev moves before the pruning below it, the unkept go before the kept are stripped")
	}
}

// No pass deletes a log, and every pass that touches entries is bound to a
// LIVE log: an idle live log of any age is never deleted, and an ended log's
// final entry is never dropped. The statements' effect on a real
// SQLite is glog-sql.test.ts's.
func TestGlogPrune_deletesNoLogAndKeepsAnEndedLogsFinalEntry(t *testing.T) {
	for _, p := range GlogPrunePasses(glogClock) {
		for _, sql := range p.Batch {
			// MUTATION: the idle drop back (`DELETE FROM group_logs … last_seen_day`).
			if strings.Contains(sql, "DELETE FROM group_logs") || strings.Contains(sql, "last_seen_day") || strings.Contains(sql, "final_day") {
				t.Fatalf("%s judges or deletes a log: %s", p.Name, sql)
			}
			// MUTATION: `g.state = 'live'` dropped — an ended log's final entry (below its
			// oldest_rev) is pruned or stripped.
			if strings.Contains(sql, "group_log_entries") && !strings.Contains(sql, "g.state = 'live'") {
				t.Fatalf("%s touches the entries of a log that is not live: %s", p.Name, sql)
			}
		}
	}
}

// TestGlog_opsVector writes every statement the log hands the host, by name,
// for tests/specs/glog-sql.test.ts, which runs them on a real SQLite holding the
// server schema (the mock host here cannot judge SQL).
func TestGlog_opsVector(t *testing.T) {
	entries := []OpsVectorEntry{}
	for _, s := range []struct{ name, sql string }{
		{"log", glogLogSQL}, {"entry_at", glogEntryAtSQL}, {"token_in_set", glogTokenInSetSQL}, {"spent_any", glogSpentAnySQL},
		{"day_counts", glogDayCountsSQL}, {"owner_counts", glogOwnerCountsSQL}, {"replay_read", glogReplayReadSQL},
		{"replay_take", glogReplayTakeSQL}, {"replay_take_plain", glogReplayTakePlainSQL}, {"counter_if_mark", glogCounterIfMarkSQL},
		{"replay_prune", glogReplayPruneSQL}, {"last_seen", glogLastSeenSQL},
		{"append_head", glogAppendHeadSQL}, {"entry_insert", glogEntryInsertSQL}, {"spend", glogSpendSQL},
		{"count_landed", glogCountLandedSQL}, {"slots_prev_clear", glogSlotsPrevClearSQL}, {"slots_to_prev", glogSlotsToPrevSQL},
		{"slots_clear", glogSlotsClearSQL}, {"tokens_clear", glogTokensClearSQL}, {"tokens_insert", glogTokensInsertSQL},
		{"boxes_age", glogBoxesAgeSQL}, {"token_drop", glogTokenDropSQL},
		{"final_entries", glogFinalEntriesSQL}, {"final_tokens", glogFinalTokensSQL}, {"final_slots", glogFinalSlotsSQL},
		{"final_slots_prev", glogFinalSlotsPrevSQL}, {"final_boxes", glogFinalBoxesSQL},
		{"create", glogCreateSQL}, {"charge_one", glogChargeOneSQL}, {"count_refused", glogCountRefusedSQL},
		{"slot", glogSlotSQL}, {"slot_head", glogSlotHeadSQL}, {"slot_put", glogSlotPutSQL},
		{"slot_index", glogSlotIndexSQL}, {"slot_prev_index", glogSlotPrevIndexSQL}, {"slot_get", glogSlotGetSQL},
		{"box_held", glogBoxHeldSQL}, {"boxes_count", glogBoxesCountSQL}, {"box_head", glogBoxHeadSQL}, {"box_put", glogBoxPutSQL},
		{"box_index", glogBoxIndexSQL}, {"box_get", glogBoxGetSQL}, {"change_mark", glogChangeMarkSQL},
		{"spend_read", glogSpendReadSQL}, {"genesis_row", glogGenesisRowSQL}, {"page", glogPageSQL}, {"kept_page", glogKeptPageSQL}, {"kept_more", glogKeptMoreSQL},
		{"final_entry", glogFinalEntrySQL}, {"owner_chain", glogOwnerChainSQL}, {"final_strip_chain", glogFinalStripChainSQL},
		{"index_pin", glogIndexPinSQL}, {"index_facts", glogIndexFactsSQL}, {"index_pin_insert", glogIndexPinInsertSQL},
		{"index_put", glogIndexPutSQL}, {"index_count", glogIndexCountSQL}, {"index_page", glogIndexPageSQL}, {"index_count_all", glogIndexCountAll},
		{"index_prune", glogIndexPruneSQL},
		{"advance_oldest", glogAdvanceOldestSQL}, {"prune_entries", glogPruneEntriesSQL},
		{"strip_kept", glogStripKeptSQL}, {"prune_spent", glogPruneSpentSQL}, {"prune_issued", glogPruneIssuedSQL},
		{"prune_replay", glogPruneReplaySQL}, {"prune_counters", glogPruneCountersSQL}, {"prune_index_puts", glogPruneIndexPutsSQL},
	} {
		entries = append(entries, OpsVectorEntry{Name: s.name, Kind: "sql", SQL: s.sql})
	}
	CheckOpsVector(t, "glog-ops.json", entries)
}

func TestGlogAppendMain_aFullCheckpointIsCountedWhereItLands(t *testing.T) {
	f := newGlogFx()
	e := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token); c.Full = true }), GlogClass1M, nil, f.admin, nil)
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, []map[string]interface{}{{"kind": "full_day", "n": 3}}, nil)}
	Host.TxResults = []string{TxAuto}
	if ans := run(t, appendMain, f.tokenBody(e, nil, nil)); result(ans) == nil {
		t.Fatalf("the day's fourth full checkpoint lands: %v", ans)
	}
	ops := CommitWith(t, "SET tail_rev = ?")
	head := ops[0].Args
	// MUTATION: the bound left out of the head's guard — two full checkpoints
	// landing at once both pass a count of 3.
	if !strings.Contains(ops[0].SQL, "kind = 'full_day'") || head[len(head)-4] != float64(1) || head[len(head)-1] != float64(GlogFullCheckpointsPerDay) {
		t.Fatalf("the head holds the day's full checkpoints: %v", head)
	}
	if got := ArgsOf(ops, "INSERT INTO group_log_counters"); !strings.Contains(got, "full_day") {
		t.Fatalf("the landing is counted: %s", got)
	}
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, []map[string]interface{}{{"kind": "full_day", "n": 4}}, nil)}
	Host.TxResults = []string{TxAuto}
	ans := run(t, appendMain, f.tokenBody(e, nil, nil))
	if code(ans) != GlogBudget || details(ans)["reason"] != GlogBudgetFullCheckpoints {
		t.Fatalf("the fifth: %v", ans)
	}
	read := glogTx(t, 0)
	if read[3].Args[3] != float64(glogDay) {
		t.Fatalf("today's full checkpoints are read: %v", read[3].Args)
	}
}

// Every read of a gone log carries its final entry; a gone log without one is
// the server's defect (GLOG_INTERNAL), never a GLOG_GONE that lacks it.
func TestGlogReads_aGoneLogAnswersItsFinalEntry(t *testing.T) {
	f := newGlogFx()
	gone := f.logRow()
	gone["state"] = "moved"
	final := map[string]interface{}{"rev": 9, "prev_hash": "p", "entry_hash": "e9", "clear": "Yw==", "sealed": "cw==",
		"sealed_hash": "sh", "removal_hash": "rh", "receipt": "r9", "at_day": glogDay, "whole": 1, "has_removal": 0}
	for name, main := range map[string]func(){
		"slot index": func() { glogRunSlotIndex(GlogFakeCrypto{}) },
		"box index":  func() { glogRunBoxIndex(GlogFakeCrypto{}) },
	} {
		glogHost()
		Host.TxResults = []string{TxAuto}
		Host.BatchResults = []string{BatchOf([]map[string]interface{}{gone}), BatchOf([]map[string]interface{}{final}, []map[string]interface{}{})}
		ans := run(t, main, glogBody(map[string]interface{}{"log_id": f.logHex(), "read_token": "h0"}))
		fin, _ := details(ans)["final"].(map[string]interface{})
		// MUTATION: GLOG_GONE without the final entry from a read other than
		// group-log-read — the member spent a token and learns nothing of the move.
		if code(ans) != GlogGone || details(ans)["state"] != "moved" || fin["receipt"] != "r9" {
			t.Errorf("%s: %v", name, ans)
		}
	}
	glogHost()
	Host.TxResults = []string{TxAuto}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{gone}), BatchOf([]map[string]interface{}{}, []map[string]interface{}{})}
	ans := run(t, func() { glogRunSlotIndex(GlogFakeCrypto{}) }, glogBody(map[string]interface{}{"log_id": f.logHex(), "read_token": "h0"}))
	if code(ans) != GlogInternal || details(ans)["reason"] != GlogInternalFinalMissing {
		t.Fatalf("a gone log with no final entry: %v", ans)
	}
}

// A write that lost its commit twice is GLOG_INTERNAL {raced}: the server knows
// nothing of it landed, apart from STORAGE_ERROR, which may have.
func TestGlogWrites_aCommitLostTwiceIsInternal(t *testing.T) {
	f := newGlogFx()
	blob := make([]byte, GlogSlotBytes)
	body := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 2, "expected_put_count": 0, "blob": glogB64Enc(blob),
		"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogSlotMsg(f.logID, 2, 0, blob)), "write_tokens": []string{"h0"}})
	state := BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{}, []map[string]interface{}{{"token_pub": "t"}}, []map[string]interface{}{})
	glogHost()
	Host.BatchResults = []string{state, state}
	Host.TxResults = []string{TxAutoLost, TxAutoLost}
	ans := run(t, func() { glogRunSlotPut(GlogFakeCrypto{}) }, body)
	if code(ans) != GlogInternal || details(ans)["reason"] != GlogInternalRaced || ans["error"].(map[string]interface{})["retryable"] != true {
		t.Fatalf("a slot put lost twice: %v", ans)
	}
}

// A slot or box put for a set that moved is GLOG_STALE with the head, whatever
// its token: the device reads the log; GLOG_NOT_IN_SET is kept for a token the
// current generation does not hold.
func TestGlogWrites_anOldGenerationIsStale(t *testing.T) {
	f := newGlogFx()
	blob := make([]byte, GlogSlotBytes)
	slot := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 1, "expected_put_count": 0, "blob": glogB64Enc(blob),
		"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogSlotMsg(f.logID, 1, 0, blob)), "write_tokens": []string{"h0"}})
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{}, []map[string]interface{}{}, []map[string]interface{}{})}
	Host.TxResults = []string{TxAuto}
	// MUTATION: membership judged before the generation — an old-generation
	// put (its token is of the old set) answered GLOG_NOT_IN_SET, and the device
	// resolves a set index instead of reading the log.
	ans := run(t, func() { glogRunSlotPut(GlogFakeCrypto{}) }, slot)
	if code(ans) != GlogStale || details(ans)["tail_rev"] != float64(f.tailRev) {
		t.Fatalf("a slot of the last generation: %v", ans)
	}
	box := make([]byte, 561)
	put := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 1, "blob": glogB64Enc(box),
		"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogBoxPutMsg(f.logID, 1, box)), "write_tokens": []string{"h0"}})
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{}, []map[string]interface{}{},
		[]map[string]interface{}{{"n": 0}}, []map[string]interface{}{})}
	Host.TxResults = []string{TxAuto}
	if ans := run(t, func() { glogRunBoxPut(GlogFakeCrypto{}) }, put); code(ans) != GlogStale {
		t.Fatalf("a box of the last generation: %v", ans)
	}
}

func TestGlogIndexPrune(t *testing.T) {
	sign := GlogTestKey(6)
	pub := GlogPubOf(sign)
	indexID := glogH(pub)
	minute := glogClock / 60000
	e1, e2 := GlogTestLogID(0x31), GlogTestLogID(0x32)
	body := func(k ed25519.PrivateKey, m int64, ids ...[]byte) string {
		hexes := make([]string, len(ids))
		for i, id := range ids {
			hexes[i] = glogHex(id)
		}
		return glogBody(map[string]interface{}{"index_id": glogHex(indexID), "entry_ids": hexes, "minute": m, "counter": 3,
			"sig": GlogSignB64(k, GlogIndexPruneMsg(indexID, ids, m, 3))})
	}
	pinned := BatchOf([]map[string]interface{}{{"user_id": "user-1", "index_sign_pub": glogHex(pub)}})
	glogHost()
	Host.BatchResults = []string{pinned, BatchOf([]map[string]interface{}{{"n": 7}})}
	Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":2},{"rows_affected":0}]}`}
	ans := run(t, glogRunIndexPrune, body(sign, minute, e1, e2))
	if result(ans)["deleted"] != float64(2) || result(ans)["count"] != float64(7) {
		t.Fatalf("two entries pruned: %v", ans)
	}
	ops := CommitWith(t, "INSERT INTO group_log_replay", "DELETE FROM group_index")
	sig := ed25519.Sign(sign, GlogIndexPruneMsg(indexID, [][]byte{e1, e2}, minute, 3))
	del := ops[1].Args
	// MUTATION: the delete not tied to this call's taken signature — a replayed
	// prune that lost the replay row still deletes.
	if !strings.Contains(ops[1].SQL, "group_log_replay WHERE sig_hash = ? AND mark = ?") || del[2] != glogSigHash(sig) || del[3] != ops[0].Args[2] {
		t.Fatalf("the delete runs under the taken signature: %v", del)
	}
	if !strings.Contains(del[1].(string), glogHex(e1)) || !strings.Contains(del[1].(string), glogHex(e2)) {
		t.Fatalf("the named entries: %v", del[1])
	}
	for name, c := range map[string]struct {
		setup func()
		body  string
		code  string
	}{
		"never put to": {func() { Host.BatchResults = []string{BatchOf([]map[string]interface{}{})} }, body(sign, minute, e1), GroupIndexUnknown},
		// MUTATION: another key's prune taken — a session (or anyone with the
		// index id) hides a group from its owner.
		"another key":    {func() { Host.BatchResults = []string{pinned} }, body(GlogTestKey(7), minute, e1), GlogBadSignature},
		"a stale minute": {nil, body(sign, minute-5, e1), GlogClock},
		"no entry":       {nil, body(sign, minute), "VALIDATION_FAILED"},
		"an entry twice": {nil, body(sign, minute, e1, e1), "VALIDATION_FAILED"},
		"the same prune": {func() { Host.BatchResults = []string{pinned}; Host.TxResults = []string{TxAutoLost} }, body(sign, minute, e1), GlogReplay},
	} {
		glogHost()
		if c.setup != nil {
			c.setup()
		}
		if ans := run(t, glogRunIndexPrune, c.body); code(ans) != c.code {
			t.Errorf("%s: %v", name, ans)
		}
	}
	// The ids are signed in order: a prune of [e2, e1] is not [e1, e2]'s.
	glogHost()
	Host.BatchResults = []string{pinned}
	swapped := strings.Replace(body(sign, minute, e1, e2), `"entry_ids":["`+glogHex(e1)+`","`+glogHex(e2)+`"]`,
		`"entry_ids":["`+glogHex(e2)+`","`+glogHex(e1)+`"]`, 1)
	if ans := run(t, glogRunIndexPrune, swapped); code(ans) != GlogBadSignature {
		t.Fatalf("other ids under the signature: %v", ans)
	}
}
