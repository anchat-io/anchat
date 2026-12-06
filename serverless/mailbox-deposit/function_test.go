//go:build !wasip1

// A deposit through a door: one name for every closed door, a
// retry (or another blob under a held id) judged, charged and answered as a
// landing, the
// intro token's five uses and ten minutes, and an answer that never carries
// the mailbox's position.
package main

import (
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	mbox    = strings.Repeat("b", 32)
	door    = strings.Repeat("d", 32)
	capID   = strings.Repeat("c", 32)
	depID   = strings.Repeat("e", 32)
	seedHex = strings.Repeat("5a", 32)
	clock   = time.Date(2026, 11, 8, 12, 0, 0, 0, time.UTC).UnixMilli()
	nowMin  = clock / 60000
)

// The server's evaluation, stood in as the spec pins its interface:
// deterministic in (seed, epoch, input), so a token made with it verifies and
// any other does not.
var evaluations int

func stubEvaluate(seed []byte, epoch uint32, input []byte) ([]byte, error) {
	evaluations++
	var e [4]byte
	binary.BigEndian.PutUint32(e[:], epoch)
	sum := sha512.Sum512(append(append(append([]byte{}, seed...), e[:]...), input...))
	return sum[:], nil
}

func tokenFor(epoch uint32, nonceByte byte) map[string]interface{} {
	nonce := make([]byte, 32)
	for i := range nonce {
		nonce[i] = nonceByte
	}
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 0x5a
	}
	y, _ := stubEvaluate(seed, epoch, tokenInput(epoch, nonce))
	evaluations = 0
	return map[string]interface{}{"e": epoch, "t": base64.StdEncoding.EncodeToString(nonce),
		"y": base64.StdEncoding.EncodeToString(y)}
}

func blob(k int) string {
	b := make([]byte, k*oh.DepositClassBytes)
	b[0], b[1] = oh.DepositWireVersion, 1
	return base64.StdEncoding.EncodeToString(b)
}

// Where the insert's args bind the three rooms (mailboxRoomCond, doorRoomCond,
// sharedRoomCond): after the deposit's columns (8), the door (5), the mailbox
// behind it (2) and the token (6).
const (
	roomAt       = 20
	doorRoomAt   = roomAt + 4
	sharedRoomAt = doorRoomAt + 6
)

// accepted is the one answer of a deposit the mailbox holds, landed or
// retried.
const accepted = `{"ok":true,"result":{"accepted":true}}`

