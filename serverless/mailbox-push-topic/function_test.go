//go:build !wasip1

// mailbox.push-topic: the caller's own device's mailbox
// row takes its topics and tag; nothing else is named or touched.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alertID = strings.Repeat("a1", 32)
	voipID  = strings.Repeat("b2", 32)
	tag     = "0123456789abcdef"
)

const spent = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`

func TestPushTopic_namesTheDevicesOwnRow(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{spent, `{"committed":true,"results":[{"rows_affected":1}]}`}
	out := oh.RunMain(t, main, `{"alert":{"topic_id":"`+alertID+`","provider":"apns"},"voip":{"topic_id":"`+voipID+`"},"tag":"`+tag+`"}`)
	if out != `{"ok":true,"result":{}}` {
		t.Fatalf("answer: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE mailboxes SET push_topic_id")
	// MUTATION: the device filter dropped — every mailbox of the account (two
	// devices, one topic) gets this device's push address.
	if len(ops) != 1 || !strings.Contains(ops[0].SQL, "WHERE user_id = ? AND device_id = ?") ||
		oh.ArgsOf(ops, "SET push_topic_id") != `[[`+alertID+` apns `+voipID+` `+tag+` user-1 ios-a]]` {
		t.Fatalf("the device's own row: %v", ops)
	}
	// The budget is the account's own key.
	budget := oh.CommitWith(t, "INSERT INTO user_lookups")
	if !strings.Contains(oh.ArgsOf(budget, "INSERT INTO user_lookups"), oh.PushTopicBudgetKey("user-1")) {
		t.Fatalf("charged to the account: %v", budget)
	}
}

func TestPushTopic_anAndroidDeviceHasNoVoIPTopic(t *testing.T) {
	for _, provider := range []string{"fcm", "ntfy"} {
		oh.CallerOfDevice()
		oh.Host.TxResults = []string{spent, `{"committed":true,"results":[{"rows_affected":1}]}`}
		out := oh.RunMain(t, main, `{"alert":{"topic_id":"`+alertID+`","provider":"`+provider+`"},"voip":null,"tag":"`+tag+`"}`)
		if out != `{"ok":true,"result":{}}` {
			t.Fatalf("%s: %s", provider, out)
		}
		if got := oh.ArgsOf(oh.CommitWith(t, "SET push_topic_id"), "SET push_topic_id"); got != `[[`+alertID+` `+provider+`  `+tag+` user-1 ios-a]]` {
			t.Fatalf("%s: no voip topic: %s", provider, got)
		}
	}
}

func TestPushTopic_aDeviceWithNoMailboxIsToldSo(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{spent, `{"committed":true,"results":[{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, `{"alert":{"topic_id":"`+alertID+`","provider":"fcm"},"voip":null,"tag":"`+tag+`"}`)
	if !strings.Contains(out, `"code":"NOT_FOUND"`) || !strings.Contains(out, `"reason":"no_mailbox"`) {
		t.Fatalf("named: %s", out)
	}
}

func TestPushTopic_shapes(t *testing.T) {
	a := func(id, provider string) string {
		return `"alert":{"topic_id":"` + id + `","provider":"` + provider + `"}`
	}
	v := `"voip":{"topic_id":"` + voipID + `"}`
	tg := `"tag":"` + tag + `"`
	for body, reason := range map[string]string{
		`{` + v + `,` + tg + `}`:                                          "alert",
		`{` + a(alertID[:62], "fcm") + `,` + tg + `}`:                     "alert",
		`{` + a(strings.ToUpper(alertID), "fcm") + `,` + tg + `}`:         "alert",
		`{` + a(alertID, "apns_voip") + `,` + v + `,` + tg + `}`:          "alert",
		`{` + a(alertID, "") + `,` + tg + `}`:                             "alert",
		`{` + a(alertID, "apns") + `,` + tg + `}`:                         "voip",
		`{` + a(alertID, "apns") + `,"voip":{"topic_id":"x"},` + tg + `}`: "voip",
		`{` + a(alertID, "fcm") + `,` + v + `,` + tg + `}`:                "voip",
		`{` + a(alertID, "ntfy") + `,"tag":"0123"}`:                       "tag",
		`{` + a(alertID, "ntfy") + `,"tag":"0123456789ABCDEF"}`:           "tag",
		`{` + a(alertID, "ntfy") + `}`:                                    "tag",
	} {
		oh.CallerOfDevice()
		// MUTATION: a check dropped — a mailbox row with a malformed topic (the
		// push fails for ever) or an iPhone with no VoIP topic (never rung).
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"`+reason+`"`) || oh.Wrote() {
			t.Fatalf("%s: want %s, got %s", body, reason, out)
		}
	}
}

// A sign-out empties the device's own row, uncharged.
func TestPushTopic_aClearEmptiesTheDevicesOwnRowUncharged(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":1}]}`}
	out := oh.RunMain(t, main, `{"clear":true}`)
	if out != `{"ok":true,"result":{}}` {
		t.Fatalf("answer: %s", out)
	}
	ops := oh.CommitWith(t, "SET push_topic_id = ''")
	// MUTATION: the device filter dropped — a sign-out on one phone silences every device.
	if len(ops) != 1 || !strings.Contains(ops[0].SQL, "WHERE user_id = ? AND device_id = ?") ||
		oh.ArgsOf(ops, "SET push_topic_id = ''") != `[[user-1 ios-a]]` {
		t.Fatalf("the device's own row: %v", ops)
	}
	// MUTATION: charged — a spent budget refuses the sign-out's clear, and the phone stays
	// pushed for an account nobody is signed in to.
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "user_lookups") {
			t.Fatalf("a clear is charged: %s", raw)
		}
	}
}

func TestPushTopic_aClearNamesNothingElse(t *testing.T) {
	for _, body := range []string{
		`{"clear":false}`,
		`{"clear":true,"tag":"` + tag + `"}`,
		`{"clear":true,"alert":{"topic_id":"` + alertID + `","provider":"fcm"}}`,
		`{"clear":true,"voip":{"topic_id":"` + voipID + `"}}`,
	} {
		oh.CallerOfDevice()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"clear"`) || oh.Wrote() {
			t.Fatalf("%s: %s", body, out)
		}
	}
}

func TestPushTopic_aClearWithNoMailboxIsToldSo(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, `{"clear":true}`)
	if !strings.Contains(out, `"reason":"no_mailbox"`) {
		t.Fatalf("named: %s", out)
	}
}

func TestPushTopic_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-push-topic-ops.json", []oh.OpsVectorEntry{
		{Name: "set topic", Kind: "exec", SQL: setTopicSQL},
		{Name: "clear topic", Kind: "exec", SQL: clearTopicSQL},
	})
}
