//go:build !wasip1

// device.rename: the account renames only its own device, and a failed write
// answers with a named code, never the database's own words.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const rename = `{"device_id":"ios-phone","device_name":"Kitchen iPad"}`

func asFinishedCaller(execute string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.ExecuteResults = []string{execute}
}

func TestRename_matchesTheCallersOwnDevice(t *testing.T) {
	asFinishedCaller(`{"rows_affected":1}`)
	out := oh.RunMain(t, main, rename)
	if !strings.Contains(out, `"device_id":"ios-phone"`) {
		t.Fatalf("rename refused: %s", out)
	}
	if len(oh.Host.Executes) != 1 {
		t.Fatalf("one write; got %d", len(oh.Host.Executes))
	}
	ex := oh.Host.Executes[0]
	// The whole predicate and the exact args, not a substring (review b41-rest L1): an `OR`, or
	// the args reordered, would also let one account rename another's device.
	// MUTATION: the UPDATE keyed on device_id alone, `user_id = ? OR device_id = ?`, or the args
	// swapped — any account renames any device.
	if strings.Join(strings.Fields(ex.Query), " ") !=
		"UPDATE device_credentials SET device_name = ? WHERE user_id = ? AND device_id = ?" {
		t.Fatalf("the row is matched on the caller AND the device: %s", ex.Query)
	}
	if ex.Args != `["Kitchen iPad","user-1","ios-phone"]` {
		t.Fatalf("args are name, caller, device, in that order: %s", ex.Args)
	}
}

func TestRename_aFailedWriteKeepsTheDatabaseTextOutOfTheAnswer(t *testing.T) {
	const reason = "no such column: secret_column_name"
	asFinishedCaller(`{"rows_affected":0,"error":"` + reason + `"}`)
	out := oh.RunMain(t, main, rename)
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, "rename failed") {
		t.Fatalf("a failed write is a named STORAGE_ERROR: %s", out)
	}
	// MUTATION: oh.AckError("STORAGE_ERROR", err.Error(), …) puts the reason in the answer.
	if strings.Contains(out, "secret_column_name") {
		t.Fatalf("the answer carries the database's text: %s", out)
	}
	logged := false
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "secret_column_name") {
			logged = true
		}
	}
	if !logged {
		t.Fatalf("the detail is logged server-side: %v", oh.Host.Logs)
	}
}
