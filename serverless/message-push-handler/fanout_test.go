//go:build !wasip1

// A message in a public group at its ceiling (1024
// members) wakes every one of its 1023 recipients, each once, and no
// invocation runs past its timeout — whatever the provider's round trip
// (oh.RunFanout). The trigger's invocation, every shard it hands on and every
// continuation are run here against the scripted host, on its clock.
package main

import (
	"fmt"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

type fanoutRun struct {
	invocations   int
	maxElapsedMs  int64
	maxTxs        int
	maxPushes     int
	pushesTo      map[string]int
	coordinatorTx int
	coordinator   string
}

// runAll runs the trigger's delivery and then every invocation it (and they)
// handed on, as the gateway would, each on a fresh host at the same start.
func runAll(t *testing.T, recipients int, legMs int64) fanoutRun {
	t.Helper()
	members := []string{member("alice")}
	for i := 0; i < recipients; i++ {
		members = append(members, member(fmt.Sprintf("u%04d", i)))
	}
	enrichment := scriptedEnrichment("GROUP", "["+strings.Join(members, ",")+"]", `""`)
	const startMs = int64(1_000_000_000)
	run := fanoutRun{pushesTo: map[string]int{}}
	queue := []string{wakeOf(plainWake)}
	for len(queue) > 0 {
		input := queue[0]
		queue = queue[1:]
		script(enrichment)
		oh.Host.ClockMs = startMs
		oh.Host.PushTakesMs = legMs
		oh.Host.TxTakesMs = 20
		out := oh.RunMain(t, main, input)
		run.invocations++
		if elapsed := oh.Host.ClockMs - startMs; elapsed > run.maxElapsedMs {
			run.maxElapsedMs = elapsed
		}
		if n := len(oh.Host.TxOps); n > run.maxTxs {
			run.maxTxs = n
		}
		if n := len(oh.Host.Pushes); n > run.maxPushes {
			run.maxPushes = n
		}
		if run.invocations == 1 {
			run.coordinatorTx = len(oh.Host.TxOps)
			run.coordinator = out
		}
		for _, p := range oh.Host.Pushes {
			run.pushesTo[oh.PushOwner(p)]++
		}
		for _, a := range oh.Host.AsyncInvokes {
			if a.Name != selfName {
				t.Fatalf("handed to %q, not itself", a.Name)
			}
			queue = append(queue, a.Payload)
		}
		if run.invocations > 10*recipients {
			t.Fatal("the hand-offs never end")
		}
	}
	return run
}

func TestFanout_1024MembersEveryRecipientOnceWithinTheTimeout(t *testing.T) {
	const recipients = 1023 // the sender is the 1024th member
	timeoutMs := int64(oh.FanoutTimeoutSeconds) * 1000
	// A provider at 100 ms a leg, at 1 s, and at 4 s (a provider in trouble).
	for _, legMs := range []int64{100, 1000, 4000} {
		run := runAll(t, recipients, legMs)
		for i := 0; i < recipients; i++ {
			uid := fmt.Sprintf("u%04d", i)
			// MUTATION: a shard dropped, overlapping hand-offs, a continuation
			// that does not carry the rest of a chunk.
			if run.pushesTo[uid] != 3 {
				t.Fatalf("leg %d ms: %s woken on %d devices, want 3 (its APNs, ntfy and FCM device, once each)",
					legMs, uid, run.pushesTo[uid])
			}
		}
		if run.pushesTo["alice"] != 0 || len(run.pushesTo) != recipients {
			t.Fatalf("leg %d ms: the sender is not woken, nobody else is: %d accounts", legMs, len(run.pushesTo))
		}
		// MUTATION: no budget — one invocation walks a shard however slow the provider.
		// The bound: the budget, then one recipient's three legs and the chunk's release.
		if bound := oh.FanoutStartBudgetMs + 3*legMs + 3*20; run.maxElapsedMs > bound || run.maxElapsedMs > timeoutMs {
			t.Fatalf("leg %d ms: an invocation ran %d ms (bound %d, timeout %d)", legMs, run.maxElapsedMs, bound, timeoutMs)
		}
		// The trigger's invocation: one read, its own shard's chunks, and the
		// shards handed on side by side — 1023 recipients are 16 shards of 64.
		if want := fmt.Sprintf(`"shards":%d`, (recipients+oh.FanoutShardSize-1)/oh.FanoutShardSize-1); !strings.Contains(run.coordinator, want) {
			t.Fatalf("leg %d ms: want %s; got %s", legMs, want, run.coordinator)
		}
		// MUTATION: a statement per recipient — a transaction per claim.
		// At most: the read, and per chunk a claim, a sound and a release.
		// (The devices of a chunk are one read, outside a transaction.)
		if maxTx := 1 + 3*((oh.FanoutShardSize+oh.FanoutChunk-1)/oh.FanoutChunk); run.maxTxs > maxTx {
			t.Fatalf("leg %d ms: %d transactions in one invocation, at most %d", legMs, run.maxTxs, maxTx)
		}
		if run.maxPushes > 3*oh.FanoutShardSize {
			t.Fatalf("leg %d ms: %d push calls in one invocation", legMs, run.maxPushes)
		}
		t.Logf("leg %4d ms: %3d invocations, longest %5d ms, at most %2d transactions and %3d push calls each",
			legMs, run.invocations, run.maxElapsedMs, run.maxTxs, run.maxPushes)
	}
}

// The handler's timeout is the one the budget is reckoned against.
func TestFanout_theTimeoutIsTheBudgetsOwn(t *testing.T) {
	yaml, err := os.ReadFile("function.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(yaml), fmt.Sprintf("timeout: %d\n", oh.FanoutTimeoutSeconds)) {
		t.Fatalf("function.yaml's timeout is oh.FanoutTimeoutSeconds:\n%s", yaml)
	}
}

// A shard is judged again: a recipient who left between the trigger and the
// shard is not woken, and nobody it was not handed is.
func TestFanout_aShardWakesOnlyWhomTheRowsStillChoose(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+","+member("carol")+"]", `""`))
	job := `{"topic":"messages:new","seq":9,"type":"message.new","ids":{"message_id":"m1","conversation_id":"c1","sender_id":"alice"}}`
	out := oh.RunMain(t, main, `{"push_fanout_shard":{"job":`+job+`,"recipients":["bob","dave"]}}`)
	// MUTATION: the shard's list believed — dave, no member, woken; carol, not handed, woken.
	for _, p := range oh.Host.Pushes {
		if oh.PushOwner(p) != "bob" {
			t.Fatalf("only bob: %s pushed (%s)", oh.PushOwner(p), out)
		}
	}
	if len(oh.Host.Pushes) != 3 || !strings.Contains(out, `"recipients":1`) {
		t.Fatalf("bob on his three devices: %s", out)
	}
}