func body(extra map[string]interface{}) string {
	m := map[string]interface{}{"mailbox_id": mbox, "deposit_id": depID, "blob": blob(1), "urgent": true,
		"__cap": map[string]string{"cap_id": capID, "resource": "d1." + door}, "__reply_id": ""}
	for k, v := range extra {
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	b, _ := json.Marshal(m)
	return string(b)
}

type scene struct {
	dupe  string // "" none, else the stored blob
	door  string // the door row JSON, "" none
	owner string
	spend string // the spend row JSON, "" none
	fits  int
	full  int
	// doorFull: the door keeps DoorStoredMax in the mailbox already.
	doorFull int
	// sharedFull: the intro and QR doors keep SharedDoorsStoredMax in the mailbox already.
	sharedFull int
	commit     string
	ring       *[3]int // a ring's start: the door's rings, the mailbox's rings_off, the ring budget's room
	// ringShareFull: the mailbox is past its own bound and the door's share of the reserve is spent.
	ringShareFull int
}

func openContact() scene {
	return scene{
		door:   fmt.Sprintf(`{"user_id":"user-r","kind":"contact","cap_id":"%s","expires_min":%d,"revoked_min":null}`, capID, nowMin+100),
		owner:  "user-r",
		fits:   1,
		commit: `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows_affected":1}]}`,
	}
}

func openIntro() scene {
	s := openContact()
	s.door = strings.Replace(s.door, `"contact"`, `"intro"`, 1)
	return s
}

func rows(js string) string {
	if js == "" {
		return `{"rows":[]}`
	}
	return `{"rows":[` + js + `]}`
}

func (s scene) script() {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.Secrets[oh.IntroSeedSecret] = seedHex
	oh.SetTestMailboxRefundKey()
	evaluateIntro = stubEvaluate
	evaluations = 0
	dupe := ""
	if s.dupe != "" {
		dupe = `{"blob":"` + s.dupe + `"}`
	}
	owner := ""
	if s.owner != "" {
		owner = `{"user_id":"` + s.owner + `"}`
	}
	ring := ""
	if s.ring != nil {
		ring = `,` + rows(fmt.Sprintf(`{"rings":%d,"rings_off":%d}`, s.ring[0], s.ring[1])) + `,` +
			rows(fmt.Sprintf(`{"fits":%d,"share_full":%d}`, s.ring[2], s.ringShareFull))
	}
	oh.Host.BatchResults = []string{`{"results":[` + rows(dupe) + `,` + rows(s.door) + `,` + rows(owner) + `,` +
		rows(s.spend) + `,` + rows(fmt.Sprintf(`{"fits":%d,"full":%d,"door_full":%d,"shared_full":%d}`, s.fits, s.full, s.doorFull, s.sharedFull)) + ring + `]}`}
	if s.commit != "" {
		oh.Host.TxResults = []string{s.commit}
	}
}

func run(t *testing.T, s scene, b string) string {
	t.Helper()
	s.script()
	out := oh.RunMain(t, main, b)
	for _, l := range oh.Host.Logs {
		// MUTATION: an id in a log line — a door beside a mailbox links a pair.
		for _, id := range []string{mbox, door, capID, depID} {
			if strings.Contains(l, id) {
				t.Fatalf("an id in the log: %q", l)
			}
		}
	}
	return out
}

func TestDeposit_throughAContactDoorLandsAndNeverSaysWhere(t *testing.T) {
	out := run(t, openContact(), body(nil))
	// MUTATION: the position in the answer — the sender counts the mailbox.
	if out != accepted {
		t.Fatalf("landed, and nothing more: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits", "UPDATE mailbox_seq", "INSERT INTO user_lookups")
	ins := ops[1]
	// MUTATION: the door's capability or kind left out of the commit's gate.
	// MUTATION: the door's kind not stored with the deposit — the device
	// cannot tell a first contact from a contact's message.
	// MUTATION: no refund stored — the ack cannot bring the door's counter down.
	if ins.Args[0] != mbox || ins.Args[1] != depID || ins.Args[3] != float64(1) || ins.Args[4] != float64(nowMin) ||
		ins.Args[5] != "contact" || ins.Args[8] != door || ins.Args[9] != capID || ins.Args[10] != "contact" ||
		ins.Args[6] != oh.DepositRefund(oh.TestMailboxRefundKey(), mbox, depID, oh.DoorStoredTag(oh.TestMailboxRefundKey(), door)) {
		t.Fatalf("the deposit, held to this door's capability and kind: %v", ins.Args)
	}
	for _, f := range []string{"cap_id = ?", "revoked_min IS NULL", "expires_min > ?", "m.user_id", "uses < ?", "COUNT(*) FROM user_lookups"} {
		if !strings.Contains(ins.SQL, f) {
			t.Fatalf("the insert holds %q in the commit", f)
		}
	}
	if oh.SQLOf(ops, "INSERT INTO intro_spent") != "" {
		t.Fatal("a contact door spends no token")
	}
	if stamp := oh.ArgsOf(ops, "INSERT INTO user_lookups"); !strings.Contains(stamp, "dep:"+door) {
		t.Fatalf("the budget is the door's: %s", stamp)
	}
}

// A mailbox at its bound: refused by name, nothing written —
// a landing and a retry under a held id alike — and the commit holds the
// bound again, so deposits racing the read do not pass it.
func TestDeposit_aFullMailboxIsRefusedByName_andTheCommitHoldsTheBound(t *testing.T) {
	full := openContact()
	full.full = 1
	// MUTATION: the room not judged — a contact piles deposits on an absent device without end.
	if out := run(t, full, body(nil)); !strings.Contains(out, `"code":"MAILBOX_FULL"`) || !oh.WroteNothing() {
		t.Fatalf("a full mailbox: %s", out)
	}
	retry := openContact()
	retry.full = 1
	retry.dupe = blob(1)
	if out := run(t, retry, body(nil)); !strings.Contains(out, `"code":"MAILBOX_FULL"`) || !oh.WroteNothing() {
		t.Fatalf("a retry into a full mailbox is answered as a landing is: %s", out)
	}
	run(t, openContact(), body(nil))
	ops := oh.CommitWith(t, "INSERT INTO deposits")
	ins := ops[1]
	// MUTATION: the room not held in the commit — deposits racing the read pass the bound.
	if !strings.Contains(ins.SQL, "(SELECT COUNT(*) < ? AND COALESCE(SUM(size_class), 0) + ? <= ?\n") {
		t.Fatalf("the insert holds the mailbox's room: %s", ins.SQL)
	}
	if fmt.Sprint(ins.Args[roomAt:roomAt+4]) != fmt.Sprint([]interface{}{float64(oh.MailboxStoredMax), float64(1), float64(oh.MailboxStoredClassesMax), mbox}) {
		t.Fatalf("the room's args, the bounds and this mailbox: %v", ins.Args)
	}
	// A door's own bound is what keeps one contact from filling a mailbox; the
	// daily budget never did (several doors, held deposits stay).
	if oh.MailboxStoredMax < 20*oh.DoorStoredMax {
		t.Fatalf("a handful of one contact's doors could fill a mailbox: %d / %d", oh.MailboxStoredMax, oh.DoorStoredMax)
	}
}

// ONE DOOR KEEPS AT MOST DoorStoredMax STORED IN A MAILBOX. The
// door at its bound is refused MAILBOX_FULL — the mailbox's own name, so the
// sender cannot tell which — and nothing is written; another door of the same
// contact is judged on its own counter; the commit holds the door's room again
// and charges its counter where the deposit landed.
func TestDeposit_oneDoorKeepsItsBound_eachDoorOnItsOwnCounter(t *testing.T) {
	key := oh.TestMailboxRefundKey()
	full := openContact()
	full.doorFull = 1
	// MUTATION: the door's count not judged — one door of a contact fills the mailbox alone.
	// MUTATION: named DOOR_FULL — the sender learns its own door is the one at its bound.
	if out := run(t, full, body(nil)); !strings.Contains(out, `"code":"MAILBOX_FULL"`) || !oh.WroteNothing() {
		t.Fatalf("a door at its bound: %s", out)
	}
	// The gate read asks THIS door's counter, by its tag, against the door's bound.
	gateArgs := strings.Join(oh.Host.TxOps, " ")
	tag := oh.DoorStoredTag(key, door)
	if !strings.Contains(gateArgs, "mailbox_door_stored") || !strings.Contains(gateArgs, tag) {
		t.Fatalf("the gate reads the door's counter: %s", gateArgs)
	}
	// Another door of the same account (the same contact's second door): its
	// own tag, so the first door's count says nothing of it.
	other := strings.Repeat("c", 32)
	if oh.DoorStoredTag(key, other) == tag {
		t.Fatal("two doors share a counter")
	}
	run(t, openContact(), body(nil))
	ops := oh.CommitWith(t, "INSERT INTO deposits", "INSERT INTO mailbox_door_stored")
	ins := ops[1]
	// MUTATION: the door's room not held in the commit — deposits racing the read pass it.
	// The room sums the door's two counters: its deposits' and its rings' (the share of the
	// rings' reserve counts the rings apart; a door's rings still count in its room).
	// MUTATION: the ring counter left out of the room — a door's rings stored without bound.
	if !strings.Contains(ins.SQL, "FROM mailbox_door_stored WHERE mailbox_id = ? AND door_tag IN (?, ?))") ||
		!strings.Contains(ins.SQL, "WHERE stored >= ? OR classes + ? > ?)") ||
		fmt.Sprint(ins.Args[doorRoomAt:doorRoomAt+6]) != fmt.Sprint([]interface{}{mbox, tag, oh.RingStoredTag(key, door), float64(oh.DoorStoredMax), float64(1), float64(oh.DoorStoredClassesMax)}) {
		t.Fatalf("the insert holds this door's room: %v", ins.Args[doorRoomAt:doorRoomAt+6])
	}
	charge := oh.ArgsOf(ops, "INSERT INTO mailbox_door_stored")
	// MUTATION: the counter charged by the door id — the table names the door.
	if !strings.Contains(charge, mbox+" "+tag) || strings.Contains(charge, door) {
		t.Fatalf("the door's tag charged, never its id: %s", charge)
	}
	// Charged only where THIS commit's insert stands at the position, before the
	// position moves.
	// MUTATION: `d.seq = s.next_seq - 1` after the move — a racing request under the
	//   same id, whose insert selected nothing, charges the door for the other's deposit.
	at := func(fragment string) int {
		for i, op := range ops {
			if strings.Contains(op.SQL, fragment) {
				return i
			}
		}
		return -1
	}
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO mailbox_door_stored"), "d.seq = s.next_seq)") ||
		strings.Contains(oh.SQLOf(ops, "INSERT INTO mailbox_door_stored"), "next_seq - 1") ||
		at("INSERT INTO mailbox_door_stored") > at("UPDATE mailbox_seq SET next_seq") ||
		at("INSERT INTO user_lookups") > at("UPDATE mailbox_seq SET next_seq") {
		t.Fatal("charged only where this commit inserted the deposit, before the position moves")
	}
}

// THE DOORS NO CONTACT HOLDS ALONE KEEP THEIR BOUND TOGETHER. At the bound an intro or QR door
// is refused MAILBOX_FULL (the one name)
// and nothing is written; a contact's door is not held to it; the commit holds
// the shared room again, by the door's kind.
func TestDeposit_sharedDoorsKeepOneBoundTogether(t *testing.T) {
	for _, kind := range []string{"intro", "qr"} {
		s := openContact()
		s.door = strings.Replace(s.door, `"contact"`, `"`+kind+`"`, 1)
		s.sharedFull = 1
		var b string
		if kind == "intro" {
			b = body(map[string]interface{}{"intro_token": tokenFor(202611, 7)})
		} else {
			b = body(nil)
		}
		// MUTATION: the shared doors' bound not judged — strangers, door by door, take the
		//   mailbox from the account's contacts.
		if out := run(t, s, b); !strings.Contains(out, `"code":"MAILBOX_FULL"`) || !oh.WroteNothing() {
			t.Fatalf("a %s door at the shared bound: %s", kind, out)
		}
	}
	contact := openContact()
	contact.sharedFull = 1
	// MUTATION: judged for every door — strangers shut the account's contacts out.
	if out := run(t, contact, body(nil)); out != accepted {
		t.Fatalf("a contact's door is not held to the shared bound: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits")
	ins := ops[1]
	if !strings.Contains(ins.SQL, "(? = 'contact' OR (SELECT COUNT(*) < ? AND COALESCE(SUM(size_class), 0) + ? <= ?") ||
		!strings.Contains(ins.SQL, "FROM deposits WHERE mailbox_id = ? AND door_kind IN ('intro', 'qr')))") ||
		fmt.Sprint(ins.Args[sharedRoomAt:sharedRoomAt+5]) != fmt.Sprint([]interface{}{"contact", float64(oh.SharedDoorsStoredMax), float64(1), float64(oh.SharedDoorsClassesMax), mbox}) {
		t.Fatalf("the insert holds the shared doors' room by the door's kind: %v", ins.Args[sharedRoomAt:sharedRoomAt+5])
	}
}

// No key: refused by name, retryable, nothing read or written.
func TestDeposit_noRefundKeyIsNamed(t *testing.T) {
	s := openContact()
	s.script()
	delete(oh.Host.Secrets, oh.MailboxRefundKeySecret)
	out := oh.RunMain(t, main, body(nil))
	// MUTATION: landed without a refund — its door's counter never comes down.
	if !strings.Contains(out, `"reason":"mailbox_refund_key_missing"`) || !strings.Contains(out, `"retryable":true`) || !oh.WroteNothing() {
		t.Fatalf("named: %s", out)
	}
}

func TestDeposit_everyClosedDoorIsOneName(t *testing.T) {
	cases := map[string]scene{}
	unknown := openContact()
	unknown.door = ""
	cases["unknown"] = unknown
	expired := openContact()
	expired.door = strings.Replace(expired.door, fmt.Sprint(nowMin+100), fmt.Sprint(nowMin), 1)
	cases["expired"] = expired
	revoked := openContact()
	revoked.door = strings.Replace(revoked.door, `"revoked_min":null`, `"revoked_min":5`, 1)
	cases["revoked"] = revoked
	mismatch := openContact()
	mismatch.door = strings.Replace(mismatch.door, capID, strings.Repeat("f", 32), 1)
	cases["capability mismatch"] = mismatch
	var first string
	for name, s := range cases {
		out := run(t, s, body(nil))
		// MUTATION: a revoked door named apart — a blocked sender learns the block.
		if first == "" {
			first = out
		}
		if out != first || !strings.Contains(out, `"code":"DOOR_CLOSED"`) || !oh.WroteNothing() {
			t.Fatalf("%s: one answer for every closed door: %s (first %s)", name, out, first)
		}
	}
	out := run(t, openContact(), body(map[string]interface{}{"__cap": map[string]string{"cap_id": capID, "resource": "mailbox-7"}}))
	if out != first {
		t.Fatalf("a grant of another form is a closed door too: %s", out)
	}
}

func TestDeposit_theMailboxMustBeTheDoorsAccounts(t *testing.T) {
	s := openContact()
	s.owner = "user-other"
	if out := run(t, s, body(nil)); !strings.Contains(out, `"code":"MAILBOX_NOT_BEHIND_DOOR"`) || !oh.WroteNothing() {
		t.Fatalf("refused: %s", out)
	}
}

// A retry meets the door first and is answered as a landing, and charged as
// one: resending one frame tells the sender nothing of
// whether the device has pulled it, through an open door or a closed one.
func TestDeposit_aRetryIsJudgedLikeALandingAndAnsweredTheSame(t *testing.T) {
	retry := openIntro()
	retry.dupe = blob(1)
	retry.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1}]}`
	tok := map[string]interface{}{"intro_token": tokenFor(202611, 7)}
	out := run(t, retry, body(tok))
	fresh := openIntro()
	fresh.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows":[{"seq":7}]}]}`
	landed := run(t, fresh, body(tok))
	// MUTATION: `deduped: true` (or any field of its own) for a retry — the
	// sender tells a deposit the device has not pulled from one it has.
	if out != accepted || landed != accepted {
		t.Fatalf("a retry and a landing answer alike: %s / %s", out, landed)
	}

	retry.script()
	out = oh.RunMain(t, main, body(tok))
	if out != accepted {
		t.Fatalf("the retry: %s", out)
	}
	// MUTATION: the retry charged nothing — the door's budget and the token's
	// uses tell a retry from a landing in two sends.
	ops := oh.CommitWith(t, "INSERT INTO user_lookups", "INSERT INTO intro_spent")
	if strings.Contains(fmt.Sprint(ops), "INSERT INTO deposits") || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a retry inserts nothing and wakes nobody: %v %v", ops, oh.Host.Publishes)
	}
	stamp := ops[1]
	for _, f := range []string{"deposit_id = ?", "cap_id = ?", "revoked_min IS NULL", "m.user_id", "uses < ?", "COUNT(*) FROM user_lookups"} {
		if !strings.Contains(stamp.SQL, f) {
			t.Fatalf("the retry's charge holds %q in the commit: %s", f, stamp.SQL)
		}
	}
	// MUTATION: the held deposit's blob asked of the charge — another blob under
	// the id is told apart again.
	if stamp.Args[0] != "dep:"+door || stamp.Args[3] != depID || strings.Contains(stamp.SQL, "blob") {
		t.Fatalf("the door's budget, for the id held: %v %s", stamp.Args[:5], stamp.SQL)
	}
	if evaluations != 1 {
		t.Fatalf("a retry's token is judged as a landing's: %d evaluations", evaluations)
	}

	// MUTATION: the dedupe answered before the door — a revoked door still
	// answers a retry, so a block hides nothing.
	closed := openContact()
	closed.dupe = blob(1)
	closed.door = strings.Replace(closed.door, `"revoked_min":null`, `"revoked_min":5`, 1)
	if out := run(t, closed, body(nil)); !strings.Contains(out, `"code":"DOOR_CLOSED"`) || !oh.WroteNothing() {
		t.Fatalf("a retry through a closed door is a closed door: %s", out)
	}
	over := openContact()
	over.dupe = blob(1)
	over.fits = 0
	over.script()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	if out := oh.RunMain(t, main, body(nil)); !strings.Contains(out, `"reason":"door_deposit_budget"`) || !oh.WroteNothing() {
		t.Fatalf("a retry over the door's budget is refused as a landing is: %s", out)
	}

	// A charge that met a moved gate is named from a fresh read.
	moved := openContact()
	moved.dupe = blob(1)
	moved.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`
	moved.script()
	revoked := strings.Replace(openContact().door, `"revoked_min":null`, `"revoked_min":5`, 1)
	oh.Host.BatchResults = append(oh.Host.BatchResults, `{"results":[`+rows(revoked)+`,`+rows(`{"user_id":"user-r"}`)+`,`+rows("")+`,`+rows(`{"fits":1}`)+`]}`)
	if out := oh.RunMain(t, main, body(nil)); !strings.Contains(out, `"code":"DOOR_CLOSED"`) {
		t.Fatalf("the door closed meanwhile: %s", out)
	}

	// Another blob under a held id: the same answer and the same
	// charge, and the held deposit untouched.
	taken := openContact()
	taken.dupe = blob(2)
	taken.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`
	out = run(t, taken, body(nil))
	// MUTATION: DEPOSIT_ID_TAKEN for another blob — "collected or not", for free.
	if out != accepted {
		t.Fatalf("another blob under a held id answers as a landing: %s", out)
	}
	ops = oh.CommitWith(t, "INSERT INTO user_lookups")
	if strings.Contains(fmt.Sprint(ops), "INTO deposits") || strings.Contains(fmt.Sprint(ops), "UPDATE deposits") {
		t.Fatalf("the held deposit is never overwritten: %v", ops)
	}
	closedTaken := openContact()
	closedTaken.dupe = blob(2)
	closedTaken.door = closed.door
	if out := run(t, closedTaken, body(nil)); !strings.Contains(out, `"code":"DOOR_CLOSED"`) || !oh.WroteNothing() {
		t.Fatalf("another blob through a closed door is a closed door: %s", out)
	}
}

