//go:build !wasip1

// What the server reports of a device's one-time prekey pools.
//
// The client tops a pool up from THIS figure, because the server spends a key
// at the fetch and the device never hears of a fetch no handshake follows. So
// the figure has to be the server's own count of UNUSED keys, for the CALLER's
// device only, with both pools always present — a pool left out of the answer
// is a pool the client cannot tell from one it was not told about.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const userRow = `[{"user_id":"user-1"}]`

func count(t *testing.T, body string, countRows string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{userRow, countRows}
	return oh.RunMain(t, main, body)
}

func TestCount_reportsBothPoolsAndAPoolWithNoRowsIsZeroNotAbsent(t *testing.T) {
	// A drained call pool has NO rows at all: GROUP BY yields nothing for it.
	// MUTATION: building the answer from the rows alone drops "call" from it.
	out := count(t, `{"device_id":"ios-a"}`, `[{"pool":"msg","n":87}]`)

	if !strings.Contains(out, `"ok":true`) ||
		!strings.Contains(out, `"msg":87`) ||
		!strings.Contains(out, `"call":0`) ||
		!strings.Contains(out, `"device_id":"ios-a"`) {
		t.Fatalf("want both pools with the device named, got %s", out)
	}
}

func TestCount_eachPoolReportsItsOwnFigure(t *testing.T) {
	// MUTATION: filing the call pool's rows under msg (or the reverse) leaves a
	// device with a full call pool judged drained, and the other way round.
	out := count(t, `{"device_id":"ios-a"}`, `[{"pool":"call","n":12},{"pool":"msg","n":87}]`)

	if !strings.Contains(out, `"msg":87`) || !strings.Contains(out, `"call":12`) {
		t.Fatalf("each pool keeps its own figure, got %s", out)
	}
}

func TestCount_aFullyDrainedDeviceAnswersZeroForBoth(t *testing.T) {
	out := count(t, `{"device_id":"ios-a"}`, `[]`)

	if !strings.Contains(out, `"msg":0`) || !strings.Contains(out, `"call":0`) {
		t.Fatalf("a drained device is two zeros, not an error and not an empty answer: %s", out)
	}
}

func TestCount_countsOnlyUnusedKeysOfTheCallersOwnDevice(t *testing.T) {
	count(t, `{"device_id":"ios-a"}`, `[]`)

	// The second query is the count (the first resolves the caller).
	if len(oh.Host.Queries) != 2 {
		t.Fatalf("want the caller lookup and the count, ran %d queries", len(oh.Host.Queries))
	}
	q := oh.Host.Queries[1]
	// MUTATION: dropping `used = 0` counts keys already handed out as available,
	// which is the very error this ticket removes.
	if !strings.Contains(q.Query, "used = 0") {
		t.Fatalf("only UNUSED keys are the pool: %s", q.Query)
	}
	// MUTATION: taking the user from the payload lets an account read another's pool.
	if !strings.Contains(q.Args, `"user-1"`) || !strings.Contains(q.Args, `"ios-a"`) {
		t.Fatalf("the count is for the caller's account and the named device, got args %s", q.Args)
	}
	if !strings.Contains(q.Query, "user_id = ?") || !strings.Contains(q.Query, "device_id = ?") {
		t.Fatalf("the count must be keyed on both: %s", q.Query)
	}
}

func TestCount_aPoolNobodyDefinedIsNotReported(t *testing.T) {
	out := count(t, `{"device_id":"ios-a"}`, `[{"pool":"msg","n":3},{"pool":"mystery","n":9}]`)

	if strings.Contains(out, "mystery") || !strings.Contains(out, `"msg":3`) {
		t.Fatalf("only the two defined pools are reported, got %s", out)
	}
}

func TestCount_refusesWithoutACallerAndWithoutADevice(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, `{"device_id":"ios-a"}`)
	if !strings.Contains(out, "AUTH_REQUIRED") {
		t.Fatalf("no session, no count: %s", out)
	}

	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	out = oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("a count names its device: %s", out)
	}
}
