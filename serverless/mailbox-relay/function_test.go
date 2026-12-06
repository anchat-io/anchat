//go:build !wasip1

// A relayed call frame: judged like a deposit at the
// door, through a contact's door only, into the door's account's mailbox, of
// size class 1, within the mailbox's hourly count — then published on the owner's mailbox topic
// and stored nowhere, the answer the same whether anyone listened or not.
package main

import (
	"encoding/base64"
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
	relayID = strings.Repeat("e", 32)
	clock   = time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC).UnixMilli()
	nowMin  = clock / 60000
)

func blob() string { return blobOf(1) }

func blobOf(k int) string {
	b := make([]byte, k*oh.DepositClassBytes)
	b[0], b[1] = oh.DepositWireVersion, 1
	return base64.StdEncoding.EncodeToString(b)
}

func body(extra map[string]interface{}) string {
	m := map[string]interface{}{"mailbox_id": mbox, "relay_id": relayID, "blob": blob(),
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

func doorRow(kind string) string {
	return fmt.Sprintf(`{"user_id":"user-r","kind":"%s","cap_id":"%s","expires_min":%d,"revoked_min":null}`, kind, capID, nowMin+100)
}

// script answers the gate's read (the door, the mailbox's owner, the door's
// ring flag: raised) and the counter's commit (`spent` rows: 1 counted, 0 over
// the hour).
func script(doorJSON, owner string, spent int) { scriptRings(doorJSON, owner, spent, 1) }

func scriptRings(doorJSON, owner string, spent, rings int) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	rows := func(js string) string {
		if js == "" {
			return `{"rows":[]}`
		}
		return `{"rows":[` + js + `]}`
	}
	ownerJSON := ""
	if owner != "" {
		ownerJSON = `{"user_id":"` + owner + `"}`
	}
	ringsJSON := ""
	if doorJSON != "" {
		ringsJSON = fmt.Sprintf(`{"rings":%d}`, rings)
	}
	oh.Host.BatchResults = []string{`{"results":[` + rows(doorJSON) + `,` + rows(ownerJSON) + `,` + rows(ringsJSON) + `]}`}
	oh.Host.TxResults = []string{fmt.Sprintf(`{"committed":true,"results":[{"rows_affected":%d}]}`, spent)}
}

func run(t *testing.T, b string) string {
	t.Helper()
	out := oh.RunMain(t, main, b)
	for _, l := range oh.Host.Logs {
		// MUTATION: an id or the blob in a log line — a door beside a mailbox
		// links a pair.
		for _, id := range []string{mbox, door, capID, relayID, blob()[:24]} {
			if strings.Contains(l, id) {
				t.Fatalf("an id in the log: %q", l)
			}
		}
	}
	return out
}

func TestRelay_aFrameThroughAContactDoorIsPublishedToTheOwnerAndStoredNowhere(t *testing.T) {
	script(doorRow("contact"), "user-r", 1)
	out := run(t, body(nil))
	if out != `{"ok":true,"result":{"relayed":true}}` {
		t.Fatalf("relayed, and nothing more: %s", out)
	}
	if len(oh.Host.Publishes) != 1 || oh.Host.Publishes[0].Topic != oh.MailboxWakeTopic("user-r") {
		t.Fatalf("one publish, on the owner's mailbox topic: %v", oh.Host.Publishes)
	}
	data := oh.Host.Publishes[0].Data
	// MUTATION: the blob or the mailbox left out — the device cannot tell the
	// frame is its own, or has nothing to open.
	if !strings.Contains(data, `"type":"relay"`) || !strings.Contains(data, `"mailbox_id":"`+mbox+`"`) ||
		!strings.Contains(data, blob()) {
		t.Fatalf("a relay wake naming the mailbox and carrying the blob: %s", data)
	}
	// MUTATION: the frame stored (a deposit), or a stamp per door or per frame
	// — a call's every frame, or its door, at rest.
	ops := oh.CommitWith(t, "UPDATE mailbox_seq")
	if len(oh.Host.TxOps) != 2 || len(ops) != 1 || ops[0].SQL != oh.RelayCountSQL || strings.Contains(fmt.Sprint(ops), door) {
		t.Fatalf("the mailbox's one counter and nothing else: %v", oh.Host.TxOps)
	}
}

func TestRelay_onlyOnADoorSocket(t *testing.T) {
	script(doorRow("contact"), "user-r", 1)
	out := run(t, body(map[string]interface{}{"__cap": nil}))
	if !strings.Contains(out, `"code":"DEPOSIT_NEEDS_CAP_SOCKET"`) || len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("refused before any read: %s", out)
	}
}

