// wasm-db-harness runs AnChat's built function wasms the way the Orama engine
// does (wazero, command mode, the request on stdin) against ONE real SQLite
// database holding the server schema (db/schema.server.sql): every db_* host
// call is a real statement, so what a scripted life leaves at rest is what the
// namespace would hold.
//
// What it proves (no-pair-at-rest part 3):
// a scripted A↔B DM life — a request, its accept, messages both ways, an
// edit, a reaction, a receipt, a block — leaves NO row that names the pair.
// On the server a DM is deposits through doors into mailboxes, and account
// records: each row is one account's. The dump reads every table and fails on
// any row holding an identifier of A and one of B.
//
// The life also holds a PRIVATE GROUP of four accounts (A, C, D, E): it
// is created on the members' phones, so the server's part is what it always was
// — sealed deposits through pair doors, door revocations, account records — and
// the scan widens with it. The dump now fails on a row that holds identifiers of
// ANY two accounts, a row that holds the group's id or a door's readable token,
// and (after every step) on any row of the group tables: `conversations` or
// `conversation_participants` holding anything, any crypto_model but
// 'archive'. The server's own refusals are exercised too: the creator of a group
// answers PRIVATE_GROUP_NOT_ON_SERVER, and the schema's triggers abort a private
// conversation and a participant of a conversation that is not an archive.
//
// Usage: go run . -schema <db/schema.server.sql> -wasm <dir of <function>.wasm>
// Exit 0: the life ran and the dump names no pair. Exit 1: a step or the check
// failed, said by name.
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ncruces/go-sqlite3"
	_ "github.com/ncruces/go-sqlite3/embed"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

func fatalf(f string, a ...interface{}) {
	fmt.Fprintf(os.Stderr, "wasm-db-harness: "+f+"\n", a...)
	os.Exit(1)
}

// functionsUsed are the functions the scripted life invokes.
var functionsUsed = []string{
	"mailbox-register", "door-mint", "mailbox-deposit", "mailbox-pull",
	"mailbox-ack", "account-record-put", "door-revoke", "mailbox-peek", "mailbox-push-handler",
	"conversation-create-group",
}

type harness struct {
	db       *sqlite3.Conn
	a, b     ids
	accounts []ids           // every account the life made: a row naming two of them is a pair
	singles  ids             // what no row may hold at all: the group's id, a door's readable token
	pairs    map[string]bool // every pair a dump found, by its row
	tables   int
	ctx      context.Context
	rt       wazero.Runtime
	h        *host
	compiled map[string]wazero.CompiledModule
	n        int
	unknown  map[string]int // host calls answered with zeros, by name
}

type ack struct {
	Ok     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  struct {
		Code    string          `json:"code"`
		Message string          `json:"message"`
		Details json.RawMessage `json:"details"`
	} `json:"error"`
}

// invoke runs `fn` once as `who`, with `body` on stdin, and decodes its ack.
func (x *harness) invoke(fn string, who caller, body interface{}) ack {
	x.h.who = who
	x.n++
	raw, _ := json.Marshal(body)
	var out, errOut bytes.Buffer
	cfg := wazero.NewModuleConfig().
		WithName(fmt.Sprintf("%s-%d", fn, x.n)).
		WithStdin(bytes.NewReader(raw)).WithStdout(&out).WithStderr(&errOut).
		WithArgs(fn).WithSysWalltime().WithSysNanotime().WithRandSource(rand.Reader).
		WithStartFunctions("_start")
	_, err := x.rt.InstantiateModule(x.ctx, x.compiled[fn], cfg)
	if ee, ok := err.(interface{ ExitCode() uint32 }); ok && ee.ExitCode() == 0 {
		err = nil
	}
	if err != nil {
		fatalf("%s did not run: %v\nstdout: %s\nstderr: %s\nlogs: %v", fn, err, out.String(), errOut.String(), x.h.logs)
	}
	var a ack
	if err := json.Unmarshal(out.Bytes(), &a); err != nil {
		fatalf("%s: stdout is not an ack: %q", fn, out.String())
	}
	return a
}

// must is invoke for a step that has to succeed.
func (x *harness) must(step, fn string, who caller, body interface{}) json.RawMessage {
	a := x.invoke(fn, who, body)
	if !a.Ok {
		fatalf("step %q (%s) refused: %s %s %s\nlogs: %v", step, fn, a.Error.Code, a.Error.Message, string(a.Error.Details), x.h.logs)
	}
	// The whole database after EVERY step, not only at the end: an
	// acknowledgement deletes deposits, and what a step left for a moment is
	// at rest all the same.
	found, tables := dumpAll(x.db, x.accounts, x.singles)
	x.tables = tables
	for _, p := range found {
		x.pairs[step+" → "+p] = true
	}
	for _, p := range groupRowsAtRest(x.db) {
		x.pairs[step+" → "+p] = true
	}
	for _, p := range groupLogRowsNameNobody(x.db, x.accounts, x.singles) {
		x.pairs[step+" → "+p] = true
	}
	return a.Result
}