func TestDeposit_introTokens(t *testing.T) {
	tok := tokenFor(202611, 7)
	out := run(t, openIntro(), body(map[string]interface{}{"intro_token": tok}))
	if out != accepted || evaluations != 1 {
		t.Fatalf("a genuine token pays: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits", "INSERT INTO intro_spent")
	var spend oh.TxOp
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO intro_spent") {
			spend = op
		}
	}
	// MUTATION: the spend unconditioned — a deposit the gate held back still
	// spends a use.
	if !strings.Contains(spend.SQL, "d.seq = s.next_seq)") || spend.Args[2] != door || spend.Args[1] != float64(202611) {
		t.Fatalf("spent on this door, where the deposit landed: %v", spend)
	}
	ins := ops[1]
	// MUTATION: the token's terms left out of the commit — two parallel
	// deposits each take the last use.
	if ins.Args[14] != ins.Args[15] || ins.Args[16] != door || ins.Args[17] != float64(oh.IntroTokenMaxUses) ||
		ins.Args[18] != float64(oh.IntroTokenWindowMin) || ins.Args[19] != float64(nowMin) || ins.Args[5] != "intro" {
		t.Fatalf("the commit holds the token's door, uses and window, and the kind: %v", ins.Args[5:20])
	}

	// The previous month's token still pays; an older one does not.
	if out := run(t, openIntro(), body(map[string]interface{}{"intro_token": tokenFor(202610, 7)})); !strings.Contains(out, `"accepted":true`) {
		t.Fatalf("last month's token: %s", out)
	}
	if out := run(t, openIntro(), body(map[string]interface{}{"intro_token": tokenFor(202609, 7)})); !strings.Contains(out, `"code":"INTRO_TOKEN_INVALID"`) {
		t.Fatalf("an older epoch: %s", out)
	}
	forged := tokenFor(202611, 7)
	forged["y"] = base64.StdEncoding.EncodeToString(make([]byte, 64))
	// MUTATION: y unchecked — any 64 bytes pay.
	if out := run(t, openIntro(), body(map[string]interface{}{"intro_token": forged})); !strings.Contains(out, `"code":"INTRO_TOKEN_INVALID"`) || !oh.WroteNothing() {
		t.Fatalf("a forged output: %s", out)
	}
	if out := run(t, openIntro(), body(nil)); !strings.Contains(out, `"code":"INTRO_TOKEN_REQUIRED"`) {
		t.Fatalf("no token on an intro door: %s", out)
	}
	if out := run(t, openContact(), body(map[string]interface{}{"intro_token": tok})); !strings.Contains(out, `"code":"INTRO_TOKEN_UNEXPECTED"`) {
		t.Fatalf("a token on a contact door: %s", out)
	}
	bad := tokenFor(202611, 7)
	bad["t"] = "AAAA"
	if out := run(t, openIntro(), body(map[string]interface{}{"intro_token": bad})); !strings.Contains(out, `"reason":"intro_token"`) {
		t.Fatalf("a token of another shape: %s", out)
	}
	s := openIntro()
	s.script()
	delete(oh.Host.Secrets, oh.IntroSeedSecret)
	if out := oh.RunMain(t, main, body(map[string]interface{}{"intro_token": tok})); !strings.Contains(out, `"code":"NAMESPACE_MISCONFIGURED"`) ||
		!strings.Contains(out, `"reason":"intro_seed_missing"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("no seed: %s", out)
	}
}

// One token, up to five deposits through the SAME intro door within ten
// minutes of its first use (spec D6).
func TestDeposit_aTokensUsesAndWindow(t *testing.T) {
	tok := map[string]interface{}{"intro_token": tokenFor(202611, 9)}
	spend := func(doorID string, uses int, first int64) string {
		return fmt.Sprintf(`{"door_id":"%s","uses":%d,"first_spent_min":%d}`, doorID, uses, first)
	}
	ok := openIntro()
	ok.spend = spend(door, 4, nowMin-9)
	if out := run(t, ok, body(tok)); !strings.Contains(out, `"accepted":true`) {
		t.Fatalf("the fifth use within the window pays: %s", out)
	}
	for name, sp := range map[string]string{
		"a sixth use":      spend(door, 5, nowMin-1),
		"past ten minutes": spend(door, 1, nowMin-10),
		"another door":     spend(strings.Repeat("a", 32), 1, nowMin),
	} {
		s := openIntro()
		s.spend = sp
		// MUTATION: the spend row unread — a token pays without end.
		if out := run(t, s, body(tok)); !strings.Contains(out, `"code":"INTRO_TOKEN_SPENT"`) || !oh.WroteNothing() {
			t.Fatalf("%s: spent: %s", name, out)
		}
	}
}

func TestDeposit_theDoorsBudget(t *testing.T) {
	s := openContact()
	s.fits = 0
	s.script()
	stamp := clock / 60000 * 60000
	oh.Host.QueryResults = []string{fmt.Sprintf(`{"rows":[{"looked_up_at":%d}]}`, stamp-23*3600000)}
	out := oh.RunMain(t, main, body(nil))
	// The stamps read are fewer than the windows hold here: the wait is from
	// the rows the read returns, at least a second.
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"door_deposit_budget"`) ||
		!strings.Contains(out, `"retry_after":`) || !oh.WroteNothing() {
		t.Fatalf("over the door's budget: %s", out)
	}
}

