//go:build !wasip1

// One mailbox per device, made once.
package main

import (
	"encoding/base64"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	existing = strings.Repeat("a", 32)
	keyA     = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("A", 32)))
	keyB     = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("B", 32)))
)

// mailboxWith scripts a standing caller whose device has the mailbox
// `existing`, with the peek key `stored` ("" for none).
func mailboxWith(stored string) {
	oh.CallerOfDevice()
	key := "null"
	if stored != "" {
		key = `"` + stored + `"`
	}
	oh.Host.QueryResults = append(oh.Host.QueryResults,
		`{"rows":[{"mailbox_id":"`+existing+`","peek_pub":`+key+`}]}`)
}

func TestRegister_answersTheMailboxTheDeviceHasWithoutWriting(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[{"mailbox_id":"`+existing+`"}]}`)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a second mailbox made on a second call.
	if !strings.Contains(out, `"mailbox_id":"`+existing+`"`) || !oh.WroteNothing() {
		t.Fatalf("the existing mailbox, nothing written: %s %v", out, oh.Host.TxOps)
	}
	if got := oh.Host.Queries[len(oh.Host.Queries)-1].Args; got != `["user-1","ios-a"]` {
		t.Fatalf("the session's device, never the gateway's did: %s", got)
	}
}

func TestRegister_makesTheMailboxAndItsPositionInOneCommit(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.TxReadRows = map[string]string{"FROM mailboxes WHERE user_id": `[{"mailbox_id":"` + existing + `"}]`}
	out := oh.RunMain(t, main, `{}`)
	ops := oh.CommitWith(t, "INSERT INTO mailboxes", "INSERT INTO mailbox_seq")
	drawn, _ := ops[0].Args[0].(string)
	if !oh.IsHex32(drawn) || ops[0].Args[1] != "user-1" || ops[0].Args[2] != "ios-a" {
		t.Fatalf("a random id for the caller's device: %v", ops[0].Args)
	}
	// A new mailbox takes the account's calls-off from its siblings.
	// MUTATION: the default kept — a device added while calls are off rings.
	if !strings.Contains(ops[0].SQL, "COALESCE((SELECT MAX(rings_off) FROM mailboxes WHERE user_id = ?), 0)") ||
		len(ops[0].Args) != 6 || ops[0].Args[5] != "user-1" {
		t.Fatalf("calls off copied from the account's mailboxes: %s %v", ops[0].SQL, ops[0].Args)
	}
	// MUTATION: the drawn id answered when another call's commit won.
	if !strings.Contains(out, `"mailbox_id":"`+existing+`"`) {
		t.Fatalf("the id the commit reads back: %s", out)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, drawn) || strings.Contains(l, "ios-a") {
			t.Fatalf("no id in the log: %q", l)
		}
	}
}

func TestRegister_aDeviceThatDoesNotStandHasNoMailbox(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.BatchResults[1] = oh.RevokedDeviceStanding
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the standing unasked — a removed device registers a mailbox.
	if strings.Contains(out, `"ok":true`) || !oh.WroteNothing() {
		t.Fatalf("refused: %s", out)
	}

	oh.CallerOfDevice()
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]}]}`}
	out = oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"code":"DEVICE_SESSION_REQUIRED"`) {
		t.Fatalf("a session bound to no device: %s", out)
	}
}

func TestRegister_storesThePeekKeyWithTheMailboxItMakes(t *testing.T) {
	for body, want := range map[string]interface{}{
		`{"peek_pub":"` + keyA + `"}`: keyA,
		// A device with no extension names none: NULL, never an empty key.
		`{}`:                nil,
		`{"peek_pub":null}`: nil,
	} {
		oh.CallerOfDevice()
		oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
		oh.Host.TxResults = []string{oh.TxAuto}
		oh.Host.TxReadRows = map[string]string{"FROM mailboxes WHERE user_id": `[{"mailbox_id":"` + existing + `"}]`}
		out := oh.RunMain(t, main, body)
		ops := oh.CommitWith(t, "INSERT INTO mailboxes", "INSERT INTO mailbox_seq")
		// MUTATION: the key left out of the creation — the first push after
		// install finds a mailbox no extension can read.
		if !strings.Contains(out, `"mailbox_id":"`+existing+`"`) || len(ops[0].Args) != 6 || ops[0].Args[4] != want {
			t.Fatalf("%s: the key stored at creation: %s %v", body, out, ops[0].Args)
		}
		// MUTATION: DO NOTHING on the race — the call that lost is answered
		// with its key unstored; or the stored key overwritten by a call that
		// names none.
		if !strings.Contains(ops[0].SQL, "DO UPDATE SET peek_pub = COALESCE(excluded.peek_pub, mailboxes.peek_pub)") {
			t.Fatalf("a lost race stores the key it named and keeps the one it did not: %s", ops[0].SQL)
		}
	}
}

func TestRegister_aSecondCallReplacesAKeyThatDiffers_inACommit(t *testing.T) {
	for _, stored := range []string{"", keyB} {
		mailboxWith(stored)
		oh.Host.TxResults = []string{oh.TxAuto}
		out := oh.RunMain(t, main, `{"peek_pub":"`+keyA+`"}`)
		ops := oh.CommitWith(t, "UPDATE mailboxes SET peek_pub")
		// MUTATION: the key of an existing mailbox never written — a reinstall
		// mints a new key and every peek is refused for good. Or written to a
		// mailbox named by the request rather than the caller's own device.
		if !strings.Contains(out, `"mailbox_id":"`+existing+`"`) || len(ops) != 1 ||
			oh.ArgsOf(ops, "UPDATE mailboxes") != `[[`+keyA+` `+existing+` user-1 ios-a]]` {
			t.Fatalf("stored %q: the caller's device's mailbox takes the key: %s %v", stored, out, ops)
		}
	}
}

func TestRegister_aSecondCallKeepsTheStoredKey(t *testing.T) {
	for body, stored := range map[string]string{
		// MUTATION: a call that names no key clears it — a launch of a build
		// with no extension takes away the key the extension signs with.
		`{}`: keyA,
		// The same key again: nothing to write.
		`{"peek_pub":"` + keyA + `"}`: keyA,
	} {
		mailboxWith(stored)
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"mailbox_id":"`+existing+`"`) || !oh.WroteNothing() {
			t.Fatalf("%s: answered, nothing written: %s %v", body, out, oh.Host.TxOps)
		}
	}
}