// A continuation is handed the sound its predecessor claimed: the push it
// carries rings, instead of meeting the window just taken and going quiet.
func TestFanout_aContinuationKeepsTheSoundItWasHanded(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", `""`))
	job := `{"topic":"messages:new","seq":9,"type":"message.new","ids":{"message_id":"m1","conversation_id":"c1","sender_id":"alice"}}`
	oh.Host.TxResults = append(oh.Host.TxResults, oh.TxAuto, oh.TxAutoLost) // the sound would be lost
	oh.RunMain(t, main, `{"push_fanout_shard":{"job":`+job+`,"recipients":["bob"],"audible":["bob"]}}`)
	// MUTATION: the sound claimed again — the continued push is quiet.
	if oh.PushesTo(t, "apns")[0]["sound"] != "default" {
		t.Fatalf("the sound handed on rings: %v", oh.PushesTo(t, "apns")[0])
	}
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "push_quiet") {
			t.Fatalf("no second sound claim: %s", tx)
		}
	}
}

// The host refuses a hand-off (its in-flight cap): the shard is worked here,
// said by name, and still nobody is missed.
func TestFanout_aRefusedShardIsWorkedHere(t *testing.T) {
	members := []string{member("alice")}
	for i := 0; i < 100; i++ {
		members = append(members, member(fmt.Sprintf("u%04d", i)))
	}
	script(scriptedEnrichment("GROUP", "["+strings.Join(members, ",")+"]", `""`))
	oh.Host.RejectAsyncInvokes = true
	oh.RunMain(t, main, wakeOf(plainWake))
	seen := map[string]bool{}
	for _, p := range oh.Host.Pushes {
		seen[oh.PushOwner(p)] = true
	}
	if len(seen) != 100 || !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "push_fanout.shard_refused") {
		t.Fatalf("all 100 woken here, the refusal named: %d", len(seen))
	}
}