func hex32() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		fatalf("rand: %v", err)
	}
	return hex.EncodeToString(b)
}

func main() {
	schemaPath := flag.String("schema", "", "db/schema.server.sql")
	wasmDir := flag.String("wasm", "", "directory holding <function>.wasm for each function the life uses")
	seedPath := flag.String("seed", "", "SQL that makes A and B finished accounts with standing devices")
	flag.Parse()

	db, err := sqlite3.Open("file:harness?mode=memory")
	if err != nil {
		fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	for _, p := range []string{*schemaPath, *seedPath} {
		sql, err := os.ReadFile(p)
		if err != nil {
			fatalf("%v", err)
		}
		if err := db.Exec(string(sql)); err != nil {
			fatalf("load %s: %v", p, err)
		}
	}

	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	wasi_snapshot_preview1.MustInstantiate(ctx, rt)
	x := &harness{ctx: ctx, rt: rt, compiled: map[string]wazero.CompiledModule{}, unknown: map[string]int{},
		db: db, a: aliceIDs(), b: bobIDs(), pairs: map[string]bool{}, singles: ids{},
		h: &host{db: db, cache: map[string]string{}, counters: map[string]uint64{}}}
	x.accounts = []ids{x.a, x.b}
	detectorHolds(db, x.a, x.b)

	// One "orama" host module answers every function: the union of their imports.
	answered := x.h.functions()
	type sig struct{ params, results []api.ValueType }
	imports := map[string]sig{}
	for _, fn := range functionsUsed {
		code, err := os.ReadFile(filepath.Join(*wasmDir, fn+".wasm"))
		if err != nil {
			fatalf("%v", err)
		}
		c, err := rt.CompileModule(ctx, code)
		if err != nil {
			fatalf("compile %s: %v", fn, err)
		}
		x.compiled[fn] = c
		for _, f := range c.ImportedFunctions() {
			mod, name, _ := f.Import()
			if mod == "orama" {
				imports[name] = sig{f.ParamTypes(), f.ResultTypes()}
			}
		}
	}
	b := rt.NewHostModuleBuilder("orama")
	for name, s := range imports {
		name := name
		fn, ok := answered[name]
		if !ok {
			fn = func(ctx context.Context, m api.Module, st []uint64) {
				x.unknown[name]++
				for i := range st {
					st[i] = 0
				}
			}
		}
		b.NewFunctionBuilder().WithGoModuleFunction(fn, s.params, s.results).Export(name)
	}
	if _, err := b.Instantiate(ctx); err != nil {
		fatalf("host module: %v", err)
	}

	deposits := life(x)
	names := make([]string, 0, len(x.unknown))
	for n := range x.unknown {
		names = append(names, n)
	}
	sort.Strings(names)
	fmt.Printf("wasm-db-harness: %d invocations; host calls answered with nothing: %v\n", x.n, names)
	if len(x.pairs) > 0 {
		rows := make([]string, 0, len(x.pairs))
		for p := range x.pairs {
			rows = append(rows, p)
		}
		sort.Strings(rows)
		for _, p := range rows {
			fmt.Println("PAIR  " + p)
		}
		fmt.Printf("wasm-db-harness: %d row(s) name the pair\n", len(rows))
		os.Exit(1)
	}
	fmt.Printf("wasm-db-harness: ok — %d deposits landed, %d tables read after each of %d steps, no row named the pair\n",
		deposits, x.tables, x.n)
}

// ids is every identifier one account's life put on the server.
type ids map[string]bool

func aliceIDs() ids {
	return ids{userA: true, deviceA: true, "WalletAlice111": true, "did-alice": true}
}

func bobIDs() ids {
	return ids{userB: true, deviceB: true, "WalletBob2222": true, "did-bob": true}
}

const (
	userA   = "user-alice-0001"
	userB   = "user-bob-0002"
	deviceA = "dev-alice-1"
	deviceB = "dev-bob-1"
)

type door struct {
	ID, Cap, Token string
}

// mint plays the router's part of `door.mint`: it mints the capabilities
// (rpc-router doors.go) and hands them to door-mint as `__doors`.
func mint(x *harness, who caller, kind string, count int, own ids) []door {
	var doors []door
	var minted []map[string]interface{}
	for i := 0; i < count; i++ {
		d := door{ID: hex32(), Cap: hex32(), Token: "tok-" + hex32()}
		doors = append(doors, d)
		own[d.ID], own[d.Cap] = true, true
		x.singles[d.Token] = true // a door's token is a bearer secret: no row may hold it
		minted = append(minted, map[string]interface{}{"door_id": d.ID, "cap_id": d.Cap, "token": d.Token, "expires_at": 4102444800})
	}
	x.must("door.mint "+kind, "door-mint", who, map[string]interface{}{"kind": kind, "count": count, "__doors": minted})
	return doors
}

// depositClassBytes is generated (wiresizes_gen.go, from wireSizes.json).

// depositWireVersion is oramahost.DepositWireVersion (the harness is its own
// module, so it mirrors the figure: a drift refuses every deposit by name,
// DEPOSIT_MALFORMED version, on the first step).
const depositWireVersion = 2

// sealed is a deposit blob the server can check the framing of: version,
// suite, a size class. Its content is noise — the server never opens it.
func sealed(size int) string {
	blob := make([]byte, size)
	if _, err := rand.Read(blob); err != nil {
		fatalf("rand: %v", err)
	}
	blob[0], blob[1] = depositWireVersion, 1
	return base64.StdEncoding.EncodeToString(blob)
}

// life is the scripted A↔B DM life, at the server's edge; the deposits it made.
func life(x *harness) int {
	a, b := x.a, x.b
	alice := caller{wallet: "WalletAlice111", session: "did-alice"}
	bob := caller{wallet: "WalletBob2222", session: "did-bob"}

	// Each device registers its mailbox with the public half of a peek key (an
	// iPhone's notification extension signs mailbox-peek with the private half).
	peekPubA, peekKeyA, _ := ed25519.GenerateKey(rand.Reader)
	peekPubB, peekKeyB, _ := ed25519.GenerateKey(rand.Reader)
	mailbox := func(who caller, own ids, peekPub ed25519.PublicKey) string {
		var r struct {
			MailboxID string `json:"mailbox_id"`
		}
		_ = json.Unmarshal(x.must("mailbox.register", "mailbox-register", who, map[string]interface{}{
			"peek_pub": base64.StdEncoding.EncodeToString(peekPub),
		}), &r)
		own[r.MailboxID] = true
		return r.MailboxID
	}
	mboxA, mboxB := mailbox(alice, a, peekPubA), mailbox(bob, b, peekPubB)
	contactA := mint(x, alice, "contact", 32, a)
	contactB := mint(x, bob, "contact", 32, b)
	qrB := mint(x, bob, "qr", 1, b)[0]

	deposits := 0
	// deposit sends one sealed deposit through a door. `urgent` is the sender's
	// bit: true for what tells its person something (a message, a request, an
	// accept), false for everything else. The trigger an urgent deposit
	// published is returned, as the gateway would deliver it to
	// mailbox-push-handler ("" for a deposit that is not urgent).
	deposit := func(step string, through door, into string, urgent bool) string {
		before := len(x.h.published)
		id := hex32()
		x.must(step, "mailbox-deposit", caller{}, map[string]interface{}{
			"mailbox_id": into, "deposit_id": id, "blob": sealed(depositClassBytes), "urgent": urgent,
			"__cap": map[string]interface{}{"cap_id": through.Cap, "resource": "d1." + through.ID},
		})
		deposits++
		trigger := ""
		for _, p := range x.h.published[before:] {
			if p.topic == "mailbox:deposited" {
				if trigger != "" {
					fatalf("step %q published the push trigger twice", step)
				}
				trigger = `{"topic":` + asJSON(p.topic) + `,"data":` + p.data + `}`
			}
		}
		// MUTATION: a deposit that publishes its push trigger whatever its bit — a
		// receipt or a hand-over pushes the phone; or one that never does — a
		// message is never pushed.
		if urgent && trigger == "" {
			fatalf("step %q: an urgent deposit published no push trigger", step)
		}
		if !urgent && trigger != "" {
			fatalf("step %q: a deposit that is not urgent published a push trigger", step)
		}
		return trigger
	}
	cursor := map[string]int64{}
	acked := map[string]int64{}
	drain := func(who caller) {
		var page struct {
			Deposits []struct {
				Seq int64 `json:"seq"`
			} `json:"deposits"`
		}
		_ = json.Unmarshal(x.must("mailbox.pull", "mailbox-pull", who, map[string]interface{}{
			"after_seq": cursor[who.session], "limit": 64,
		}), &page)
		for _, d := range page.Deposits {
			if d.Seq > cursor[who.session] {
				cursor[who.session] = d.Seq
			}
		}
		if len(page.Deposits) == 0 {
			fatalf("%s pulled nothing: the deposits did not land", who.session)
		}
		// The window this pull took, nothing held (selective ack).
		x.must("mailbox.ack", "mailbox-ack", who, map[string]interface{}{
			"after_seq": acked[who.session], "through_seq": cursor[who.session],
			"held": []int64{}, "release": []int64{},
		})
		acked[who.session] = cursor[who.session]
	}

	// The request: A scans B's friend QR and deposits through it (kind 0x05,
	// with A's reply door inside the seal). It tells B's person something, so it
	// is urgent.
	reqTrigger := deposit("dm.request through B's QR door", qrB, mboxB, true)
	// B's notification extension reads what waits, signed by the mailbox's peek
	// key, before the app pulls: a peek only reads.
	peek(x, "mailbox.peek (the extension)", mboxB, peekKeyB, peekKeyA)
	// The push the urgent deposit triggered: every leg, the content-free wake,
	// and a trigger delivered twice pushes once.
	first := push(x, "push.deposit (first of the minute)", reqTrigger, mboxB)
	first.wantLegs(userB, true)
	// MUTATION: the claim not held to a position above the mark, or moved before
	// the budget reads it — a trigger delivered twice pushes twice (or never).
	if again := push(x, "push.deposit (the trigger delivered again)", reqTrigger, mboxB); again.skipped != "already_pushed" {
		fatalf("a trigger delivered twice must push once: %+v", again)
	}
	drain(bob)
	// The accept and the door hand-over, through A's reply door.
	deposit("dm.accept through A's door", contactA[0], mboxA, true)
	deposit("door.handover through A's door", contactA[0], mboxA, false)
	drain(alice)
	// Messages both ways, an edit, a reaction, a receipt: deposits, each the same to the server.
	// A message tells its person something (urgent); an edit, a reaction and a
	// receipt tell nothing (not urgent: they wake a connected device and push
	// nothing).
	var second string
	for i, step := range []string{"message", "message", "edit", "reaction"} {
		urgent := step == "message"
		t := deposit("A → B "+step, contactB[i%len(contactB)], mboxB, urgent)
		if i == 0 {
			second = t
		}
		deposit("B → A "+step, contactA[i%len(contactA)], mboxA, urgent)
	}
	deposit("B → A receipt", contactA[1], mboxA, false)
	// A second message in the same minute: the banner is quiet on iOS; when the
	// minute turned between the two, it rings again. Either way it is the rule
	// of the minute bucket in the database, read back.
	wasMinute := scalar(x.db, `SELECT audible_push_min FROM mailbox_seq WHERE mailbox_id = ?`, mboxB)
	rings := time.Now().Unix()/60 > wasMinute
	later := push(x, "push.deposit (the next message)", second, mboxB)
	later.wantLegs(userB, rings)
	// A mailbox's pushes are budgeted: synthetic triggers (the handler reads a
	// position, not the deposit table) take it to the cap, and the next is not
	// pushed but is still claimed.
	budgetRun(x, mboxB)
	drain(alice)
	drain(bob)
	// A blocks B: the block is A's own sealed record; the doors handed to B are revoked.
	x.must("account-record.put (block)", "account-record-put", alice, map[string]interface{}{
		"record_id": hex32(), "expected_version": 0, "blob": sealed(512),
	})
	x.must("door.revoke (the doors B held)", "door-revoke", alice, map[string]interface{}{
		"door_ids": []string{contactA[0].ID, contactA[1].ID},
	})
	privateGroupLife(x, alice, mboxA, contactA, deposit, drain)
	return deposits
}

// privateGroupLife is a private group of A (its admin), C, D and E, as the
// server sees it. Its members, roles and chain are on their phones; what
// reaches the server is deposits through pair doors, door revocations and one
// account record, each one account's. Create, invite three, accept, thirty
// messages, edits, a ban, a removal and a leave. Vanish is not played: the
// account-vanish function is not run by this harness (it reaches the storage
// network and a wallet reader), and its group part is the Go tests'.
func privateGroupLife(x *harness, alice caller, mboxA string, contactA []door,
	deposit func(step string, through door, into string, urgent bool) string,
	drain func(who caller)) {
	// The group's own id: it lives in sealed bodies and on phones. No row at rest
	// may hold it in the clear.
	gid := "grp-" + hex32()
	x.singles[gid] = true

	type member struct {
		name    string
		who     caller
		own     ids
		mailbox string
		doors   []door
	}
	newMember := func(name, user, wallet, session string) *member {
		own := ids{user: true, "dev-" + name: true, wallet: true, session: true}
		x.accounts = append(x.accounts, own)
		who := caller{wallet: wallet, session: session}
		peekPub, _, _ := ed25519.GenerateKey(rand.Reader)
		var r struct {
			MailboxID string `json:"mailbox_id"`
		}
		_ = json.Unmarshal(x.must("mailbox.register ("+name+")", "mailbox-register", who, map[string]interface{}{
			"peek_pub": base64.StdEncoding.EncodeToString(peekPub),
		}), &r)
		own[r.MailboxID] = true
		return &member{name: name, who: who, own: own, mailbox: r.MailboxID,
			doors: mint(x, who, "contact", 32, own)}
	}
	c := newMember("carol", "user-carol-0003", "WalletCarol3333", "did-carol")
	d := newMember("dave", "user-dave-0004", "WalletDave44444", "did-dave")
	e := newMember("erin", "user-erin-0005", "WalletErin55555", "did-erin")
	invitees := []*member{c, d, e}

	// The server's refusal: a private group is not made here, by name, and the
	// refusal writes nothing (the dump after the next step proves it).
	// MUTATION: the creator of a group making a private one again.
	if a := x.invoke("conversation-create-group", alice, map[string]interface{}{
		"conversation_id": gid, "name": "G", "creator_id": userA, "created_at": "2026-11-12T00:00:00.000Z",
		"is_public": 0, "genesis_link_blob": "x", "genesis_author_sig": "x",
	}); a.Ok || a.Error.Code != "PRIVATE_GROUP_NOT_ON_SERVER" {
		fatalf("a private group must be refused PRIVATE_GROUP_NOT_ON_SERVER: %+v", a)
	}
	// And the schema's own guarantee, under a statement that skipped the function.
	for name, sql := range map[string]string{
		"a private conversation": `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model)
		                            VALUES ('probe', 'GROUP', 'x', 't', 't', 'sender-keys')`,
		"a conversation with the column's default": `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
		                            VALUES ('probe', 'GROUP', 'x', 't', 't')`,
	} {
		err := x.db.Exec(sql)
		if err == nil || !strings.Contains(err.Error(), "PRIVATE_GROUP_NOT_ON_SERVER") {
			fatalf("the schema must refuse %s with PRIVATE_GROUP_NOT_ON_SERVER, got %v", name, err)
		}
	}
	// A participant of a conversation that is not an archive: the conversation
	// can only be made one by an UPDATE of an archive (the insert is refused),
	// which is the one way to set the trigger's condition up.
	if err := x.db.Exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model)
	                      VALUES ('probe', 'GROUP', 'x', 't', 't', 'archive');
	                      UPDATE conversations SET crypto_model = 'sender-keys' WHERE conversation_id = 'probe'`); err != nil {
		fatalf("probe setup: %v", err)
	}
	err := x.db.Exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
	                   VALUES ('probe:u', 'probe', 'u', 't')`)
	if err == nil || !strings.Contains(err.Error(), "PRIVATE_GROUP_NOT_ON_SERVER") {
		fatalf("the schema must refuse a participant of a private conversation, got %v", err)
	}
	if err := x.db.Exec(`DELETE FROM conversations WHERE conversation_id = 'probe'`); err != nil {
		fatalf("probe teardown: %v", err)
	}

	// Invite three: A deposits the invitation through each invitee's door (urgent).
	for _, m := range invitees {
		deposit("group.invite → "+m.name, m.doors[0], m.mailbox, true)
	}
	for _, m := range invitees {
		drain(m.who)
	}
	// Accept: each invitee deposits its signed link, with doors for the others,
	// to the inviter through a door A handed it; A relays the introductions.
	for i, m := range invitees {
		deposit("group.accept ← "+m.name, contactA[10+i], mboxA, true)
	}
	drain(alice)
	for i, m := range invitees {
		for j, o := range invitees {
			if i != j {
				deposit("group.introduce "+m.name+" → "+o.name, o.doors[1+i], o.mailbox, false)
			}
		}
	}
	for _, m := range invitees {
		drain(m.who)
	}

	// Thirty messages, edits and a reaction: each message is one deposit per
	// recipient member, through that member's own door, a minute bucket apart
	// from nobody's. A message tells its person something (urgent).
	all := []*member{{name: "alice", who: alice, mailbox: mboxA, doors: contactA}, c, d, e}
	sent := 0
	for round := 0; sent < 30; round++ {
		sender := all[round%len(all)]
		for _, to := range all {
			if to == sender {
				continue
			}
			deposit("group message "+sender.name+" → "+to.name, to.doors[2+(round%20)], to.mailbox, true)
		}
		sent++
	}
	for _, kind := range []string{"edit", "reaction", "receipt"} {
		for _, to := range []*member{all[0], c, d} {
			deposit("group "+kind+" → "+to.name, to.doors[25], to.mailbox, false)
		}
	}
	for _, m := range all {
		drain(m.who)
	}

	// Ban D, remove, leave: each is a signed link deposited to the members, and
	// every member revokes the pair door it handed the removed account. The
	// server sees the revocation of doors by id, and one account record.
	for _, m := range []*member{c, e} {
		deposit("group.state (ban "+d.name+") → "+m.name, m.doors[26], m.mailbox, false)
	}
	for _, m := range []*member{c, e} {
		x.must("door.revoke (the doors "+m.name+" handed "+d.name+")", "door-revoke", m.who, map[string]interface{}{
			"door_ids": []string{m.doors[3].ID, m.doors[4].ID},
		})
	}
	x.must("door.revoke (the doors alice handed "+d.name+")", "door-revoke", alice, map[string]interface{}{
		"door_ids": []string{contactA[5].ID, contactA[6].ID},
	})
	deposit("group.state (remove "+e.name+") → "+c.name, c.doors[27], c.mailbox, false)
	deposit("group.state (remove "+e.name+") → alice", contactA[20], mboxA, false)
	deposit("group.state (leave "+c.name+") → alice", contactA[21], mboxA, false)
	x.must("account-record.put (group-seen)", "account-record-put", c.who, map[string]interface{}{
		"record_id": hex32(), "expected_version": 0, "blob": sealed(512),
	})
	drain(alice)
	drain(c.who)
}

