//go:build !wasip1

// A removed device answers nobody's archive-key want.
//
// And a key a SEND minted is handed to every member by whoever minted it: the caller needs to be a participant of the conversation, not an
// admin, and one call may carry the devices of several members.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestArchiveDistribute_refusesARemovedDeviceBeforeStoringAShare(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"device_id":"ios-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","key_id":"k-1","sender_device_id":"ios-b",`+
		`"entries":[{"recipient_device_id":"ios-new","share_id":"s-1","sealed_share":"AAAA"}]}`)

	if !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("a removed device must hand out no keys; got %s", out)
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "INSERT") {
			t.Fatalf("nothing may be stored for it; wrote %s", op)
		}
	}
}

// A device standing that passes, then the caller's participation (any accepted
// participant: `oh.IsParticipant` reads no role). The same batch as the sender-key
// tests use for a registered, current device.
func asMember(isParticipant bool) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	if isParticipant {
		oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"c":1}]`)
	} else {
		oh.Host.QueryResults = append(oh.Host.QueryResults, `[]`)
	}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[{"device_id":"ios-c","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}
	oh.Host.RowsAffected = 1
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto} // the deposit budget, the shares
}

func entriesFor(devices int) string {
	parts := make([]string, 0, devices)
	for i := 0; i < devices; i++ {
		parts = append(parts, fmt.Sprintf(`{"recipient_device_id":"dev-%d","share_id":"s-%d","sealed_share":"AAAA"}`, i, i))
	}
	return `{"conversation_id":"g-1","key_id":"k-minted","sender_device_id":"ios-c","entries":[` + strings.Join(parts, ",") + `]}`
}

// The sender of a minted key is an ordinary member. Its devices-of-many-members
// call stores one share per device, under the caller's own account, and the
// server asks for no role anywhere.
func TestArchiveDistribute_aPlainMemberHandsAMintedKeyToManyMembersDevices(t *testing.T) {
	asMember(true)

	out := oh.RunMain(t, main, entriesFor(12))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"stored":12`) {
		t.Fatalf("a member's distribution to twelve devices must store them all; got %s", out)
	}
	inserts := 0
	for _, op := range oh.Host.TxOps {
		inserts += strings.Count(op, "INSERT INTO archive_key_shares")
	}
	if inserts != 12 {
		t.Fatalf("one share per recipient device, got %d", inserts)
	}
	for _, q := range oh.Host.Queries {
		low := strings.ToLower(q.Query)
		if strings.Contains(low, "role") || strings.Contains(low, "admin") {
			t.Fatalf("handing out a key asks for no role: %s", q.Query)
		}
	}
	found := false
	for _, p := range oh.Host.Publishes {
		found = found || (p.Topic == "conversation/g-1" && strings.Contains(p.Data, `"archive-key.delivered"`))
	}
	if !found {
		t.Fatalf("the members must hear the key arrived; publishes were %v", oh.Host.Publishes)
	}
}

// Someone who is not (or is no longer) a participant hands out nothing.
func TestArchiveDistribute_refusesANonParticipantAndStoresNothing(t *testing.T) {
	asMember(false)

	out := oh.RunMain(t, main, entriesFor(2))

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a non-participant must be refused; got %s", out)
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "INSERT") {
			t.Fatalf("nothing may be stored; wrote %s", op)
		}
	}
}

// One call is bounded, and a member row of the hand-over is a few devices: the
// bound is what refuses a request that would write unbounded rows on one
// caller's say-so.
func TestArchiveDistribute_refusesMoreEntriesThanOneCallTakes(t *testing.T) {
	asMember(true)

	out := oh.RunMain(t, main, entriesFor(maxEntries+1))

	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("an oversized distribution must be refused; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be stored; wrote %v", oh.Host.TxOps)
	}
}

// worstEntry is an entry at its longest: the longest device id the server takes
// (`oh.IsDeviceID`, 64), a UUID share id, and a sealed share of the largest
// control envelope as base64 — what a hand-over to a device with no session
// yet carries.
func worstEntry(i int) string {
	return fmt.Sprintf(`{"recipient_device_id":"%s","share_id":"%s","sealed_share":"%s"}`,
		fmt.Sprintf("%064d", i), fmt.Sprintf("%08d-1111-4111-8111-111111111111", i),
		strings.Repeat("A", oh.MaxControlEnvelopeBase64))
}