func TestDeposit_onlyOnADoorSocket(t *testing.T) {
	out := run(t, openContact(), body(map[string]interface{}{"__cap": nil}))
	if !strings.Contains(out, `"code":"DEPOSIT_NEEDS_CAP_SOCKET"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused before any read: %s", out)
	}
}

func TestDeposit_framingAndShapes(t *testing.T) {
	for name, c := range map[string]struct {
		extra map[string]interface{}
		want  string
	}{
		"mailbox id": {map[string]interface{}{"mailbox_id": "M"}, `"reason":"mailbox_id"`},
		"deposit id": {map[string]interface{}{"deposit_id": "x"}, `"reason":"deposit_id"`},
		"no urgent":  {map[string]interface{}{"urgent": nil}, `"reason":"urgent"`},
		"size":       {map[string]interface{}{"blob": base64.StdEncoding.EncodeToString(make([]byte, 100))}, `"reason":"size"`},
		"version":    {map[string]interface{}{"blob": strings.Replace(blob(1), "AgE", "AQE", 1)}, `"reason":"version"`},
		"suite":      {map[string]interface{}{"blob": strings.Replace(blob(1), "AgE", "Agk", 1)}, `"reason":"unsupported_suite"`},
	} {
		if out := run(t, openContact(), body(c.extra)); !strings.Contains(out, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: %s", name, out)
		}
	}
}

func TestDeposit_aCommitThatInsertedNothingIsNamedFromAFreshRead(t *testing.T) {
	s := openContact()
	s.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0},{"rows_affected":0},{"rows_affected":0}]}`
	s.script()
	revoked := strings.Replace(openContact().door, `"revoked_min":null`, `"revoked_min":5`, 1)
	oh.Host.BatchResults = append(oh.Host.BatchResults, `{"results":[`+rows(revoked)+`,`+rows(`{"user_id":"user-r"}`)+`,`+rows("")+`,`+rows(`{"fits":1}`)+`]}`)
	// MUTATION: a gate that moved answered ok — a deposit through a door closed
	// a moment before said it landed.
	if out := oh.RunMain(t, main, body(nil)); !strings.Contains(out, `"code":"DOOR_CLOSED"`) {
		t.Fatalf("the door closed meanwhile: %s", out)
	}

	s.script()
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":1,"results":[{"kind":"exec"},{"kind":"exec","error":"UNIQUE constraint failed","code":"CONSTRAINT_VIOLATION"}]}`,
		`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`}
	// A deposit under the id landed first: charged and answered as a retry.
	if out := oh.RunMain(t, main, body(nil)); out != accepted || !strings.Contains(oh.Host.TxOps[len(oh.Host.TxOps)-1], "EXISTS (SELECT 1 FROM deposits") {
		t.Fatalf("the same deposit landed first: %s %v", out, oh.Host.TxOps)
	}
}

func TestDeposit_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-deposit-ops.json", []oh.OpsVectorEntry{
		{Name: "dedupe", Kind: "query", SQL: dedupeSQL},
		{Name: "door", Kind: "query", SQL: oh.DoorRowSQL},
		{Name: "mailbox owner", Kind: "query", SQL: mailboxOwnerSQL},
		{Name: "token spend", Kind: "query", SQL: spendSQL},
		{Name: "insert deposit", Kind: "exec", SQL: insertDepositSQL},
		{Name: "move position", Kind: "exec", SQL: bumpSeqSQL},
		{Name: "spend token", Kind: "exec", SQL: spendTokenSQL},
		{Name: "landed position", Kind: "query", SQL: landedSeqSQL},
		{Name: "ring flags", Kind: "query", SQL: ringFlagsSQL},
		{Name: "insert ring", Kind: "exec", SQL: insertRingSQL},
		{Name: "insert ring end", Kind: "exec", SQL: insertRingEndSQL},
		{Name: "retry stamp", Kind: "exec", SQL: retryStampSQL},
		{Name: "retry spend", Kind: "exec", SQL: retrySpendSQL},
		{Name: "charge door", Kind: "exec", SQL: chargeDoorSQL},
	})
}

