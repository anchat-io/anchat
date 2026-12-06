//go:build !wasip1

// The doors the router minted, recorded for the account within its budget.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1_900_000_000_000)

func doors(n int) []mintedDoor {
	out := make([]mintedDoor, n)
	for i := range out {
		out[i] = mintedDoor{DoorID: fmt.Sprintf("%032x", 1000+i), CapID: fmt.Sprintf("%032x", 5000+i),
			Token: fmt.Sprintf("tok-%d", i), ExpiresAt: clock/1000 + 604800}
	}
	return out
}

func body(kind string, count int, ds []mintedDoor) string {
	b, _ := json.Marshal(map[string]interface{}{"kind": kind, "count": count, "__doors": ds})
	return string(b)
}

func standing(units int) {
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{
		fmt.Sprintf(`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":%d}]}`, units),
	}
}

func TestMint_recordsTheBatchForTheCallerAndHandsTheTokensBack(t *testing.T) {
	standing(2)
	oh.Host.TxResults = append(oh.Host.TxResults, `{"committed":true,"results":[{"rows_affected":64}]}`)
	ds := doors(64)
	out := oh.RunMain(t, main, body("contact", 64, ds))
	var a struct {
		Result struct {
			Doors []struct {
				DoorID     string `json:"door_id"`
				Token      string `json:"token"`
				ExpiresMin int64  `json:"expires_min"`
			} `json:"doors"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &a); err != nil || len(a.Result.Doors) != 64 ||
		a.Result.Doors[3].Token != "tok-3" || a.Result.Doors[3].ExpiresMin != (clock/1000+604800)/60 {
		t.Fatalf("the doors with their tokens: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO mailbox_doors")
	args := ops[0].Args
	// MUTATION: the client's device or another account recorded as issuer.
	if args[0] != "user-1" || args[1] != "contact" || args[2] != "ios-a" || args[3] != float64(clock/60000) {
		t.Fatalf("the caller, its device, the minute: %v", args)
	}
	// MUTATION: the token stored — a database dump would open every door.
	if list, _ := args[4].(string); strings.Contains(list, "tok-") || !strings.Contains(list, ds[0].CapID) {
		t.Fatalf("door and capability ids, never the token: %s", list)
	}
	budget := oh.CommitWith(t, "WITH RECURSIVE unit")
	if oh.ArgsOf(budget, "WITH RECURSIVE")[2:4] != "2 " {
		t.Fatalf("64 contact doors are two units: %s", oh.ArgsOf(budget, "WITH RECURSIVE"))
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "tok-") || strings.Contains(l, ds[0].DoorID) {
			t.Fatalf("a door in the log: %q", l)
		}
	}
}

func TestMint_overBudgetRecordsNothing(t *testing.T) {
	standing(0)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, body("intro", 1, doors(1)))
	// MUTATION: the budget unasked — an account mints doors without end.
	if !strings.Contains(out, `"reason":"door_mint_budget"`) || len(oh.Host.TxOps) == 0 ||
		strings.Contains(strings.Join(oh.Host.TxOps, ""), "INSERT INTO mailbox_doors") {
		t.Fatalf("refused, nothing recorded: %s", out)
	}
}

func TestMint_onlyABatchTheRouterMade(t *testing.T) {
	dup := doors(32)
	dup[1].DoorID = dup[0].DoorID
	past := doors(1)
	past[0].ExpiresAt = clock / 1000
	for name, b := range map[string]string{
		"unpadded":     body("contact", 33, doors(33)),
		"two intro":    body("intro", 2, doors(2)),
		"no doors":     `{"kind":"contact","count":32}`,
		"short list":   body("contact", 32, doors(31)),
		"a door twice": body("contact", 32, dup),
		"expired":      body("intro", 1, past),
		"bad door id":  strings.Replace(body("intro", 1, doors(1)), fmt.Sprintf("%032x", 1000), "XYZ", 1),
		"kind unknown": body("other", 1, doors(1)),
	} {
		standing(1)
		out := oh.RunMain(t, main, b)
		if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || !oh.WroteNothing() {
			t.Fatalf("%s: refused before anything: %s", name, out)
		}
	}
}

func TestMint_aDeviceThatDoesNotStandIssuesNoDoor(t *testing.T) {
	standing(1)
	oh.Host.BatchResults[1] = oh.RevokedDeviceStanding
	out := oh.RunMain(t, main, body("intro", 1, doors(1)))
	if !strings.Contains(out, `"code":"DEVICE_REVOKED"`) || !oh.WroteNothing() {
		t.Fatalf("refused: %s", out)
	}
}

func TestMint_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-mint-ops.json", []oh.OpsVectorEntry{
		{Name: "insert doors", Kind: "exec", SQL: insertDoorsSQL},
	})
}

// A QR door is one door; any other count for one is named apart.
func TestMint_aQRDoorIsOneDoor(t *testing.T) {
	for _, n := range []string{"2", "32"} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
		// MUTATION: a QR batch accepted — a pool of QR doors handed out unseen.
		if out := oh.RunMain(t, main, `{"kind":"qr","count":`+n+`}`); !strings.Contains(out, `"reason":"qr_door_count"`) || oh.Wrote() {
			t.Fatalf("count %s: %s", n, out)
		}
	}
}
