//go:build !wasip1

// The account wakes' addressing, written for tests/specs/account-wake-topics-sql: the statement that reads the devices an account wake goes
// to, and every wake type's legs as the host is handed them. The spec EXECUTES
// the statement against the server schema (which devices stand) and holds
// every leg to the contract (a tag `t`, never an account, never an id two
// recipients' wakes would share). The position statements
// (FeedPositionsSQL, FeedPeekItemSQL) are executed there too.
//
// WRITE_ACCOUNT_WAKE_VECTORS=1 go test -count=1 -run TestAccountWake_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"
)

func TestAccountWake_vectors(t *testing.T) {
	type leg struct {
		Provider string                 `json:"provider"`
		Data     map[string]interface{} `json:"data"`
	}
	type wake struct {
		Type string `json:"type"`
		Legs []leg  `json:"legs"`
	}
	var wakes []wake
	for _, w := range largestWakes() {
		legs, err := Addressed(w).Legs(WakeOpts{})
		if err != nil {
			t.Fatalf("%s: %v", w.Type, err)
		}
		out := wake{Type: w.Type}
		for _, l := range legs {
			data := l.Data
			if l.TargetProvider == "fcm" {
				data = map[string]interface{}{}
				if err := json.Unmarshal([]byte(l.Data[WakeKeyFCM].(string)), &data); err != nil {
					t.Fatal(err)
				}
			}
			// Through JSON, as the host is handed it.
			raw, _ := json.Marshal(data)
			var back map[string]interface{}
			_ = json.Unmarshal(raw, &back)
			out.Legs = append(out.Legs, leg{Provider: l.TargetProvider, Data: back})
		}
		wakes = append(wakes, out)
	}
	sort.Slice(wakes, func(i, j int) bool { return wakes[i].Type < wakes[j].Type })
	types := make([]string, 0, len(wakeSpecs))
	for typ := range wakeSpecs {
		types = append(types, typ)
	}
	sort.Strings(types)
	got := map[string]interface{}{
		"devices_sql": AccountPushDevicesSQL,
		// How a wake's position is found on the recipient's own
		// topic, and how a device's read of one position is answered.
		"feed_positions_sql":   FeedPositionsSQL,
		"feed_position_window": FeedPositionWindow,
		"feed_peek_item_sql":   FeedPeekItemSQL,
		// The iPhone's catch-up: a window of positions, with a message's gates.
		"feed_peek_range_sql": FeedPeekRangeSQL,
		"feed_peek_range_max": FeedPeekRangeMax,
		"test_tag":            TestPushTag,
		"types":               types,
		"wakes":               wakes,
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "account-wake-topics.json")
	if os.Getenv("WRITE_ACCOUNT_WAKE_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the account wakes' statement or legs changed: run tests/specs/account-wake-topics-sql against the new ones — " +
			"WRITE_ACCOUNT_WAKE_VECTORS=1 go test -count=1 -run TestAccountWake_vectors .")
	}
}