// A deposit that lands wakes its
// OWNER — a wake on the owner's own mailbox topic at the position the commit
// read back — and, when the sender said it is urgent, triggers the push. It
// tells the sender nothing more.
func TestDeposit_aLandedDepositWakesTheOwnerAndAnUrgentOneTriggersThePush(t *testing.T) {
	landed := `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows":[{"seq":42}]}]}`
	published := func(t *testing.T) (wake, trigger string) {
		t.Helper()
		for _, p := range oh.Host.Publishes {
			switch p.Topic {
			case oh.MailboxWakeTopic("user-r"):
				wake = p.Data
			case oh.MailboxDepositedTopic:
				trigger = p.Data
			default:
				t.Fatalf("published to %s: only the owner's topic and the trigger", p.Topic)
			}
		}
		return wake, trigger
	}
	ownersWake := func(t *testing.T, wake string) {
		t.Helper()
		// MUTATION: the wake dropped (or made to depend on `urgent`) — a
		// foreground phone waits for its next poll.
		if !strings.Contains(wake, `"seq":42`) || !strings.Contains(wake, `"type":"deposit"`) ||
			!strings.Contains(wake, `"mailbox_id":"`+mbox+`"`) {
			t.Fatalf("the owner's wake, at the deposit's position: %s", wake)
		}
	}

	s := openContact()
	s.commit = landed
	out := run(t, s, body(map[string]interface{}{"urgent": true}))
	if out != accepted {
		t.Fatalf("landed, and nothing more: %s", out)
	}
	wake, trigger := published(t)
	ownersWake(t, wake)
	// MUTATION: the trigger dropped for an urgent deposit — a backgrounded
	// phone is never pushed for a message.
	if !strings.Contains(trigger, `"type":"mailbox.deposited"`) || !strings.Contains(trigger, `"mailbox_id":"`+mbox+`"`) {
		t.Fatalf("the push trigger names the mailbox: %s", trigger)
	}
	ins := oh.CommitWith(t, "INSERT INTO deposits")
	// MUTATION: the bit stored with the deposit — the server keeps, per
	// mailbox, which deposits were messages.
	if strings.Contains(fmt.Sprint(ins), "urgent") {
		t.Fatal("the bit reaches no statement")
	}

	// Not urgent: the owner's wake, and no push.
	s.commit = landed
	out = run(t, s, body(map[string]interface{}{"urgent": false}))
	if out != accepted {
		t.Fatalf("a deposit that is not urgent lands the same: %s", out)
	}
	wake, trigger = published(t)
	ownersWake(t, wake)
	// MUTATION: the trigger published whatever the bit says — every receipt,
	// hand-over and declined request pushes an iPhone "New message".
	if trigger != "" {
		t.Fatalf("no push for a deposit that tells nothing: %s", trigger)
	}
	for _, l := range oh.Host.Logs {
		// MUTATION: the bit in a log line beside the function's step — the
		// log says which deposits were messages.
		if strings.Contains(l, "urgent") {
			t.Fatalf("the bit in the log: %q", l)
		}
	}

	// A deposit that did not land, or one the read did not find, wakes nobody.
	s.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows":[]}]}`
	run(t, s, body(nil))
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("no position read back, no wake: %v", oh.Host.Publishes)
	}
	dupe := openContact()
	dupe.dupe = blob(1)
	run(t, dupe, body(nil))
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a retry that dedups wakes nobody again: %v", oh.Host.Publishes)
	}
}

// `urgent` is required and a boolean: a sender that did not decide is refused
// before anything is read, never defaulted.
func TestDeposit_urgentIsRequiredAndABoolean(t *testing.T) {
	for name, v := range map[string]interface{}{"absent": nil, "a string": "true", "a number": 1, "null": "null"} {
		b := body(map[string]interface{}{"urgent": v})
		if name == "null" {
			b = strings.Replace(body(map[string]interface{}{"urgent": true}), `"urgent":true`, `"urgent":null`, 1)
		}
		out := run(t, openContact(), b)
		// MUTATION: an absent or null `urgent` read as false (or true) — a
		// sender that forgot silences a message, or rings for a receipt.
		if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: refused before anything is read or published: %s", name, out)
		}
	}
}

// A QUIET WAKE: a deposit that tells nothing but asks `wake: "quiet"` (an own
// device's read receipt) triggers the push naming itself quiet, so a sibling
// behind takes down the chat's notification. An urgent one never says it.
func TestDeposit_aQuietWakeTriggersAQuietPush(t *testing.T) {
	landed := `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows":[{"seq":42}]}]}`
	trigger := func() string {
		for _, p := range oh.Host.Publishes {
			if p.Topic == oh.MailboxDepositedTopic {
				return p.Data
			}
		}
		return ""
	}
	s := openContact()
	s.commit = landed
	out := run(t, s, body(map[string]interface{}{"urgent": false, "wake": "quiet"}))
	if out != accepted {
		t.Fatalf("landed, and nothing more: %s", out)
	}
	// MUTATION: the quiet wake read as no push (the bit ignored) — a sibling phone
	// behind keeps the notification of a chat read on another device.
	got := trigger()
	if !strings.Contains(got, `"mailbox_id":"`+mbox+`"`) || !strings.Contains(got, `"wake":"quiet"`) {
		t.Fatalf("the trigger names the mailbox and the quiet wake: %s", got)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "quiet") {
			t.Fatalf("the bit in the log: %q", l)
		}
	}
	// An urgent deposit's trigger never names a quiet wake.
	s.commit = landed
	run(t, s, body(map[string]interface{}{"urgent": true}))
	// MUTATION: the marker on every trigger — every message's push is a silent one.
	if got := trigger(); got == "" || strings.Contains(got, "quiet") {
		t.Fatalf("an urgent deposit's trigger is an alert's: %s", got)
	}
	// MUTATION: `wake` accepted beside `urgent: true`, or any other value read as
	// quiet — a sender's unclear decision is guessed.
	for name, extra := range map[string]map[string]interface{}{
		"beside urgent": {"urgent": true, "wake": "quiet"},
		"another value": {"urgent": false, "wake": "loud"},
		"not a string":  {"urgent": false, "wake": true},
	} {
		out := run(t, openContact(), body(extra))
		if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: refused before anything is read or published: %s", name, out)
		}
	}
}

// A door closed by its account's vanish is ACCOUNT_VANISHED with the
// signed statement — a fact apart from DOOR_CLOSED — and lands nothing.
func TestDeposit_aVanishedAccountsDoorSaysSoWithItsProof(t *testing.T) {
	s := openContact()
	s.door = strings.Replace(s.door, `"revoked_min":null`, `"revoked_min":5,"vanished":1`, 1)
	s.script()
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		`{"results":[{"rows":[{"device_id":"ios-r","roster_version":3,"nonce":"n","signed_at":"t","device_sig":"s",`+
			`"vanished_at":"v","cred_ed25519_pub":"e","cred_x25519_pub":"x","cred_mlkem_pub":"m","cred_account_sig":"a",`+
			`"cred_created_at":"c","cred_expires_at":"x2","cred_suite":1,"cred_delivery_keys_hash":"h"}]}]}`)
	out := oh.RunMain(t, main, body(nil))
	// MUTATION: the vanished flag ignored — the contact meets DOOR_CLOSED and
	// waits for a hand-over from an account that is gone.
	if !strings.Contains(out, `"code":"ACCOUNT_VANISHED"`) || !strings.Contains(out, `"device_sig":"s"`) ||
		!strings.Contains(out, `"user_id":"user-r"`) || !oh.WroteNothing() {
		t.Fatalf("ACCOUNT_VANISHED with the statement, nothing written: %s", out)
	}
	// The deposit asks for no links: it does not know the head the device holds.
	if strings.Contains(strings.Join(oh.Host.TxOps, " "), "FROM device_rosters") {
		t.Fatal("a deposit's proof is the statement alone")
	}
}

