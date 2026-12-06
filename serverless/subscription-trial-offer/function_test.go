//go:build !wasip1

// subscription-trial-offer reads and sets the namespace's trial offer.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const held = `{"rows":[{"enabled":1,"tier":"PREMIUM","days":7,"one_per_device":1,"updated_at":"t"}]}`

// What the marks table answers a count with.
func marks(n string) string { return `{"rows":[{"n":` + n + `}]}` }

func TestOffer_readsWhatIsHeld_andWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{held, marks("3")}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"offer":{"days":7,"enabled":true,"one_per_device":true,"tier":"PREMIUM"`) || len(oh.Host.Executes) != 0 {
		t.Fatalf("want the offer held and nothing written, got %s", out)
	}
	// Absent is not zero: three marks are held and none was removed, both said.
	if !strings.Contains(out, `"devices_marked":3`) || !strings.Contains(out, `"devices_forgotten":0`) {
		t.Fatalf("want the marks held and none forgotten, got %s", out)
	}
}

func TestOffer_setsTheWholeOffer_thenAnswersWhatIsHeld(t *testing.T) {
	oh.ResetHost()
	oh.Host.RowsAffected = 1
	oh.Host.QueryResults = []string{`{"rows":[{"enabled":0,"tier":"VIP","days":14,"one_per_device":0,"updated_at":"t"}]}`, marks("0")}
	out := oh.RunMain(t, main, `{"set":{"enabled":false,"tier":"VIP","days":14,"one_per_device":false}}`)
	if !strings.Contains(out, `"enabled":false`) || !strings.Contains(out, `"tier":"VIP"`) ||
		!strings.Contains(out, `"one_per_device":false`) {
		t.Fatalf("want what is held after the set, got %s", out)
	}
	if len(oh.Host.Executes) != 1 || !strings.Contains(oh.Host.Executes[0].Query, "ON CONFLICT(id) DO UPDATE") ||
		!strings.Contains(oh.Host.Executes[0].Args, `0,"VIP",14,0`) || !strings.Contains(oh.Host.Executes[0].Query, "one_per_device = excluded.one_per_device") {
		t.Fatalf("one upsert of the whole offer: %+v", oh.Host.Executes)
	}
}

func TestOffer_anIncompleteOrOutOfRangeSetIsRefused(t *testing.T) {
	for _, body := range []string{
		`{"set":{"tier":"PREMIUM","days":7,"one_per_device":true}}`,
		`{"set":{"enabled":true,"tier":"FREE","days":7,"one_per_device":true}}`,
		`{"set":{"enabled":true,"tier":"PREMIUM","days":0,"one_per_device":true}}`,
		`{"set":{"enabled":true,"tier":"PREMIUM","days":91,"one_per_device":true}}`,
		`{"set":{"enabled":true,"tier":"PREMIUM","one_per_device":true}}`,
		// MUTATION: one_per_device optional — a set that forgets it silently
		// turns the limit off (or on) for the whole namespace.
		`{"set":{"enabled":true,"tier":"PREMIUM","days":7}}`,
	} {
		oh.ResetHost()
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.Executes) != 0 {
			t.Fatalf("%s: want VALIDATION_FAILED, got %s", body, out)
		}
	}
}

func TestOffer_anUpsertThatWroteNothing_isAnError(t *testing.T) {
	oh.ResetHost()
	oh.Host.RowsAffected = 0
	out := oh.RunMain(t, main, `{"set":{"enabled":true,"tier":"PREMIUM","days":7,"one_per_device":true}}`)
	if !strings.Contains(out, `"SERVER_ERROR"`) {
		t.Fatalf("want SERVER_ERROR, got %s", out)
	}
}

func TestOffer_noRow_isAMisconfiguredNamespace(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) {
		t.Fatalf("want NAMESPACE_MISCONFIGURED, got %s", out)
	}
}

func TestOffer_forgetDevices_emptiesTheMarks_andSaysHowManyWent(t *testing.T) {
	oh.ResetHost()
	oh.Host.RowsAffected = 4
	oh.Host.QueryResults = []string{held, marks("0")}
	out := oh.RunMain(t, main, `{"forget_devices":true}`)
	if len(oh.Host.Executes) != 1 || oh.Host.Executes[0].Query != "DELETE FROM trial_devices" {
		t.Fatalf("want one delete of the whole table, got %+v", oh.Host.Executes)
	}
	// The offer is not touched by it, and the answer is what is held after.
	if !strings.Contains(out, `"devices_forgotten":4`) || !strings.Contains(out, `"devices_marked":0`) ||
		!strings.Contains(out, `"one_per_device":true`) {
		t.Fatalf("want 4 forgotten, none held, the offer as it was, got %s", out)
	}
}

func TestOffer_forgetDevices_isAskedAlone(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, `{"forget_devices":true,"set":{"enabled":true,"tier":"PREMIUM","days":7,"one_per_device":true}}`)
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.Executes) != 0 {
		t.Fatalf("want VALIDATION_FAILED and nothing written, got %s", out)
	}
}
