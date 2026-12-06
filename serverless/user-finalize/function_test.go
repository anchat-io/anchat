//go:build !wasip1

// user.finalize answers what happened, each case by name:
// a failed read or write is STORAGE_ERROR, never NOT_FOUND or a success that
// did not happen — the client mirrors `is_active = 1` on success.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finalizeBody = `{"user_id":"user-1"}`

func script(user string, exec string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"wallet_id":"w-1"}]`, user}
	if exec != "" {
		oh.Host.ExecuteResults = []string{exec}
	}
}

func TestFinalize_activatesAnUnfinishedAccount(t *testing.T) {
	script(`[{"is_active":0}]`, `{"rows_affected":1,"error":""}`)
	out := oh.RunMain(t, main, finalizeBody)
	if !strings.Contains(out, `"activated":true`) {
		t.Fatalf("want activated; got %s", out)
	}
	// MUTATION: the trial granted here — every scripted signup gets Premium.
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "subscriptions") {
			t.Fatalf("finalize grants no subscription; executed %s", e.Query)
		}
	}
}

func TestFinalize_aFailedWriteIsNotASuccess(t *testing.T) {
	script(`[{"is_active":0}]`, `{"rows_affected":0,"error":"disk"}`)
	out := oh.RunMain(t, main, finalizeBody)
	// MUTATION: the legacy DBExecute — the error swallowed, activated:true
	// answered, and the client believes a finished account the server refuses.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"activated":true`) {
		t.Fatalf("want STORAGE_ERROR; got %s", out)
	}
}

func TestFinalize_aFailedReadIsNotNoSuchUser(t *testing.T) {
	script(``, "")
	out := oh.RunMain(t, main, finalizeBody)
	// MUTATION: the read unchecked — a storage blip answers NOT_FOUND, final.
	if !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR; got %s", out)
	}
}

func TestFinalize_anActiveAccountIsANoOp(t *testing.T) {
	script(`[{"is_active":1}]`, "")
	out := oh.RunMain(t, main, finalizeBody)
	if !strings.Contains(out, `"activated":false`) {
		t.Fatalf("want activated:false; got %s", out)
	}
}

func TestFinalize_aStrangerLearnsNothingAboutTheId(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{`[]`, `[]`}
	out := oh.RunMain(t, main, finalizeBody)
	// MUTATION: the row read first — NOT_FOUND tells a stranger the id is free.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN before any read of the row; got %s", out)
	}
}

func TestFinalize_neverBringsBackAVanishedAccount(t *testing.T) {
	// The tombstone row reads as unfinished; the statement itself refuses it.
	script(`[{"is_active":0}]`, `{"rows_affected":0,"error":""}`)
	out := oh.RunMain(t, main, finalizeBody)
	if !strings.Contains(out, `"code":"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND; got %s", out)
	}
	// MUTATION: the guard dropped from the UPDATE — a vanished id reactivated.
	if len(oh.Host.Executes) != 1 || !strings.Contains(oh.Host.Executes[0].Query, "deleted_at IS NULL") {
		t.Fatalf("the activation must be guarded on deleted_at; executed %v", oh.Host.Executes)
	}
}