// A QR door opens as a contact door does — no token.
func TestDeposit_throughAQRDoorLikeAContactDoor(t *testing.T) {
	s := openContact()
	s.door = strings.Replace(s.door, `"contact"`, `"qr"`, 1)
	// MUTATION: the QR kind left out of the gate's switch — the friend QR
	// never delivers its request.
	if out := run(t, s, body(nil)); out != accepted {
		t.Fatalf("landed: %s", out)
	}
	if out := run(t, s, body(map[string]interface{}{"intro_token": tokenFor(202611, 7)})); !strings.Contains(out, "INTRO_TOKEN_UNEXPECTED") {
		t.Fatalf("a QR door takes no token: %s", out)
	}
}

// ── A ring ─────────────────────────────────────────

var ringSeal = base64.StdEncoding.EncodeToString(append([]byte{1}, make([]byte, oh.RingSealBytes-1)...))

func ringBody(phase string, extra map[string]interface{}) string {
	m := map[string]interface{}{"urgent": false, "ring": map[string]interface{}{"r": ringSeal, "phase": phase}}
	for k, v := range extra {
		m[k] = v
	}
	return body(m)
}

// ringScene is a contact door whose ring gate reads `rings`, `ringsOff` and
// the ring budget's room, the commit landing at position 42.
func ringScene(rings, ringsOff, ringFits int) scene {
	s := openContact()
	s.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},` +
		`{"rows_affected":0},{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows":[{"seq":42}]}]}`
	s.ring = &[3]int{rings, ringsOff, ringFits}
	return s
}

func ringTrigger() string {
	for _, p := range oh.Host.Publishes {
		if p.Topic == oh.MailboxRangTopic {
			return p.Data
		}
	}
	return ""
}

func TestDeposit_aRingLandsAndTriggersTheRingPushWithItsSeal(t *testing.T) {
	out := run(t, ringScene(1, 0, 1), ringBody("start", nil))
	if out != accepted {
		t.Fatalf("landed, and nothing more: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits")
	ins := oh.SQLOf(ops, "INSERT INTO deposits")
	// MUTATION: the flags or the ring budget judged only before the commit — a
	// call block set a moment before still rings.
	for _, f := range []string{"rings = 1", "rings_off = 0", oh.RingRoomSQL} {
		if !strings.Contains(ins, f) {
			t.Fatalf("the ring's insert holds %q in the commit", f)
		}
	}
	// MUTATION: the ring not charged — a contact rings without end.
	stamps := oh.ArgsOf(ops, "INSERT INTO user_lookups")
	// MUTATION: the door's stamp keyed on the door alone — a contact with five
	// devices runs out ringing one person.
	if !strings.Contains(stamps, oh.RingDoorBudgetKey(door, mbox)) || !strings.Contains(stamps, oh.RingMailboxBudgetKey(mbox)) {
		t.Fatalf("the ring is stamped on the (door, mailbox) and the mailbox: %s", stamps)
	}
	trig := ringTrigger()
	// MUTATION: no ring trigger, or one without its seal — nobody is rung.
	if !strings.Contains(trig, `"type":"mailbox.rang"`) || !strings.Contains(trig, `"seq":42`) ||
		!strings.Contains(trig, `"r":"`+ringSeal+`"`) || !strings.Contains(trig, `"phase":"start"`) {
		t.Fatalf("the ring trigger carries the mailbox, the position, r and the phase: %s", trig)
	}
	for _, p := range oh.Host.Publishes {
		// MUTATION: the ring also pushed as an urgent deposit — a "New message"
		// banner beside the call.
		if p.Topic == oh.MailboxDepositedTopic {
			t.Fatalf("a ring pushes as a ring only: %s", p.Data)
		}
	}
	// MUTATION: the seal stored with the deposit or logged.
	if strings.Contains(fmt.Sprint(ops), ringSeal[:40]) {
		t.Fatal("r reaches no statement")
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, ringSeal[:40]) {
			t.Fatalf("r in the log: %q", l)
		}
	}
}

func ringEndScene(rings, ringsOff, endFits int) scene {
	s := ringScene(rings, ringsOff, endFits)
	s.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},` +
		`{"rows_affected":0},{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows":[{"seq":7}]}]}`
	return s
}

// A ring's end is pushed at high priority: it rings only through a raised
// door, on a budget of its own — never the mailbox's calls
// off, which would leave a ring ringing past a switch turned off during it.
func TestDeposit_aRingsEndIsHeldToTheDoorsFlagAndItsOwnBudget(t *testing.T) {
	out := run(t, ringEndScene(1, 1, 1), ringBody("end", nil))
	if out != accepted {
		t.Fatalf("landed (calls off is not read for an end): %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits")
	ins := oh.SQLOf(ops, "INSERT INTO deposits")
	// MUTATION: an end judged by no flag — any door holder's 600-an-hour push.
	if !strings.Contains(ins, "rings = 1") || strings.Contains(ins, "rings_off = 0") {
		t.Fatalf("an end is held to the door's flag alone: %s", ins)
	}
	stamps := oh.ArgsOf(ops, "INSERT INTO user_lookups")
	if !strings.Contains(stamps, "ringe:") || !strings.Contains(stamps, "ringem:") {
		t.Fatalf("an end stamps its own budget: %s", stamps)
	}
	if strings.Contains(stamps, `"ring:`) || strings.Contains(stamps, `"ringm:`) {
		t.Fatalf("an end spends no ring's budget: %s", stamps)
	}
	if trig := ringTrigger(); !strings.Contains(trig, `"phase":"end"`) || !strings.Contains(trig, `"seq":7`) {
		t.Fatalf("the end's trigger: %s", trig)
	}
}

func TestDeposit_aRingsEndThroughASilentDoorIsDeclined(t *testing.T) {
	out := run(t, ringEndScene(0, 0, 1), ringBody("end", nil))
	if !strings.Contains(out, `"code":"CALL_DECLINED_BY_RECIPIENT"`) || !oh.WroteNothing() ||
		len(oh.Host.Publishes) != 0 {
		t.Fatalf("a silent door ends no ring: %s", out)
	}
}

func TestDeposit_theRingEndBudget(t *testing.T) {
	s := ringEndScene(1, 0, 0)
	s.script()
	stamp := clock / 60000 * 60000
	oh.Host.QueryResults = []string{
		fmt.Sprintf(`{"rows":[{"looked_up_at":%d}]}`, stamp-50*60000),
		`{"rows":[]}`,
	}
	out := oh.RunMain(t, main, ringBody("end", nil))
	// MUTATION: no budget of its own — a flood of ends is a flood of pushes.
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"door_ring_end_budget"`) ||
		!oh.WroteNothing() {
		t.Fatalf("the ring-end budget: %s", out)
	}
}

func TestDeposit_onlyAContactDoorRings(t *testing.T) {
	for name, kind := range map[string]string{"intro": "intro", "qr": "qr"} {
		s := ringScene(1, 0, 1)
		s.door = strings.Replace(s.door, `"contact"`, `"`+kind+`"`, 1)
		for _, phase := range []string{"start", "end"} {
			// MUTATION: an intro or QR door rings — a stranger holding an
			// intro token rings the phone.
			if out := run(t, s, ringBody(phase, nil)); !strings.Contains(out, `"code":"RING_NEEDS_CONTACT"`) || !oh.WroteNothing() {
				t.Fatalf("%s %s: %s", name, phase, out)
			}
		}
	}
}

func TestDeposit_aSilencedDoorAndCallsOffAreOneOpaqueDecline(t *testing.T) {
	for name, s := range map[string]scene{"call-blocked": ringScene(0, 0, 1), "calls off": ringScene(1, 1, 1)} {
		out := run(t, s, ringBody("start", nil))
		// MUTATION: two names — the caller learns a block from calls off; or the
		// ring stored, or pushed.
		if !strings.Contains(out, `"code":"CALL_DECLINED_BY_RECIPIENT"`) || strings.Contains(out, "rings") ||
			!oh.WroteNothing() || len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: one name, nothing stored, nothing pushed: %s", name, out)
		}
	}
}

func TestDeposit_theRingBudget(t *testing.T) {
	s := ringScene(1, 0, 0)
	s.script()
	stamp := clock / 60000 * 60000
	oh.Host.QueryResults = []string{
		fmt.Sprintf(`{"rows":[{"looked_up_at":%d}]}`, stamp-50*60000),
		`{"rows":[]}`,
	}
	out := oh.RunMain(t, main, ringBody("start", nil))
	// MUTATION: the budget not read — a contact floods the phone with rings.
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"door_ring_budget"`) ||
		!strings.Contains(out, `"retry_after":`) || !oh.WroteNothing() {
		t.Fatalf("over the ring budget: %s", out)
	}
}

