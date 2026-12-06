//go:build !wasip1

// door.presence: shown while the door shows it,
// hidden otherwise, never on an intro door.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	door  = strings.Repeat("d", 32)
	capID = strings.Repeat("c", 32)
)

const spent = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`

const body = `{"__cap":{"cap_id":"cccccccccccccccccccccccccccccccc","resource":"d1.dddddddddddddddddddddddddddddddd"}}`

func doorRow(kind string, shows int) string {
	return `{"rows":[{"user_id":"user-r","kind":"` + kind + `","cap_id":"` + capID +
		`","expires_min":99999999999,"revoked_min":null,"shows_presence":` + string(rune('0'+shows)) + `}]}`
}

func TestPresence_shownWhileTheDoorShowsIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact", 1), `{"rows":[{"status":"ONLINE","last_seen_min":29833333}]}`}
	oh.Host.TxResults = []string{spent}
	out := oh.RunMain(t, main, body)
	if out != `{"ok":true,"result":{"last_seen_min":29833333,"status":"ONLINE"}}` {
		t.Fatalf("status and minute: %s", out)
	}
	if !strings.Contains(oh.Host.TxOps[0], `"dep:pres:`+door+`"`) {
		t.Fatalf("the door's presence budget: %s", oh.Host.TxOps[0])
	}
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact", 1), `{"rows":[{"status":"OFFLINE","last_seen_min":null}]}`}
	oh.Host.TxResults = []string{spent}
	// MUTATION: a minute never written answered 0 — absent read as the epoch.
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"last_seen_min":null`) {
		t.Fatalf("absent is null: %s", out)
	}
}

func TestPresence_aHiddenDoorIsHiddenAndReadsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact", 0)}
	oh.Host.TxResults = []string{spent}
	out := oh.RunMain(t, main, body)
	// MUTATION: the flag ignored — Ghost Trail shows presence to everyone.
	if out != `{"ok":true,"result":{"status":"hidden"}}` || len(oh.Host.Queries) != 1 {
		t.Fatalf("hidden, the account not read: %s", out)
	}
}

func TestPresence_ghostTrailHidesEveryDoorWhateverItsFlag(t *testing.T) {
	// A door flagged shown (an older build showed presence to an excepted
	// contact), the owner under Ghost Trail: hidden, as a hidden door answers.
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact", 1),
		`{"rows":[{"status":"ONLINE","last_seen_min":29833333,"ghost_trail_enabled":1}]}`}
	oh.Host.TxResults = []string{spent}
	// MUTATION: Ghost Trail unread — the excepted contact sees ONLINE and the minute.
	if out := oh.RunMain(t, main, body); out != `{"ok":true,"result":{"status":"hidden"}}` {
		t.Fatalf("hidden under Ghost Trail: %s", out)
	}
	if len(oh.Host.Queries) != 2 {
		t.Fatalf("one query a poll for the account: %d", len(oh.Host.Queries))
	}
	// Ghost Trail off, the flag shown: presence.
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact", 1),
		`{"rows":[{"status":"ONLINE","last_seen_min":29833333,"ghost_trail_enabled":0}]}`}
	oh.Host.TxResults = []string{spent}
	if out := oh.RunMain(t, main, body); out != `{"ok":true,"result":{"last_seen_min":29833333,"status":"ONLINE"}}` {
		t.Fatalf("presence with Ghost Trail off: %s", out)
	}
	// The read names the owner's settings row, never the caller's.
	if !strings.Contains(presenceSQL, "s.user_id = users.user_id") {
		t.Fatal("Ghost Trail read for the door's owner")
	}
}

func TestPresence_anIntroDoorShowsStrangersNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("intro", 1)}
	// MUTATION: presence on an intro door — any stranger watches anyone.
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"intro_door"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused: %s", out)
	}
}

func TestPresence_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-presence-ops.json", []oh.OpsVectorEntry{
		{Name: "door", Kind: "query", SQL: oh.DoorRowSQL},
		{Name: "presence", Kind: "query", SQL: presenceSQL},
	})
}