// A chunk reads its recipients' devices in ONE statement, never a
// read per recipient; a recipient with no standing device that named a topic
// is not woken and costs no push call; and a read that fails gives the claims
// back, never taken for "no devices".
func TestFanout_aChunkReadsItsDevicesOnce(t *testing.T) {
	members := []string{member("alice")}
	for i := 0; i < 20; i++ {
		members = append(members, member(fmt.Sprintf("u%04d", i)))
	}
	script(scriptedEnrichment("GROUP", "["+strings.Join(members, ",")+"]", `""`))
	reads := 0
	all := oh.Host.PushDevicesOf
	oh.Host.PushDevicesOf = func(u, d string) []oh.PushDevice {
		if u == "u0003" {
			return nil // no device named a topic
		}
		return all(u, d)
	}
	out := oh.RunMain(t, main, wakeOf(plainWake))
	for _, q := range oh.Host.Queries {
		if q.Query == oh.AccountPushDevicesSQL {
			reads++
		}
	}
	// MUTATION: a read per recipient — 20 reads for 20 recipients.
	if want := (20 + oh.FanoutChunk - 1) / oh.FanoutChunk; reads != want {
		t.Fatalf("%d device reads, want one per chunk (%d): %s", reads, want, out)
	}
	for _, p := range oh.Host.Pushes {
		if oh.PushOwner(p) == "u0003" || oh.PushOwner(p) == "" {
			t.Fatalf("a push to a device nobody named: %s", p.UserID)
		}
	}
	if !strings.Contains(out, `"pushed":19`) || !strings.Contains(out, `"failed":1`) {
		t.Fatalf("19 woken, the one without a device not delivered: %s", out)
	}
}

func TestFanout_aFailedDeviceReadGivesTheClaimsBack(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", `""`))
	oh.Host.PushDevicesOf = nil // the read is unscripted: it fails
	out := oh.RunMain(t, main, wakeOf(plainWake))
	if len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing is sent: %d", len(oh.Host.Pushes))
	}
	released := false
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "DELETE FROM push_log") {
			released = true
		}
	}
	// MUTATION: the failed read taken for "no devices" — the claim stays and a
	// redelivery pushes nothing.
	if !released || !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "push_fanout.devices_read_failed") {
		t.Fatalf("the claim is given back and the failure named: %s %v", out, oh.Host.TxOps)
	}
}

// The chunk's positions are read in ONE statement beside its
// devices, and a read that fails is a chunk not sent, its claims given back —
// never a wake sent without the position it was owed.
func TestFanout_aFailedPositionReadGivesTheClaimsBack(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", `""`))
	oh.Host.FeedPositionsOf = nil // the read is unscripted: it fails
	out := oh.RunMain(t, main, wakeOf(plainWake))
	if len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing is sent: %d", len(oh.Host.Pushes))
	}
	released := false
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "DELETE FROM push_log") {
			released = true
		}
	}
	// MUTATION: the failed read taken for "no position" — every member woken
	// with the generic wording for a message their feed holds.
	if !released || !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "push_fanout.positions_read_failed") {
		t.Fatalf("the claim is given back and the failure named: %s %v", out, oh.Host.TxOps)
	}
}