func TestDeposit_aRingIsShaped(t *testing.T) {
	for name, b := range map[string]string{
		"urgent":        ringBody("start", map[string]interface{}{"urgent": true}),
		"a quiet wake":  ringBody("start", map[string]interface{}{"wake": "quiet"}),
		"another phase": ringBody("ring", nil),
		"a short seal":  body(map[string]interface{}{"urgent": false, "ring": map[string]interface{}{"r": ringSeal[:100], "phase": "start"}}),
		"no seal":       body(map[string]interface{}{"urgent": false, "ring": map[string]interface{}{"phase": "start"}}),
	} {
		// MUTATION: a ring beside an urgent push — two pushes for one call.
		out := run(t, ringScene(1, 0, 1), b)
		if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"ring"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused before anything is read: %s", name, out)
		}
	}
}

// Review #6: the callee's answer is stored as well as relayed: it lands as an
// ordinary deposit (no flags, no ring budget), wakes the owner, pushes nothing.
func TestDeposit_anAnswerIsStoredAndPushesNothing(t *testing.T) {
	s := openContact()
	s.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows":[{"seq":8}]}]}`
	out := run(t, s, ringBody("answer", nil))
	if out != accepted {
		t.Fatalf("landed: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits")
	if strings.Contains(oh.SQLOf(ops, "INSERT INTO deposits"), "rings = 1") ||
		strings.Contains(oh.ArgsOf(ops, "INSERT INTO user_lookups"), "ring:") {
		t.Fatal("an answer takes the deposit budget alone")
	}
	// MUTATION: the answer pushed as a ring — the caller's phone rings back.
	if trig := ringTrigger(); trig != "" {
		t.Fatalf("no ring trigger for an answer: %s", trig)
	}
	woken := false
	for _, p := range oh.Host.Publishes {
		woken = woken || p.Topic == oh.MailboxWakeTopic("user-r")
	}
	if !woken {
		t.Fatal("the owner's connected device is woken")
	}
}

// A DEPOSIT WEIGHS ITS SIZE CLASS. Every room is held in classes
// beside its count: the commit's insert binds the deposit's k into the
// mailbox's, the door's and the shared doors' class rooms, the door's counter is
// charged k classes where it landed, and the gate's read judges the same
// statements with the same k, so the answer by name and the commit agree. (The
// arithmetic, on SQLite: tests/specs/mailbox-selective-ack-sql.test.ts.)
func TestDeposit_aDepositWeighsItsClassesInEveryRoom(t *testing.T) {
	out := run(t, openContact(), body(map[string]interface{}{"blob": blob(8)}))
	if out != accepted {
		t.Fatalf("landed: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits", "INSERT INTO mailbox_door_stored")
	ins := ops[1]
	// MUTATION: k bound as 1 in a room — eight-class deposits pass a bound counted in deposits.
	if ins.Args[3] != float64(8) || ins.Args[roomAt+1] != float64(8) || ins.Args[doorRoomAt+4] != float64(8) ||
		ins.Args[sharedRoomAt+2] != float64(8) {
		t.Fatalf("k in every class room: %v", ins.Args[:sharedRoomAt+5])
	}
	charge := ""
	var chargeArgs []interface{}
	for _, op := range ops {
		if strings.HasPrefix(strings.TrimSpace(op.SQL), "INSERT INTO mailbox_door_stored") {
			charge, chargeArgs = op.SQL, op.Args
		}
	}
	// MUTATION: the door charged one class whatever k — one door keeps 256 MiB in a mailbox.
	// MUTATION: the classes overwritten on conflict — the counter forgets what the door keeps.
	if len(chargeArgs) < 3 || chargeArgs[2] != float64(8) ||
		!strings.Contains(charge, "classes = classes + excluded.classes") {
		t.Fatalf("the door charged k classes: %s %v", charge, chargeArgs)
	}
	// The gate's read: the same three rooms, negated, with the same k and bounds.
	// MUTATION: the read judging other bounds than the commit — a deposit refused by
	//   name that the commit would take, or answered STORAGE_ERROR for a room it lacks.
	sql, args := gateRead(t)
	for _, f := range []string{"NOT " + mailboxRoomCond + " AS full", "NOT (" + doorRoomCond + ") AS door_full",
		"NOT " + sharedRoomSQL + " AS shared_full"} {
		if !strings.Contains(sql, f) {
			t.Fatalf("the gate reads the rooms the commit holds (%q): %s", f, sql)
		}
	}
	tag := oh.DoorStoredTag(oh.TestMailboxRefundKey(), door)
	want := []interface{}{float64(oh.MailboxStoredMax), float64(8), float64(oh.MailboxStoredClassesMax), mbox,
		mbox, tag, oh.RingStoredTag(oh.TestMailboxRefundKey(), door), float64(oh.DoorStoredMax), float64(8), float64(oh.DoorStoredClassesMax),
		float64(oh.SharedDoorsStoredMax), float64(8), float64(oh.SharedDoorsClassesMax), mbox}
	if fmt.Sprint(args[6:]) != fmt.Sprint(want) {
		t.Fatalf("the gate's rooms, after the budget's six: %v", args)
	}
}

// gateRead is the gate's room read of the first batch: its SQL and its args.
func gateRead(t *testing.T) (string, []interface{}) {
	t.Helper()
	var batch struct {
		Ops []struct {
			SQL  string        `json:"sql"`
			Args []interface{} `json:"args"`
		} `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	for _, op := range batch.Ops {
		if strings.Contains(op.SQL, "AS fits, NOT") {
			return op.SQL, op.Args
		}
	}
	t.Fatalf("no room read in the gate: %s", oh.Host.TxOps[0])
	return "", nil
}

// THE RINGS' RESERVE: a ring's start and its end are judged
// against the mailbox's and the door's rooms raised by the reserve, in the
// gate's read and in the commit, so a full mailbox still rings; a deposit that
// is not a ring's start or end — a stored answer, which has no ring budget of its
// own, included — never enters it. The shared doors' room is never raised.
func TestDeposit_aRingsStartAndEndHaveTheReserve_nothingElse(t *testing.T) {
	reserved := func(k int) []interface{} {
		return []interface{}{float64(oh.MailboxStoredMax + oh.RingRoomReserveDeposits), float64(k),
			float64(oh.MailboxStoredClassesMax + oh.RingRoomReserveClasses), mbox}
	}
	reservedDoor := func(k int) []interface{} {
		return []interface{}{float64(oh.DoorStoredMax + oh.RingRoomReserveDeposits), float64(k),
			float64(oh.DoorStoredClassesMax + oh.RingRoomReserveClasses)}
	}
	plain := func(k int) []interface{} {
		return []interface{}{float64(oh.MailboxStoredMax), float64(k), float64(oh.MailboxStoredClassesMax), mbox}
	}
	plainDoor := func(k int) []interface{} {
		return []interface{}{float64(oh.DoorStoredMax), float64(k), float64(oh.DoorStoredClassesMax)}
	}
	shared := func(k int) []interface{} {
		return []interface{}{float64(oh.SharedDoorsStoredMax), float64(k), float64(oh.SharedDoorsClassesMax), mbox}
	}
	answer := openContact()
	answer.commit = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":1},{"rows":[{"seq":8}]}]}`
	sized := func(b string, k int) string {
		var m map[string]interface{}
		_ = json.Unmarshal([]byte(b), &m)
		m["blob"] = blob(k)
		out, _ := json.Marshal(m)
		return string(out)
	}
	big := oh.RingReserveMaxClasses + 1
	cases := []struct {
		name       string
		s          scene
		b          string
		k          int
		room, door []interface{}
	}{
		// MUTATION: no reserve — a call to a full mailbox never rings.
		{"start", ringScene(1, 0, 1), ringBody("start", nil), 1, reserved(1), reservedDoor(1)},
		{"end", ringEndScene(1, 0, 1), ringBody("end", nil), 1, reserved(1), reservedDoor(1)},
		// The largest real ring (a first-contact video ring) still has it.
		{"start of the largest ring", ringScene(1, 0, 1), sized(ringBody("start", nil), oh.RingReserveMaxClasses),
			oh.RingReserveMaxClasses, reserved(oh.RingReserveMaxClasses), reservedDoor(oh.RingReserveMaxClasses)},
		// MUTATION: the reserve for a "ring" of any class — eight 8-class ones from one door empty it.
		{"start larger than a ring", ringScene(1, 0, 1), sized(ringBody("start", nil), big), big, plain(big), plainDoor(big)},
		{"end larger than a ring", ringEndScene(1, 0, 1), sized(ringBody("end", nil), big), big, plain(big), plainDoor(big)},
		// MUTATION: the reserve for every deposit — storage takes the room kept for rings.
		{"plain", openContact(), body(nil), 1, plain(1), plainDoor(1)},
		// MUTATION: the reserve for an answer — 600 an hour through one door fill it in minutes.
		{"answer", answer, ringBody("answer", nil), 1, plain(1), plainDoor(1)},
	}
	for _, c := range cases {
		if out := run(t, c.s, c.b); out != accepted {
			t.Fatalf("%s: landed: %s", c.name, out)
		}
		_, read := gateRead(t)
		ins := oh.CommitWith(t, "INSERT INTO deposits")[1]
		if fmt.Sprint(ins.Args[roomAt:roomAt+4]) != fmt.Sprint(c.room) ||
			fmt.Sprint(ins.Args[doorRoomAt+3:doorRoomAt+6]) != fmt.Sprint(c.door) ||
			fmt.Sprint(ins.Args[sharedRoomAt+1:sharedRoomAt+5]) != fmt.Sprint(shared(c.k)) {
			t.Fatalf("%s: the commit's rooms: %v", c.name, ins.Args[roomAt:sharedRoomAt+5])
		}
		// MUTATION: the reserve in the commit alone — the gate names a full mailbox and the ring never reaches it.
		if fmt.Sprint(read[6:10]) != fmt.Sprint(c.room) || fmt.Sprint(read[13:16]) != fmt.Sprint(c.door) {
			t.Fatalf("%s: the gate reads the same rooms: %v", c.name, read)
		}
	}
}

// ONE DOOR'S SHARE OF THE RINGS' RESERVE: one door's hourly ring budget
// (20 starts + 40 ends of up to two classes) was more than the mailbox's 64-class reserve, so
// one contact calling a full mailbox took every ring the reserve held for the others. A ring is
// charged to its door's RING counter (oh.RingStoredTag), the door's room sums both counters,
// and past the mailbox's own bound a ring lands only within its door's share
// (oh.RingReserveDoorDeposits / oh.RingReserveDoorClasses): held in the commit, read with the
// ring's gate, answered MAILBOX_FULL (the one name). Executed on SQLite in
// tests/specs/mailbox-selective-ack-sql.test.ts.
func TestDeposit_aRingEntersTheReserveWithinItsDoorsShare(t *testing.T) {
	key := oh.TestMailboxRefundKey()
	ringTag := oh.RingStoredTag(key, door)
	doorTag := oh.DoorStoredTag(key, door)
	shareArgs := func(k int) string {
		return fmt.Sprint([]interface{}{float64(oh.MailboxStoredMax), float64(k), float64(oh.MailboxStoredClassesMax), mbox,
			mbox, ringTag, float64(oh.RingReserveDoorDeposits), float64(k), float64(oh.RingReserveDoorClasses)})
	}
	if oh.RingReserveDoorClasses*2 > oh.RingRoomReserveClasses || oh.RingReserveDoorDeposits*2 > oh.RingRoomReserveDeposits {
		t.Fatalf("a door's share must leave the reserve to others: %d/%d of %d/%d", oh.RingReserveDoorDeposits,
			oh.RingReserveDoorClasses, oh.RingRoomReserveDeposits, oh.RingRoomReserveClasses)
	}
	// MUTATION: one door's share as large as its hourly ring budget — it fills the reserve alone.
	if hourly := (oh.RingsPerDoorPerHour + oh.RingEndsPerDoorPerHour) * oh.RingReserveMaxClasses; oh.RingReserveDoorClasses >= hourly ||
		oh.RingReserveDoorClasses >= oh.RingRoomReserveClasses {
		t.Fatalf("the share (%d classes) is below one door's hour (%d) and the reserve (%d)", oh.RingReserveDoorClasses,
			hourly, oh.RingRoomReserveClasses)
	}
	for _, c := range []struct {
		name string
		s    scene
		b    string
	}{
		{"start", ringScene(1, 0, 1), ringBody("start", nil)},
		{"end", ringEndScene(1, 0, 1), ringBody("end", nil)},
	} {
		if out := run(t, c.s, c.b); out != accepted {
			t.Fatalf("%s: landed: %s", c.name, out)
		}
		ops := oh.CommitWith(t, "INSERT INTO deposits", "INSERT INTO mailbox_door_stored")
		ins := ops[1]
		// MUTATION: the share not held in the commit — rings racing the read take it all.
		if !strings.HasSuffix(strings.TrimSpace(ins.SQL), strings.TrimSpace(ringShareCond)) ||
			fmt.Sprint(ins.Args[len(ins.Args)-9:]) != shareArgs(1) {
			t.Fatalf("%s: the commit holds the door's share: %v", c.name, ins.Args[len(ins.Args)-9:])
		}
		// MUTATION: a ring charged to the door's own counter — the share counts every deposit.
		charge := oh.ArgsOf(ops, "INSERT INTO mailbox_door_stored")
		if !strings.Contains(charge, mbox+" "+ringTag) || strings.Contains(charge, doorTag) {
			t.Fatalf("%s: a ring is charged to the door's ring counter: %s", c.name, charge)
		}
		// Its refund maps back to that counter, so the ack and the prune lower it.
		if ins.Args[6] != oh.DepositRefund(key, mbox, depID, ringTag) {
			t.Fatalf("%s: the refund names the ring counter: %v", c.name, ins.Args[6])
		}
		// MUTATION: the share in the commit alone — the gate passes and the commit names nothing.
		gate := strings.Join(oh.Host.TxOps, " ")
		if !strings.Contains(gate, "AS share_full") {
			t.Fatalf("%s: the gate reads the share: %s", c.name, gate)
		}
	}
	// A plain deposit is charged to the door's own counter and never asked the share.
	if out := run(t, openContact(), body(nil)); out != accepted {
		t.Fatalf("plain: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO deposits", "INSERT INTO mailbox_door_stored")
	if charge := oh.ArgsOf(ops, "INSERT INTO mailbox_door_stored"); !strings.Contains(charge, mbox+" "+doorTag) {
		t.Fatalf("a plain deposit is charged to the door's counter: %s", charge)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, " "), "share_full") {
		t.Fatalf("a plain deposit is not asked the rings' share")
	}
	// A spent share is MAILBOX_FULL, the one name, and nothing is written.
	// MUTATION: the share named apart — a sender learns its door is the one that rang too much.
	for _, c := range []struct {
		s scene
		b string
	}{{ringScene(1, 0, 1), ringBody("start", nil)}, {ringEndScene(1, 0, 1), ringBody("end", nil)}} {
		c.s.ringShareFull = 1
		if out := run(t, c.s, c.b); !strings.Contains(out, `"code":"MAILBOX_FULL"`) || !oh.WroteNothing() {
			t.Fatalf("a spent share: %s", out)
		}
	}
}
