//go:build !wasip1

package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The suspension gate.

func suspendedSocket(t *testing.T, suspended bool) {
	t.Helper()
	resetSocket()
	callerUserID, wallet, clientID = "user-s", "w-s", "c-s"
	oh.Host.Suspended = map[string]bool{"user-s": suspended}
	t.Cleanup(func() { callerUserID, wallet, clientID = "", "", "" })
}

func lastCode(t *testing.T) (string, bool, string) {
	t.Helper()
	f := lastFrame(t)
	e, _ := f["error"].(map[string]interface{})
	if e == nil {
		t.Fatalf("not an error frame: %v", f)
	}
	d, _ := e["details"].(map[string]interface{})
	reason, _ := d["reason"].(string)
	return e["code"].(string), e["retryable"] == true, reason
}

func TestSuspension_aGatedOpIsRefusedByNameNeverRetryable(t *testing.T) {
	for _, op := range []string{"message.create", "conversation.create-group", "participant.add",
		"username.set", "profile.publish", "space.start", "subscription.crypto-quote",
		"subscription.gift-redeem", "subscription.trial-claim", "store.begin", "attachment.upload-meta",
		"join-request.create", "an.op-nobody-decided"} {
		suspendedSocket(t, true)
		// MUTATION: the gate gone — a suspended account writes to a public group.
		if !suspensionRefused(inboundFrame{ID: "r", Kind: "rpc", Op: op}) {
			t.Fatalf("%s is refused", op)
		}
		code, retryable, reason := lastCode(t)
		if code != "ACCOUNT_SUSPENDED" || retryable || reason != "account_suspended" {
			t.Fatalf("%s: %s %v %s", op, code, retryable, reason)
		}
	}
}

func TestSuspension_anOpenOpCostsNoRead(t *testing.T) {
	suspendedSocket(t, true)
	// The client's own spelling of an op (receipt.cursor.update) is judged by the
	// function it runs, as every other spelling is.
	for _, op := range []string{"receipt.cursor.update", "receipt-cursor.update", "sync.deltas", "mailbox.pull", "account.vanish", "store.claim",
		"subscription.crypto-confirm", "call-cap.mint", "presence.set", "conversation.delete", "report.create",
		"door.mint", "intro.issue"} {
		// MUTATION: the open list asked after the read — every frame of a
		// suspended account pays a read, and a read that fails refuses a sync.
		if suspensionRefused(inboundFrame{ID: "o", Kind: "rpc", Op: op}) {
			t.Fatalf("%s passes the gate", op)
		}
	}
	if len(oh.Host.SuspensionReads) != 0 {
		t.Fatalf("no read for an open op: %v", oh.Host.SuspensionReads)
	}
}

func TestSuspension_notSuspendedPassesAndAFailedReadIsRetryable(t *testing.T) {
	suspendedSocket(t, false)
	if suspensionRefused(inboundFrame{ID: "m", Kind: "rpc", Op: "message.create"}) {
		t.Fatal("an account with no suspension passes")
	}
	if len(oh.Host.SuspensionReads) != 1 || oh.Host.SuspensionReads[0] != "user-s" {
		t.Fatalf("the socket's own account was asked: %v", oh.Host.SuspensionReads)
	}
	suspendedSocket(t, false)
	oh.Host.SuspensionReadFails = true
	// MUTATION: a failed read taken for "not suspended".
	if !suspensionRefused(inboundFrame{ID: "m", Kind: "rpc", Op: "message.create"}) {
		t.Fatal("a failed read refuses")
	}
	if code, retryable, _ := lastCode(t); code != "STORAGE_ERROR" || !retryable {
		t.Fatalf("STORAGE_ERROR, retryable: %s %v", code, retryable)
	}
}

func TestSuspension_noAccountNoGate(t *testing.T) {
	resetSocket()
	oh.Host.SuspensionReadFails = true
	if suspensionRefused(inboundFrame{ID: "m", Kind: "rpc", Op: "message.create"}) {
		t.Fatal("a socket with no account is not asked")
	}
}

func TestSuspension_leavingIsOpenRemovingAnotherIsNot(t *testing.T) {
	suspendedSocket(t, true)
	if suspensionRefused(inboundFrame{ID: "l", Kind: "rpc", Op: "participant.remove",
		Payload: []byte(`{"conversation_id":"g","target_user_id":"user-s"}`)}) {
		t.Fatal("leaving a group is open")
	}
	// MUTATION: participant.remove opened by name — a suspended admin removes members.
	if !suspensionRefused(inboundFrame{ID: "k", Kind: "rpc", Op: "participant.remove",
		Payload: []byte(`{"conversation_id":"g","target_user_id":"user-x"}`)}) {
		t.Fatal("removing another is refused")
	}
	if !suspensionRefused(inboundFrame{ID: "k", Kind: "rpc", Op: "participant.remove", Payload: []byte(`nope`)}) {
		t.Fatal("a payload that does not read is no leave")
	}
}