// detectorHolds proves the dump sees a pair before trusting it to find none:
// a row naming both, planted in a scratch table, must be named, and is gone after.
func detectorHolds(db *sqlite3.Conn, a, b ids) {
	if err := db.Exec(`CREATE TABLE harness_plant (x TEXT, y TEXT);
		INSERT INTO harness_plant VALUES ('` + userA + `', '` + deviceB + `')`); err != nil {
		fatalf("plant: %v", err)
	}
	found, _ := dumpPairs(db, a, b)
	seen := false
	for _, f := range found {
		seen = seen || strings.HasPrefix(f, "harness_plant:")
	}
	if !seen {
		fatalf("the dump did not see a planted pair: it cannot be trusted to find none")
	}
	// And a planted group id, and a planted third account beside the first.
	if err := db.Exec(`INSERT INTO harness_plant VALUES ('grp-planted', 'x'), ('` + userA + `', 'user-planted-3')`); err != nil {
		fatalf("plant: %v", err)
	}
	found, _ = dumpAll(db, []ids{a, b, {"user-planted-3": true}}, ids{"grp-planted": true})
	var sawGroup, sawThird bool
	for _, f := range found {
		sawGroup = sawGroup || strings.Contains(f, "harness_plant holds grp-planted")
		sawThird = sawThird || strings.HasPrefix(f, "harness_plant: "+userA+" | user-planted-3")
	}
	if !sawGroup || !sawThird {
		fatalf("the dump must see a planted group id and a pair that includes a third account")
	}
	if n := len(groupRowsAtRest(db)); n != 0 {
		fatalf("a fresh schema holds group rows at rest: %d", n)
	}
	// The log scan sees an account's id planted in an opaque log cell.
	if err := db.Exec(`INSERT INTO group_log_spent (token_hash, day) VALUES ('` + userA + `', 1)`); err != nil {
		fatalf("plant: %v", err)
	}
	if len(groupLogRowsNameNobody(db, []ids{a, b}, ids{})) == 0 {
		fatalf("the group-log scan did not see a planted account id: it cannot be trusted to find none")
	}
	if err := db.Exec(`DELETE FROM group_log_spent`); err != nil {
		fatalf("unplant: %v", err)
	}
	if err := db.Exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model)
	                    VALUES ('planted', 'GROUP', 'x', 't', 't', 'archive')`); err != nil {
		fatalf("plant: %v", err)
	}
	if n := len(groupRowsAtRest(db)); n == 0 {
		fatalf("the group-table check did not see a planted conversation: it cannot be trusted to find none")
	}
	if err := db.Exec(`DELETE FROM conversations WHERE conversation_id = 'planted'`); err != nil {
		fatalf("unplant: %v", err)
	}
	if err := db.Exec(`DROP TABLE harness_plant`); err != nil {
		fatalf("unplant: %v", err)
	}
}

// dumpPairs reads every row of every table and names each that holds an
// identifier of A beside one of B.
func dumpPairs(db *sqlite3.Conn, a, b ids) ([]string, int) {
	return dumpAll(db, []ids{a, b}, ids{})
}

// dumpAll reads every row of every table and names each that holds identifiers
// of two different accounts (a pair, or more), and each that holds anything in
// `singles` — what no row may hold at all: a private group's id, a door's
// readable token.
func dumpAll(db *sqlite3.Conn, accounts []ids, singles ids) ([]string, int) {
	st, _, err := db.Prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
	if err != nil {
		fatalf("%v", err)
	}
	var tables []string
	for st.Step() {
		tables = append(tables, st.ColumnText(0))
	}
	st.Close()
	var pairs []string
	for _, t := range tables {
		rs, _, err := db.Prepare(`SELECT * FROM "` + t + `"`)
		if err != nil {
			fatalf("read %s: %v", t, err)
		}
		for rs.Step() {
			held := make([]bool, len(accounts))
			single := ""
			var cells []string
			for c := 0; c < rs.ColumnCount(); c++ {
				v := rs.ColumnText(c)
				cells = append(cells, v)
				for i, own := range accounts {
					for id := range own {
						if strings.Contains(v, id) {
							held[i] = true
						}
					}
				}
				for id := range singles {
					if single == "" && strings.Contains(v, id) {
						single = id
					}
				}
			}
			n := 0
			for _, h := range held {
				if h {
					n++
				}
			}
			if n >= 2 {
				pairs = append(pairs, t+": "+strings.Join(cells, " | "))
			}
			if single != "" {
				pairs = append(pairs, t+" holds "+single+": "+strings.Join(cells, " | "))
			}
		}
		rs.Close()
	}
	return pairs, len(tables)
}

// groupRowsAtRest names what the group tables hold: nothing, in
// this life — a private group's members, roles, bans, rooms and chain are on
// phones, and a conversation row of any crypto model but the archive cannot
// exist. A finding per table that holds a row.
//
// The private group LOG's tables (migration 0222) are deliberately NOT
// here: a private group is an ordered log of opaque entries on the server, so
// they hold rows by design. What they must never hold is an identifier of
// anybody: groupLogRowsNameNobody scans every cell of them for any account,
// device or door id, after every step.
func groupRowsAtRest(db *sqlite3.Conn) []string {
	var out []string
	for _, q := range []struct{ name, sql string }{
		{"conversations (any row)", `SELECT COUNT(*) FROM conversations`},
		{"conversations (a model other than the archive)", `SELECT COUNT(*) FROM conversations WHERE crypto_model != 'archive'`},
		{"conversation_participants (any row)", `SELECT COUNT(*) FROM conversation_participants`},
		{"group_state_links (any row)", `SELECT COUNT(*) FROM group_state_links`},
		{"group_rooms (any row)", `SELECT COUNT(*) FROM group_rooms`},
		{"group_bans (any row)", `SELECT COUNT(*) FROM group_bans`},
	} {
		if n := scalar(db, q.sql); n != 0 {
			out = append(out, fmt.Sprintf("%s: %d row(s) at rest in a life whose groups are private", q.name, n))
		}
	}
	return out
}

// groupLogAnonymousTables are the group log's tables that name nobody (design
// "no column names an account, a device, a conversation id, a door id or
// a kind"). Three log tables are bound to an account by design and are left to
// the pair scan: group_log_issued (the daily token count per account and
// device), group_index_pins and group_index_puts (the group index is
// pinned to its account).
var groupLogAnonymousTables = []string{
	"group_logs", "group_log_entries", "group_log_tokens", "group_log_slots", "group_log_slots_prev",
	"group_log_boxes", "group_log_spent", "group_log_counters", "group_log_replay", "group_index",
}

// groupLogRowsNameNobody names every row of the anonymous log tables that holds
// an identifier of any account (its user, device, mailbox, door ids) or
// anything in `singles` (a group's id, a door's readable token).
func groupLogRowsNameNobody(db *sqlite3.Conn, accounts []ids, singles ids) []string {
	var out []string
	for _, t := range groupLogAnonymousTables {
		rs, _, err := db.Prepare(`SELECT * FROM "` + t + `"`)
		if err != nil {
			fatalf("read %s: %v", t, err)
		}
		for rs.Step() {
			for c := 0; c < rs.ColumnCount(); c++ {
				v := rs.ColumnText(c)
				for _, own := range append(append([]ids{}, accounts...), singles) {
					for id := range own {
						if id != "" && strings.Contains(v, id) {
							out = append(out, fmt.Sprintf("%s holds %s in %s", t, id, rs.ColumnName(c)))
						}
					}
				}
			}
		}
		rs.Close()
	}
	return out
}

// scalar is the one integer a query reads (0 for NULL or no row).
func scalar(db *sqlite3.Conn, sql string, args ...interface{}) int64 {
	st, _, err := db.Prepare(sql)
	if err != nil {
		fatalf("prepare %q: %v", sql, err)
	}
	defer st.Close()
	for i, a := range args {
		if err := st.BindText(i+1, a.(string)); err != nil {
			fatalf("bind: %v", err)
		}
	}
	if !st.Step() {
		return 0
	}
	return st.ColumnInt64(0)
}

// canonical is oramahost.CanonicalBytes: each field a 4-byte big-endian length
// then its bytes, an integer as its decimal text.
func canonical(fields ...interface{}) []byte {
	var out bytes.Buffer
	for _, f := range fields {
		var body []byte
		switch v := f.(type) {
		case string:
			body = []byte(v)
		case int64:
			body = []byte(strconv.FormatInt(v, 10))
		default:
			fatalf("canonical: unsupported %T", f)
		}
		var head [4]byte
		binary.BigEndian.PutUint32(head[:], uint32(len(body)))
		out.Write(head[:])
		out.Write(body)
	}
	return out.Bytes()
}

// peek plays an iPhone's notification extension: `mailbox-peek` signed by the
// mailbox's peek key, with no session. It must read what waits and change
// nothing but its own budget stamp; a signature of another key, and a request
// of a minute outside the window, are refused alike.
func peek(x *harness, step, mailbox string, key, other ed25519.PrivateKey) {
	signed := func(k ed25519.PrivateKey, atMin int64) map[string]interface{} {
		sig := ed25519.Sign(k, canonical("anchat-mailbox-peek-v1", mailbox, int64(0), atMin))
		return map[string]interface{}{"mailbox_id": mailbox, "after_seq": 0, "at_min": atMin,
			"sig": base64.StdEncoding.EncodeToString(sig)}
	}
	now := time.Now().Unix() / 60
	held := scalar(x.db, `SELECT COUNT(*) FROM deposits WHERE mailbox_id = ?`, mailbox)
	var page struct {
		Deposits []json.RawMessage `json:"deposits"`
	}
	if err := json.Unmarshal(x.must(step, "mailbox-peek", caller{}, signed(key, now)), &page); err != nil || len(page.Deposits) == 0 {
		fatalf("%s: the peek read nothing: %v %v", step, err, page)
	}
	// MUTATION: a peek that deletes what it read or moves a cursor — the app
	// finds nothing to pull when it next runs.
	if after := scalar(x.db, `SELECT COUNT(*) FROM deposits WHERE mailbox_id = ?`, mailbox); after != held {
		fatalf("%s: a peek changed the mailbox: %d deposits then %d", step, held, after)
	}
	for name, req := range map[string]map[string]interface{}{
		"another key's signature": signed(other, now),
		"a stale minute":          signed(key, now-60),
	} {
		// MUTATION: a peek that believes any signature or any minute — whoever
		// knows a mailbox id reads what waits in it.
		if a := x.invoke("mailbox-peek", caller{}, req); a.Ok || a.Error.Code != "AUTH_FORBIDDEN" {
			fatalf("%s: %s must be refused AUTH_FORBIDDEN: %+v", step, name, a)
		}
	}
}

// pushed is what one run of mailbox-push-handler did.
type pushed struct {
	legs    []pushLeg
	skipped string
}

// pushTrigger is the delivery of the push trigger for the deposit at `seq`, as
// mailbox-deposit publishes it and the gateway delivers it.
func pushTrigger(mailbox string, seq int64) string {
	wake := `{"topic":"mailbox:deposited","seq":` + strconv.FormatInt(seq, 10) +
		`,"type":"mailbox.deposited","ids":{"mailbox_id":"` + mailbox + `"},"server_timestamp":0}`
	return `{"topic":"mailbox:deposited","data":{"kind":"event","topic":"mailbox:deposited","data":` + wake + `}}`
}

// push runs mailbox-push-handler on a trigger. It is the platform's trigger
// call: no session, no caller.
func push(x *harness, step, trigger, mailbox string) pushed {
	before := len(x.h.pushLegs)
	var res struct {
		Skipped string `json:"skipped"`
	}
	raw := x.must(step, "mailbox-push-handler", caller{}, json.RawMessage(trigger))
	if err := json.Unmarshal(raw, &res); err != nil {
		fatalf("%s: the answer is not an object: %s", step, raw)
	}
	return pushed{legs: x.h.pushLegs[before:], skipped: res.Skipped}
}

// wantLegs holds a pushed deposit to what it must be: the three legs, to the
// recipient, the same content-free wake each, and the sound on the iOS leg
// only while `audible`; the Android legs are never told to be quiet.
func (p pushed) wantLegs(user string, audible bool) {
	if p.skipped != "" || len(p.legs) != 3 {
		fatalf("a deposit push is three legs, got %d (skipped %q)", len(p.legs), p.skipped)
	}
	for _, l := range p.legs {
		if l.user != user || !strings.Contains(strings.ReplaceAll(l.message, `\"`, `"`), `"type":"deposit"`) {
			fatalf("a deposit wake to %s: %+v", user, l)
		}
		if strings.Contains(strings.ReplaceAll(l.message, `\"`, `"`), `"silent":true`) {
			fatalf("only the iOS leg may be quiet: %s", l.message)
		}
		// MUTATION: the sound ignoring the audible mark — every message of a
		// burst rings an iPhone; or the quiet taken by the Android legs — the
		// `silent` of their wake is true.
		if strings.Contains(l.message, `"target_provider":"apns"`) &&
			strings.Contains(l.message, `"sound":"default"`) != audible {
			fatalf("the iOS leg's sound is %v, want %v: %s", !audible, audible, l.message)
		}
	}
}

// Mirrors oramahost.MailboxPushesPerHour: a drift between this and the
// function fails the harness, which is what it is for.
const pushesPerHour = 60

// budgetRun takes a mailbox's pushes to the hourly cap and one past it: the
// last is not pushed, and its position is claimed all the same.
func budgetRun(x *harness, mailbox string) {
	stamped := func() int64 {
		return scalar(x.db, `SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ?`, "dep:push:"+mailbox)
	}
	seq := int64(10000)
	for stamped() < pushesPerHour {
		seq++
		if p := push(x, "push.deposit (toward the budget)", pushTrigger(mailbox, seq), mailbox); p.skipped != "" || len(p.legs) != 3 {
			fatalf("under the cap a push must go: %+v", p)
		}
	}
	seq++
	over := pushTrigger(mailbox, seq)
	// MUTATION: no stamp, or a cap above the figure — a door holder's urgent
	// deposits push the phone without end.
	if p := push(x, "push.deposit (over the budget)", over, mailbox); p.skipped != "push_budget" || len(p.legs) != 0 {
		fatalf("over the cap no push goes: %+v", p)
	}
	if mark := scalar(x.db, `SELECT pushed_seq FROM mailbox_seq WHERE mailbox_id = ?`, mailbox); mark != seq {
		fatalf("an over-budget push still claims its position: mark %d, want %d", mark, seq)
	}
	if p := push(x, "push.deposit (over the budget, delivered again)", over, mailbox); p.skipped != "already_pushed" {
		fatalf("a redelivery of it pushes nothing: %+v", p)
	}
	if n := stamped(); n != pushesPerHour {
		fatalf("the budget holds %d stamps, want %d", n, pushesPerHour)
	}
}