func TestRelay_shapesAndFraming(t *testing.T) {
	for name, c := range map[string]struct {
		extra map[string]interface{}
		want  string
	}{
		"mailbox id": {map[string]interface{}{"mailbox_id": "M"}, `"reason":"mailbox_id"`},
		"relay id":   {map[string]interface{}{"relay_id": "x"}, `"reason":"relay_id"`},
		"size":       {map[string]interface{}{"blob": base64.StdEncoding.EncodeToString(make([]byte, 100))}, `"reason":"size"`},
		// MUTATION: a larger class relayed — a frame the size of a file, unstored.
		"class 2": {map[string]interface{}{"blob": blobOf(2)}, `"reason":"relay_size_class"`},
	} {
		script(doorRow("contact"), "user-r", 1)
		if out := run(t, body(c.extra)); !strings.Contains(out, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: %s", name, out)
		}
	}
}

func TestRelay_theDoorTheKindAndTheMailbox(t *testing.T) {
	revoked := strings.Replace(doorRow("contact"), `"revoked_min":null`, `"revoked_min":5`, 1)
	for name, c := range map[string]struct {
		door, owner, want string
	}{
		"no door":            {"", "user-r", "DOOR_CLOSED"},
		"a closed door":      {revoked, "user-r", "DOOR_CLOSED"},
		"another capability": {strings.Replace(doorRow("contact"), capID, strings.Repeat("f", 32), 1), "user-r", "DOOR_CLOSED"},
		// MUTATION: an intro or a QR door relays — a stranger reaches a call's
		// devices with no contact between them.
		"an intro door":       {doorRow("intro"), "user-r", "RING_NEEDS_CONTACT"},
		"a QR door":           {doorRow("qr"), "user-r", "RING_NEEDS_CONTACT"},
		"another's mailbox":   {doorRow("contact"), "user-x", "MAILBOX_NOT_BEHIND_DOOR"},
		"a mailbox not there": {doorRow("contact"), "", "MAILBOX_NOT_BEHIND_DOOR"},
	} {
		script(c.door, c.owner, 1)
		out := run(t, body(nil))
		if !strings.Contains(out, `"code":"`+c.want+`"`) || strings.Contains(strings.Join(oh.Host.TxOps, ""), "relay_count") ||
			len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: %s, nothing charged or published: %s", name, c.want, out)
		}
	}
}

// Only a ring-able door relays: a door handed to a co-member,
// or to a person whose calls are blocked, is silent, and must not spend the
// mailbox's hourly relay counter of the contacts who may call.
func TestRelay_onlyARingableDoorRelays(t *testing.T) {
	scriptRings(doorRow("contact"), "user-r", 1, 0)
	out := run(t, body(nil))
	// MUTATION: the flag not read — a co-member exhausts the victim's relay hour.
	if !strings.Contains(out, `"code":"CALL_DECLINED_BY_RECIPIENT"`) ||
		strings.Contains(strings.Join(oh.Host.TxOps, ""), "relay_count") || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a silent door relays nothing and spends nothing: %s", out)
	}
}

// The mailbox's calls off stops a ring, never a frame: an answer to one's own
// call, or its end, must pass. The relay does not read it.
func TestRelay_readsNoCallsOff(t *testing.T) {
	script(doorRow("contact"), "user-r", 1)
	run(t, body(nil))
	for _, raw := range oh.Host.TxOps {
		// MUTATION: calls off read — turning calls off during a call strands its frames.
		if strings.Contains(raw, "rings_off") {
			t.Fatalf("no calls off read: %s", raw)
		}
	}
}

func TestRelay_theMailboxsHourlyCount(t *testing.T) {
	script(doorRow("contact"), "user-r", 0)
	out := run(t, body(nil))
	// MUTATION: no count — a door holder floods the device with frames.
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"relay_budget"`) ||
		!strings.Contains(out, `"retry_after":`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("over the mailbox's hour, wait for the next: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE mailbox_seq")
	hour := float64(clock / 3600000)
	if ops[0].Args[0] != hour || ops[0].Args[2] != mbox || ops[0].Args[4] != float64(oh.RelaysPerMailboxPerHour) {
		t.Fatalf("the mailbox's counter at this hour: %v", ops[0].Args)
	}
}

func TestRelay_aPublishThatDidNotGoOutIsRetryable(t *testing.T) {
	script(doorRow("contact"), "user-r", 1)
	oh.Host.PublishCount = oh.HostMaxPublishesPerInvocation // the host's next publish is refused
	out := run(t, body(nil))
	if !strings.Contains(out, `"SERVER_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("said, retryable: %s", out)
	}
}

func TestRelay_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-relay-ops.json", []oh.OpsVectorEntry{
		{Name: "door", Kind: "query", SQL: oh.DoorRowSQL},
		{Name: "mailbox owner", Kind: "query", SQL: mailboxOwnerSQL},
		{Name: "door rings", Kind: "query", SQL: doorRingsSQL},
		{Name: "relay count", Kind: "exec", SQL: oh.RelayCountSQL},
	})
}
