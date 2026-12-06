//go:build !wasip1

// app-min-build reads and sets the oldest build the namespace admits, both platforms in one commit.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const held = `{"rows":[{"platform":"android","min_build":7,"updated_at":"t"},{"platform":"ios","min_build":9,"updated_at":"t"}]}`

func TestAppMinBuild_readsWhatIsHeld_andWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{held}
	out := oh.RunMain(t, main, `{}`)
	for _, want := range []string{`"ok":true`, `"ios":{"min_build":9`, `"android":{"min_build":7`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatal("a read writes nothing")
	}
}

func TestAppMinBuild_setsBothPlatformsInOneCommit(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.QueryResults = []string{held}
	out := oh.RunMain(t, main, `{"set":{"ios":9,"android":7}}`)
	if !strings.Contains(out, `"ok":true`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("one commit, then what is held: %s (%d commits)", out, len(oh.Host.TxOps))
	}
	// MUTATION: one platform per commit — a failure between them leaves the
	// two minimums from different decisions.
	ops := oh.Host.TxOps[0]
	if !strings.Contains(ops, `"ios"`) || !strings.Contains(ops, `"android"`) {
		t.Fatalf("both platforms in the one commit: %s", ops)
	}
	// MUTATION: an UPDATE — a table that lost a row can never be set again,
	// and the router refuses every build until hand-run SQL repairs it.
	if !strings.Contains(ops, "ON CONFLICT(platform) DO UPDATE") {
		t.Fatalf("an upsert, which repairs a missing row: %s", ops)
	}
}

func TestAppMinBuild_aWriteThatTookNothingIsSaid(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{oh.TxAutoLost}
	out := oh.RunMain(t, main, `{"set":{"ios":9,"android":7}}`)
	// MUTATION: the rows not checked — the admin is told a minimum was set
	// that the table did not take.
	if !strings.Contains(out, `"SERVER_ERROR"`) || !strings.Contains(out, "did not take") {
		t.Fatalf("a platform the table did not take is said: %s", out)
	}
}

func TestAppMinBuild_refusesAHalfSetOrANumberNoBuildCarries(t *testing.T) {
	for _, body := range []string{
		// MUTATION: one platform set alone — the other keeps a minimum nobody chose with it.
		`{"set":{"ios":9}}`,
		`{"set":{"ios":-1,"android":0}}`,
		`{"set":{"ios":0,"android":2100000001}}`,
	} {
		oh.ResetHost()
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s refused, nothing written: %s", body, out)
		}
	}
}
