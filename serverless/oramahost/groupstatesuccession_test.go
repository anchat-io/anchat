//go:build !wasip1

// A succession is held to the server's own record of the vanish: the proof
// must be that record, statement and roster link, or the link is refused.
package oramahost

import (
	"encoding/json"
	"testing"
)

func vanishRecordOf(t *testing.T, batch string) VanishRecord {
	t.Helper()
	var parsed struct {
		Results []struct {
			Rows json.RawMessage `json:"rows"`
		} `json:"results"`
	}
	if err := json.Unmarshal([]byte(batch), &parsed); err != nil || len(parsed.Results) != 2 {
		t.Fatalf("batch: %v", err)
	}
	var r VanishRecord
	if json.Unmarshal(parsed.Results[0].Rows, &r.Statements) != nil || json.Unmarshal(parsed.Results[1].Rows, &r.Links) != nil {
		t.Fatal("rows")
	}
	return r
}

func editProof(t *testing.T, proof []byte, edit func(p map[string]interface{})) []byte {
	t.Helper()
	var p map[string]interface{}
	if err := json.Unmarshal(proof, &p); err != nil {
		t.Fatal(err)
	}
	edit(p)
	out, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestVanishRecord_holdsOnlyForTheProofTheServerKeeps(t *testing.T) {
	proof, batch := TestVanishRecord("bob")
	r := vanishRecordOf(t, batch)
	if !r.Holds(proof, "bob") {
		t.Fatal("the proof account.vanish-status serves is the vanish on record")
	}
	// MUTATION: the user id not compared — another vanished account's proof crowns the admin.
	if r.Holds(proof, "alice") {
		t.Fatal("bob's vanish is no proof that alice vanished")
	}
	statement := func(p map[string]interface{}) map[string]interface{} {
		return p["statement"].(map[string]interface{})
	}
	for name, edit := range map[string]func(p map[string]interface{}){
		"another device's signature": func(p map[string]interface{}) { statement(p)["device_sig"] = "b3RoZXI=" },
		"another roster version":     func(p map[string]interface{}) { statement(p)["roster_version"] = 4 },
		"another credential key": func(p map[string]interface{}) {
			statement(p)["credential"].(map[string]interface{})["ed25519_pub"] = "b3RoZXI="
		},
		"another roster link": func(p map[string]interface{}) {
			p["links"] = []interface{}{map[string]interface{}{"roster_blob": "{}", "account_sig": "YQ==", "cosig": "Yw=="}}
		},
		"no roster link": func(p map[string]interface{}) { p["links"] = []interface{}{} },
		"no statement":   func(p map[string]interface{}) { delete(p, "statement") },
		"no credential":  func(p map[string]interface{}) { delete(statement(p), "credential") },
	} {
		if r.Holds(editProof(t, proof, edit), "bob") {
			t.Fatalf("%s: not the vanish on record", name)
		}
	}
	if r.Holds([]byte("not json"), "bob") {
		t.Fatal("a proof that does not parse holds nothing")
	}
}

func TestVanishRecord_noVanishOnRecordHoldsNothing(t *testing.T) {
	proof, _ := TestVanishRecord("bob")
	// MUTATION: an account with no vanish recorded read as vanished.
	if (VanishRecord{}).Holds(proof, "bob") {
		t.Fatal("an owner whose account did not vanish is never deposed")
	}
}