func worstRequest(n int) string {
	parts := make([]string, 0, n)
	for i := 0; i < n; i++ {
		parts = append(parts, worstEntry(i))
	}
	return `{"conversation_id":"11111111-1111-4111-8111-111111111111",` +
		`"key_id":"` + strings.Repeat("k", 44) + `","sender_device_id":"ios-c","entries":[` +
		strings.Join(parts, ",") + `]}`
}

// The one transaction that stores the shares (the other is the standing check's).
func sharesTransaction(t *testing.T) string {
	t.Helper()
	found := ""
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "INSERT INTO archive_key_shares") {
			if found != "" {
				t.Fatalf("the shares are stored in ONE transaction")
			}
			found = op
		}
	}
	if found == "" {
		t.Fatalf("no transaction stored the shares; %d transactions", len(oh.Host.TxOps))
	}
	return found
}

// A FULL CALL IS STORED: maxEntries envelopes of the largest size go through in
// one transaction, with the statements under the cap the host refuses a
// transaction at and the body under the one the database takes. The hand-written
// 200 this bound replaced was 400 statements, and DBTransaction refuses over 100.
func TestArchiveDistribute_aFullCallOfTheLargestEnvelopesIsStored(t *testing.T) {
	asMember(true)

	out := oh.RunMain(t, main, worstRequest(maxEntries))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, fmt.Sprintf(`"stored":%d`, maxEntries)) {
		t.Fatalf("a full call must be stored; got %.300s", out)
	}
	raw := sharesTransaction(t)
	var batch struct {
		Ops []json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(raw), &batch); err != nil {
		t.Fatal(err)
	}
	if len(batch.Ops) != maxEntries*oh.WireArchiveOpsPerEntry || len(batch.Ops) > oh.MaxBatchOps {
		t.Fatalf("%d statements for %d entries: %d per entry, the host's cap is %d",
			len(batch.Ops), maxEntries, oh.WireArchiveOpsPerEntry, oh.MaxBatchOps)
	}
	if body := len(raw); body > oh.WireRqliteBodyBytes {
		t.Fatalf("a full call is %d bytes, over the %d the database takes", body, oh.WireRqliteBodyBytes)
	}
}

// THE FACTS THE BOUND IS DERIVED FROM, held to what this function writes: the
// body of a call is no more than its entries' base64 plus the per-entry and the
// per-request overhead wireSizes.json states.
func TestArchiveDistribute_theOverheadTheBoundAssumesIsTheOverheadItHas(t *testing.T) {
	for _, n := range []int{1, maxEntries} {
		asMember(true)
		oh.RunMain(t, main, worstRequest(n))
		body := len(sharesTransaction(t))
		allowed := n*(oh.MaxControlEnvelopeBase64+oh.WirePerEntryOverheadBytes) + oh.WireRequestOverheadBytes
		// MUTATION: a per-entry overhead below what the statements really cost —
		// the derived bound lets a call through that the database refuses.
		if body > allowed {
			t.Fatalf("%d entries: the body is %d, the facts allow %d", n, body, allowed)
		}
	}
}

// The bound is derived, so it is the generated number and nothing else.
func TestArchiveDistribute_theBoundIsTheDerivedOne(t *testing.T) {
	if maxEntries != oh.ArchiveDistributeMaxEntries {
		t.Fatalf("maxEntries is %d, derived %d", maxEntries, oh.ArchiveDistributeMaxEntries)
	}
}

// THE MAILBOX IS THE GROUP'S: every share is written only by
// an accepted, current member to a standing device of a current participant —
// in its own statement, executed in tests/specs/archivekey-mailbox-sql.
func TestArchiveDistribute_eachShareHoldsTheMemberAndRecipientRules(t *testing.T) {
	asMember(true)

	oh.RunMain(t, main, entriesFor(1))

	raw := sharesTransaction(t)
	// MUTATION: an insert without the sender or the recipient term fills any
	// device's mailbox from anyone the pre-read let through.
	for _, rule := range []string{oh.KeyMailboxSenderSQL, oh.KeyMailboxRecipientSQL} {
		quoted, _ := json.Marshal(rule)
		if !strings.Contains(raw, strings.Trim(string(quoted), `"`)) {
			t.Fatalf("the share's insert holds %s; got %s", rule, raw)
		}
	}
}