func TestSuspension_doorMintByKind(t *testing.T) {
	suspendedSocket(t, true)
	handleRPC(inboundFrame{Kind: "rpc", ID: "c", Op: "door.mint", Payload: []byte(`{"kind":"contact","count":32}`)})
	if len(oh.Host.CapabilityMints) != 32 {
		t.Fatalf("a contact door batch is minted: %d", len(oh.Host.CapabilityMints))
	}
	for _, kind := range []string{"intro", "qr"} {
		suspendedSocket(t, true)
		handleRPC(inboundFrame{Kind: "rpc", ID: "i", Op: "door.mint", Payload: []byte(`{"kind":"` + kind + `","count":1}`)})
		// MUTATION: door.mint open whole — a suspended account hands out new doors.
		if code, _, _ := lastCode(t); code != "ACCOUNT_SUSPENDED" || len(oh.Host.CapabilityMints) != 0 {
			t.Fatalf("%s door refused, nothing minted: %s %d", kind, code, len(oh.Host.CapabilityMints))
		}
	}
	suspendedSocket(t, false)
	handleRPC(inboundFrame{Kind: "rpc", ID: "q", Op: "door.mint", Payload: []byte(`{"kind":"qr","count":1}`)})
	if len(oh.Host.CapabilityMints) != 1 {
		t.Fatal("not suspended, a QR door is minted")
	}
}

func TestSuspension_theGateRunsInServeFrameAfterTheDevice(t *testing.T) {
	suspendedSocket(t, true)
	oh.Host.BatchResults = []string{oh.BatchOf(oh.NoRows)}
	serveFrame(inboundFrame{Kind: "rpc", ID: "f", Op: "message.create", Payload: []byte(`{}`)})
	if code, _, _ := lastCode(t); code != "ACCOUNT_SUSPENDED" || len(oh.Host.AsyncInvokes)+len(oh.Host.Invokes) != 0 {
		t.Fatalf("refused before dispatch: %s", code)
	}
	// A subscription is never gated.
	suspendedSocket(t, true)
	oh.Host.SuspensionReadFails = true
	oh.Host.BatchResults = []string{oh.BatchOf(oh.NoRows)}
	serveFrame(inboundFrame{Kind: "subscribe", ID: "s", Topics: []string{"user/user-s/account"}})
	if len(oh.Host.SuspensionReads) != 0 {
		t.Fatal("a subscription asks nothing of the suspension")
	}
}

// Every op the router reaches is decided: open, judged by its payload, or
// refused. And every op the open list names reaches a function behind the
// router — a misspelled op is a function the suspended account is refused
// without anyone having decided it.
func TestSuspension_theOpenListNamesRealOps(t *testing.T) {
	behind := routerFunctions(t)
	src, err := os.ReadFile(filepath.Join("..", "oramahost", "suspension.go"))
	if err != nil {
		t.Fatal(err)
	}
	body := regexp.MustCompile(`(?s)func OpOpenToSuspended\(op string\) bool \{(.*?)\n\}`).FindSubmatch(src)
	if body == nil {
		t.Fatal("OpOpenToSuspended not found")
	}
	ops := regexp.MustCompile(`"([a-z0-9-]+)"`).FindAllSubmatch(body[1], -1)
	if len(ops) < 50 {
		t.Fatalf("the open list reads as %d ops", len(ops))
	}
	for _, m := range ops {
		op := string(m[1])
		if !oh.OpOpenToSuspended(op) {
			t.Fatalf("%s read from the source is not open", op)
		}
		if !behind[op] {
			t.Fatalf("%s names no function behind the router", op)
		}
	}
	for _, op := range []string{"door.mint", "participant.remove", "intro.issue"} {
		fn := opToHandlerName(op)
		if !oh.OpJudgedByPayloadWhenSuspended(fn) || oh.OpOpenToSuspended(fn) || !behind[fn] {
			t.Fatalf("%s is judged by its payload alone", op)
		}
	}
	// The refusals decided (decisions 1, 5; the plan's list).
	for _, op := range []string{"subscription.crypto-quote", "subscription.gift-redeem", "subscription.trial-claim",
		"store.begin", "message.create", "message.edit", "reaction.add", "message.pin", "conversation.create-group",
		"participant.add", "join-request.create", "message-request.accept", "username.set", "profile.publish",
		"directory.publish", "conversation.update", "space.start", "space.join", "signaling.relay",
		"user-settings.rotate-stealth-code", "attachment.upload-meta", "archivekey.distribute", "archivekey.link", "group-state.publish"} {
		fn := opToHandlerName(op)
		if oh.OpOpenToSuspended(fn) || oh.OpJudgedByPayloadWhenSuspended(fn) || !behind[fn] {
			t.Fatalf("%s is refused to a suspended account", op)
		}
	}
}

// routerFunctions: every function whose function.yaml puts it behind the router.
func routerFunctions(t *testing.T) map[string]bool {
	t.Helper()
	dirs, err := os.ReadDir("..")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]bool{}
	for _, d := range dirs {
		yaml, err := os.ReadFile(filepath.Join("..", d.Name(), "function.yaml"))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(yaml), "\n") {
			if strings.HasPrefix(line, "invocable_by:") && strings.Contains(line, "rpc-router") {
				out[d.Name()] = true
			}
		}
	}
	return out
}
