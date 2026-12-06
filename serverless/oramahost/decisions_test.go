//go:build !wasip1

// A decision is judged by what its device knew. The guard's
// and the record's SQL is EXECUTED by the functions' *-sql specs; this holds
// what the builder itself decides: what it refuses before any SQL, and the
// order a refusal tells two facts in.
package oramahost

import (
	"strings"
	"testing"
)

func TestDecide_withoutABaseIsRefusedByName(t *testing.T) {
	ResetHost()
	var ok bool
	ack := RunMain(t, func() { _, ok = Decide("user-1", "user/user-1/feed", "mute", "c1", nil, nil) }, "")

	// MUTATION: an absent base taken as 0 — a write that cannot say what it
	// knew judged as one that knew nothing.
	if ok || !strings.Contains(ack, "base_seq_required") || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("a decision without base_seq is refused for good, got %s", ack)
	}
}

func TestDecide_fromASessionBoundToNoDeviceIsRefused(t *testing.T) {
	ResetHost()
	Host.CallerDeviceID = ""
	base := uint64(3)
	var ok bool
	ack := RunMain(t, func() { _, ok = Decide("user-1", "user/user-1/feed", "mute", "c1", nil, &base) }, "")

	// MUTATION: "" taken as a device — every sessionless write one decider,
	// never held against itself.
	if ok || !strings.Contains(ack, "DEVICE_SESSION_REQUIRED") {
		t.Fatalf("a decision from a session bound to no device is refused, got %s", ack)
	}
}

func TestDecide_isTheSessionsDeviceAndAValueWithOneField(t *testing.T) {
	ResetHost()
	base := uint64(3)
	d, ok := Decide("user-1", "user/user-1/feed", "mute", "c1", nil, &base)
	if !ok {
		t.Fatal("a decision with a base and a device opens")
	}
	if d.fieldsJSON() != `[""]` || d.device != TestSessionDeviceID || d.user != "user-1" || d.Base != 3 {
		t.Fatalf("the decider is the account and the session's device, one field ''; got %+v", d)
	}
	if got := d.Guard(); !strings.HasPrefix(got.SQL, "NOT EXISTS") || len(got.Args) != 7 {
		t.Fatalf("the guard is: no other decider above the base; got %v", got)
	}
}

func TestDecision_refusalOrTellsTheWritesOwnFactFirst(t *testing.T) {
	ResetHost()
	base := uint64(3)
	d, _ := Decide("user-1", "conversation/c1", "message-edit", "m1", nil, &base)
	other := Cond{SQL: `EXISTS (SELECT 1 FROM messages WHERE message_id = ?)`, Args: []interface{}{"m1"}}

	a := d.RefusalOr(other, Refused("CONFLICT", "message_deleted"))

	// MUTATION: the branches swapped — a deleted message told as a stale edit.
	then := strings.Index(a.sql, "THEN")
	if !strings.HasPrefix(a.sql, "CASE WHEN ("+other.SQL+") THEN") || !strings.Contains(a.sql[then:], "'stale_write'") ||
		!strings.Contains(a.sql, "ELSE ?") {
		t.Fatalf("stale only where the write's own guard held, its own refusal otherwise; got %s", a.sql)
	}
	if last, _ := a.args[len(a.args)-1].(string); !strings.Contains(last, "message_deleted") {
		t.Fatalf("the write's own refusal is the ELSE's argument, got %v", a.args)
	}
}

// A write guarded Within(other) whose
// device may have laid its own value over the newer event sends the value back
// with its stale refusal — and with that refusal only.
func TestDecision_refusalOrRestoringSendsTheValueBackWithTheStaleRefusalOnly(t *testing.T) {
	ResetHost()
	base := uint64(3)
	d, _ := Decide("user-1", "conversation/c1", "conversation", "", []string{"name"}, &base)
	other := Cond{SQL: `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ?)`, Args: []interface{}{"c1"}}
	r := Restore{Type: "conversation.updated", JSON: `json_object('name', c.name)`,
		From: `FROM conversations c WHERE c.conversation_id = ?`, Args: []interface{}{"c1"}}

	a := d.RefusalOrRestoring(other, Refused("TIER_GATE", "group_changed"), r)

	then, elseAt := strings.Index(a.sql, "THEN"), strings.LastIndex(a.sql, "ELSE ?")
	// MUTATION: the restore dropped (RefusalOr's NULL) — the device keeps the
	// value it laid over the newer event, refused, for good.
	stale := a.sql[then:elseAt]
	if !strings.Contains(stale, "(SELECT "+r.JSON+" "+r.From+")") || strings.Contains(stale, "json(NULL") {
		t.Fatalf("the stale branch carries the value as it stands; got %s", a.sql)
	}
	// MUTATION: the branches swapped — a moved tier gate told as a stale edit.
	if !strings.HasPrefix(a.sql, "CASE WHEN ("+other.SQL+") THEN") || !strings.Contains(stale, "'stale_write'") {
		t.Fatalf("stale only where the write's own guard held; got %s", a.sql)
	}
	// The args in the order the text names them: the guard's, the stale
	// refusal's with the restore's type and FROM args, the own refusal last.
	if a.args[0] != "c1" || a.args[len(a.args)-2] != "c1" || !containsArg(a.args, "conversation.updated") {
		t.Fatalf("the restore's args sit inside the stale branch; got %v", a.args)
	}
	if last, _ := a.args[len(a.args)-1].(string); !strings.Contains(last, "group_changed") {
		t.Fatalf("the write's own refusal is the ELSE's argument, got %v", a.args)
	}
	// RefusalOr is the same answer with nothing to restore.
	plain := d.RefusalOr(other, Refused("TIER_GATE", "group_changed"))
	if !strings.Contains(plain.sql, "json(NULL") || strings.Contains(plain.sql, r.From) {
		t.Fatalf("RefusalOr restores nothing; got %s", plain.sql)
	}
}

func containsArg(args []interface{}, want string) bool {
	for _, a := range args {
		if s, _ := a.(string); s == want {
			return true
		}
	}
	return false
}