// THE WANT IS CLOSED BY THE ACK: a share from a member used to
// delete the recipient's want in the same transaction, so junk addressed to a
// device stopped every holder answering it.
func TestArchiveDistribute_deletesNoWant(t *testing.T) {
	asMember(true)

	oh.RunMain(t, main, entriesFor(3))

	// MUTATION: the want's delete put back beside the share.
	if raw := sharesTransaction(t); strings.Contains(raw, "archive_key_wants") {
		t.Fatalf("a share deletes no want; got %s", raw)
	}
}

func TestArchiveDistribute_refusesAnEnvelopeLargerThanAnyKey(t *testing.T) {
	asMember(true)
	big := strings.Repeat("A", oh.MaxSealedShareBytes+1)

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","key_id":"k-1","sender_device_id":"ios-c",`+
		`"entries":[{"recipient_device_id":"dev-0","share_id":"s-0","sealed_share":"`+big+`"}]}`)

	// MUTATION: no byte cap.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an oversized share is refused before anything is read or written; got %.200s", out)
	}
}

func TestArchiveDistribute_overBudgetStoresNothing(t *testing.T) {
	asMember(true)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf(
		[]map[string]interface{}{{"looked_up_at": oh.FakeNowMs() - 1000}}, []map[string]interface{}{{"hour_limit": 1}}))

	out := oh.RunMain(t, main, entriesFor(1))

	// MUTATION: no budget.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, oh.ReasonKeyMailboxBudget) {
		t.Fatalf("over budget is RATE_LIMITED; got %s", out)
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "INSERT INTO archive_key_shares") {
			t.Fatalf("nothing stored over budget; wrote %s", op)
		}
	}
}

// A share the commit did not write is named: a retry already held counts as
// stored, a device of nobody in the group is refused by its id.
func TestArchiveDistribute_namesTheRecipientsItRefused(t *testing.T) {
	asMember(true)
	oh.Host.TxResults = []string{oh.TxAuto, `{"committed":true,"results":[` +
		`{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`}
	oh.Host.QueryResults = append(oh.Host.QueryResults,
		`[{"member":1,"stands":0,"held":0}]`, `[{"member":1,"stands":1,"held":1}]`)

	out := oh.RunMain(t, main, entriesFor(3))

	if !strings.Contains(out, `"stored":2`) || !strings.Contains(out, `"refused_recipients":["dev-0"]`) {
		t.Fatalf("a retry counted stored, the stranger named; got %s", out)
	}
}

func TestArchiveDistribute_aMemberRemovedBeforeTheCommitIsRefused(t *testing.T) {
	asMember(true)
	oh.Host.TxResults = []string{oh.TxAuto, `{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"member":0,"stands":1,"held":0}]`)

	out := oh.RunMain(t, main, entriesFor(1))

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, oh.ReasonNotAParticipant) {
		t.Fatalf("refused by name; got %s", out)
	}
}

// The statements, for tests/specs/archivekey-mailbox-sql to EXECUTE. Write
// again after a change: WRITE_ARCHIVEKEY_VECTORS=1 go test -run TestArchiveDistribute_vector .
func TestArchiveDistribute_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "share insert", "kind": "exec", "sql": shareInsertSQL},
		{"name": "not stored", "kind": "query", "sql": notStoredSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-distribute-ops.json")
	if os.Getenv("WRITE_ARCHIVEKEY_VECTORS") == "1" {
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
		t.Fatal("the statements changed: WRITE_ARCHIVEKEY_VECTORS=1 go test -run TestArchiveDistribute_vector .")
	}
}

// Every share names the device that sealed it (migration 0337): a share naming none would hide
// nothing (oh.ShareHidesWantSQL), and holders would answer that want forever. An empty sender
// device is refused before anything is written, by the device check itself.
func TestArchiveDistribute_anEmptySenderDeviceIsRefusedBeforeAnyWrite(t *testing.T) {
	asMember(true)
	body := strings.Replace(entriesFor(1), `"sender_device_id":"ios-c"`, `"sender_device_id":""`, 1)

	out := oh.RunMain(t, main, body)

	// MUTATION: an empty id let through — a share with no sender device is stored.
	if !strings.Contains(out, `"DEVICE_NOT_REGISTERED"`) {
		t.Fatalf("an empty sender device is refused; got %s", out)
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "INSERT INTO archive_key_shares") {
			t.Fatalf("nothing is written for an empty sender device: %s", op)
		}
	}
}