func TestRegister_aKeyThatCouldNotBeWrittenIsNotAnsweredAsStored(t *testing.T) {
	mailboxWith(keyB)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, `{"peek_pub":"`+keyA+`"}`)
	// MUTATION: the write's count unread — the device believes its key is
	// registered and its extension is refused.
	if strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("retryable, not a success: %s", out)
	}
}

func TestRegister_aMalformedPeekKeyIsRefused(t *testing.T) {
	for name, key := range map[string]string{
		"empty":      "",
		"31 bytes":   base64.StdEncoding.EncodeToString([]byte(strings.Repeat("A", 31))),
		"33 bytes":   base64.StdEncoding.EncodeToString([]byte(strings.Repeat("A", 33))),
		"unpadded":   strings.TrimRight(keyA, "="),
		"not base64": "not a key!",
		// One spelling: Go's decoder passes over a line break.
		"line break": keyA[:8] + `\n` + keyA[8:],
	} {
		mailboxWith(keyB)
		out := oh.RunMain(t, main, `{"peek_pub":"`+key+`"}`)
		// MUTATION: a key stored unchecked — mailbox-peek finds a row it cannot
		// read, or two spellings of one key rewrite it at every launch.
		if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"peek_pub"`) ||
			!oh.WroteNothing() {
			t.Fatalf("%s: %s", name, out)
		}
	}
	oh.CallerOfDevice()
	if out := oh.RunMain(t, main, `{"peek_pub":7}`); !strings.Contains(out, `"code":"VALIDATION_FAILED"`) {
		t.Fatalf("a key that is not text: %s", out)
	}
}

func TestRegister_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-register-ops.json", []oh.OpsVectorEntry{
		{Name: "own mailbox", Kind: "query", SQL: ownMailboxKeySQL},
		{Name: "insert mailbox", Kind: "exec", SQL: insertMailboxSQL},
		{Name: "insert position", Kind: "exec", SQL: insertSeqSQL},
		{Name: "read back", Kind: "query", SQL: oh.OwnMailboxSQL},
		{Name: "set peek key", Kind: "exec", SQL: setPeekKeySQL},
	})
}
