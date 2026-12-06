//go:build !wasip1

// What one invocation may publish (a public group of
// 1024 members owes 1026 wakes for a message). The host refuses every publish
// past HostMaxPublishesPerInvocation and a batch past HostMaxPublishBatch; the
// scripted host does the same, so a drain that went past it would show here as
// refused — lost — wakes.
package oramahost

import (
	"fmt"
	"strings"
	"testing"
)

// owedWakes is a change owing a wake to `n` feeds and its home topic, and the
// push trigger: what message-create owes for a group of n members.
func owedWakes(n int) string {
	rows := []string{
		`{"part":"#home","topic":"conversation/g1","kind":"wake","event_type":"message.new","data":"","ids":"{}"}`,
		`{"part":"#home","topic":"messages:new","kind":"publish","event_type":"message.new","data":"{}","ids":"{}"}`,
	}
	for i := 0; i < n; i++ {
		rows = append(rows, fmt.Sprintf(`{"part":"m","topic":"user/u%04d/feed","kind":"wake","event_type":"message.notice","data":"","ids":"{}"}`, i))
	}
	return `{"rows":[` + strings.Join(rows, ",") + `]}`
}

func wokenTopics() map[string]bool {
	out := map[string]bool{}
	for _, p := range Host.Publishes {
		if p.Topic != "<batch>" {
			out[p.Topic] = true
			continue
		}
		for _, part := range strings.Split(p.Data, `"topic":"`)[1:] {
			out[part[:strings.Index(part, `"`)]] = true
		}
	}
	return out
}

func TestPublishBudget_aRequestSendsWhatTheHostTakesAndNoWakeIsRefused(t *testing.T) {
	ResetHost()
	Host.PublishBatchesLand = true
	Host.TxAutoWhenEmpty = true
	Host.QueryResults = []string{owedWakes(1024)}

	err := DrainOwedUpTo("k", 0, 0)

	// MUTATION: no budget — the host refuses the wakes past 1000, their rows
	// already claimed: lost, never the sweep's.
	if Host.PublishesRefused != 0 {
		t.Fatalf("%d wakes refused by the host", Host.PublishesRefused)
	}
	sent := HostMaxPublishesPerInvocation - publishReserve
	if got := len(wokenTopics()); got != sent || err == nil || !strings.Contains(err.Error(), "more owed") {
		t.Fatalf("%d sent in the request (want %d), the rest owed; err %v", got, sent, err)
	}
	// MUTATION: the old 500 — half of a 1024-member group left to the sweep.
	if sent < 1024-50 {
		t.Fatalf("the request sends %d of 1026", sent)
	}
	// Every batch within the host's size.
	for _, p := range Host.Publishes {
		if n := strings.Count(p.Data, `"topic"`); p.Topic == "<batch>" && n > HostMaxPublishBatch {
			t.Fatalf("a batch of %d", n)
		}
	}
	// The home topic and the push trigger first.
	if !wokenTopics()["conversation/g1"] || !wokenTopics()["messages:new"] {
		t.Fatal("the conversation and the push trigger go first")
	}
}

func TestPublishBudget_whatIsLeftIsTheSweepsAndNothingIsSentTwice(t *testing.T) {
	ResetHost()
	Host.PublishBatchesLand = true
	Host.TxAutoWhenEmpty = true
	Host.QueryResults = []string{owedWakes(1024)}
	_ = DrainOwedUpTo("k", 0, 0)
	first := wokenTopics()

	// The sweep, another invocation: the rows the request claimed are gone.
	var left []string
	for i := 0; i < 1024; i++ {
		if topic := fmt.Sprintf("user/u%04d/feed", i); !first[topic] {
			left = append(left, fmt.Sprintf(`{"part":"m","topic":"%s","kind":"wake","event_type":"message.notice","data":"","ids":"{}"}`, topic))
		}
	}
	ResetHost()
	Host.PublishBatchesLand = true
	Host.TxAutoWhenEmpty = true
	Host.QueryResults = []string{`{"rows":[` + strings.Join(left, ",") + `]}`}
	if err := DrainOwedUpTo("k", sweepChunks, 0); err != nil {
		t.Fatal(err)
	}
	for topic := range wokenTopics() {
		if first[topic] {
			t.Fatalf("%s woken twice", topic)
		}
	}
	if len(first)+len(wokenTopics()) != 1026 {
		t.Fatalf("every feed, the conversation and the trigger once: %d", len(first)+len(wokenTopics()))
	}
}

// A sweep run's changes share the invocation's one budget: the second large
// change is carried on, never sent past it.
func TestPublishBudget_aSweepRunsChangesShareOneBudget(t *testing.T) {
	ResetHost()
	Host.PublishBatchesLand = true
	Host.TxAutoWhenEmpty = true
	Host.QueryResults = []string{owedWakes(900), owedWakes(900)}
	errA := DrainOwedUpTo("a", sweepChunks, 0)
	errB := DrainOwedUpTo("b", sweepChunks, 0)
	if Host.PublishesRefused != 0 || errA != nil || errB == nil || !strings.Contains(errB.Error(), "more owed") {
		t.Fatalf("refused %d; a %v; b %v", Host.PublishesRefused, errA, errB)
	}
}

// A batch past the host's size is cut, never refused whole.
func TestPublishBudget_aLargeBatchIsCutToTheHostsSize(t *testing.T) {
	ResetHost()
	Host.PublishBatchesLand = true
	topics := make([]string, 250)
	for i := range topics {
		topics[i] = fmt.Sprintf("t%d", i)
	}
	if !PubSubPublishSame(topics, []byte("x")) || Host.PublishesRefused != 0 || len(Host.Publishes) != 3 {
		t.Fatalf("three batches, none refused: %d calls, %d refused", len(Host.Publishes), Host.PublishesRefused)
	}
	if PublishesLeft() != HostMaxPublishesPerInvocation-250 {
		t.Fatalf("the budget counts every message: %d left", PublishesLeft())
	}
}
