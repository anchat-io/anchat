//go:build !wasip1

// A device removed from the account takes no seat, even when its
// removal lands between the standing check and the INSERT. The revoke frees
// the seats held by the time it reads them; this closes the join that was on
// its way.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

// leftSeat is this device's own seat, freed long ago: found, not held.
const leftSeat = `[{"seat_key":"k-mine","held":0,"just_left":0,"kicked":0}]`

func TestJoin_bug908_theInsertRefusesADeviceRecordedAsRemoved(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, heldOff, notMuted, heldOff, heldOff, mySeat,
		`[{"seat_key":"k0","user_id":"alice","joined_at":"x","hand_raised_at":null}]`, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, joinReq)

	ops := oh.CommitWith(t, "INSERT INTO space_participants")
	sql := ops[0].SQL
	// MUTATION: the predicate dropped — a join that passed the standing check
	// just before the revoke seats a removed device after the revoke's read.
	if !strings.Contains(sql, "NOT EXISTS (SELECT 1 FROM revoked_devices") ||
		!strings.Contains(sql, "WHERE user_id = ? AND device_id = ?)") {
		t.Fatalf("a removed device takes no seat: %s", sql)
	}
	// MUTATION: the pair swapped (device, caller) or moved - the predicate asks
	// about another user or another device. The INSERT's arguments: nine
	// values, the Space (live), then the Space and the caller (kicked), then
	// the pair this predicate binds, then the Space again (the device cap).
	a := ops[0].Args
	if got := fmt.Sprint(a[9:15]); got != "[sp1 sp1 carol carol ios-carol sp1]" {
		t.Fatalf("the predicate binds this caller, then this device: %s", got)
	}
	if a[12] != "carol" || a[13] != "ios-carol" {
		t.Fatalf("(user, device) at 12 and 13: %v %v", a[12], a[13])
	}
}

func TestJoin_bug908_aJoinRefusedBecauseTheDeviceWasRemovedMeanwhile_isSaidByName(t *testing.T) {
	// The standing read said registered; the revoke committed before the
	// INSERT, which then wrote nothing. The re-read of the standing says so.
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		liveSpace, seated("alice"), noSeat, offStage)
	oh.Host.BatchResults = []string{registered, revoked}
	oh.Host.TxResults = []string{oh.TxAutoLost}

	out := oh.RunMain(t, main, joinReq)

	// MUTATION: no re-read — the device is told "the seat did not land" (a
	// server error) for a refusal that is final.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("want DEVICE_REVOKED, got %s", out)
	}
	if announced("space.participant_joined") {
		t.Fatalf("a join that did not land must not be announced")
	}
	if len(oh.Host.WebRTC) != 0 {
		t.Fatalf("a refused device is not admitted to the room: %+v", oh.Host.WebRTC)
	}
}

// The join's INSERT, as the function sends it, for
// tests/specs/revoked-seats-sql.test.ts to EXECUTE against a real SQLite
// (tests/vectors/space-join-ops.json): text cannot show that a recorded
// device takes no seat, nor that its old, freed seat is not revived by the
// upsert. Fails when the statement changes and the vector was not written
// again — WRITE_SPACE_JOIN_VECTORS=1 go test -run TestJoin_bug908_vector .
func TestJoin_bug908_vector(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), leftSeat, seated("alice"), offStage, members)
	oh.Host.ClockMs = time.Date(2026, 10, 28, 10, 0, 0, 0, time.UTC).UnixMilli()
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, joinReq)

	var batch struct {
		Ops []struct {
			Kind string        `json:"kind"`
			SQL  string        `json:"sql"`
			Args []interface{} `json:"args"`
		} `json:"ops"`
	}
	var join *struct {
		Kind string        `json:"kind"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	for _, raw := range oh.Host.TxOps {
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			continue
		}
		for i := range batch.Ops {
			if strings.HasPrefix(strings.TrimSpace(batch.Ops[i].SQL), "INSERT INTO space_participants") {
				join = &batch.Ops[i]
			}
		}
	}
	if join == nil {
		t.Fatalf("the join's INSERT was not sent: %v", oh.Host.TxOps)
	}
	out, err := json.MarshalIndent([]interface{}{join}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "space-join-ops.json")
	if os.Getenv("WRITE_SPACE_JOIN_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the join's INSERT changed: run tests/specs/revoked-seats-sql against the new one — " +
			"WRITE_SPACE_JOIN_VECTORS=1 go test -run TestJoin_bug908_vector .")
	}
}
