//go:build !wasip1

// door.keys: the door is the whole relation — no account
// is asked, the door's own budget is charged, the chain and every device's
// bundle and mailbox are served, a device not served is named in its place.
package main

import (
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

var (
	door  = strings.Repeat("d", 32)
	capID = strings.Repeat("c", 32)
	mboxA = strings.Repeat("a", 32)
)

const spent = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`

func body(extra string) string { return bodyOf("msg", extra) }

func bodyOf(pool, extra string) string {
	p := ""
	if pool != "" {
		p = `,"pool":"` + pool + `"`
	}
	return `{"__cap":{"cap_id":"` + capID + `","resource":"d1.` + door + `"}` + p + extra + `}`
}

func doorRow(kind string) string {
	return `{"rows":[{"user_id":"user-r","kind":"` + kind + `","cap_id":"` + capID + `","expires_min":99999999999,"revoked_min":null}]}`
}

const (
	cred = `[{"suite":1,"ed25519_pub":"e","x25519_pub":"x","mlkem_pub":"m","account_sig":"a","created_at":"c",` +
		`"expires_at":"x2","lapsed":0,"delivery_x25519_pub":"dx","delivery_mlkem_pub":"dm"}]`
	spk = `[{"spk_id":"s1","spk_seq":2,"accepted_at":"t","suite":1,"session_suites":2,"x25519_spk_pub":"sx","mlkem_spk_pub":"sm","device_sig":"ds","created_at":"sc"}]`
)

func chain() string {
	return oh.BatchOf(
		[]interface{}{map[string]interface{}{"roster_version": 1, "roster_blob": "b", "account_sig": "as", "cosig": "cs"}},
		[]interface{}{map[string]interface{}{"v": 1}},
		[]interface{}{map[string]interface{}{"account_public_key": "k", "succession_version": 0}},
		[]interface{}{map[string]interface{}{"now_ms": 1790000000000}},
	)
}

// open scripts an open contact door of user-r with two credentialed devices,
// ios-a (a mailbox) and px-b (none), and the budget within its hour.
func open(kind string) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow(kind), cred, spk, cred, spk}
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{chain(), oh.BatchOf(
		[]interface{}{map[string]interface{}{"device_id": "px-b"}, map[string]interface{}{"device_id": "ios-a"}},
		[]interface{}{map[string]interface{}{"device_id": "ios-a", "mailbox_id": mboxA}},
	)}
}

func TestKeys_servesTheChainAndEveryDeviceThroughTheDoor(t *testing.T) {
	open("contact")
	out := oh.RunMain(t, main, body(`,"after_roster_version":0`))
	if !strings.Contains(out, `"user_id":"user-r"`) || !strings.Contains(out, `"cosig":"cs"`) {
		t.Fatalf("the account behind the door, its chain: %s", out)
	}
	// The door plane serves the session suites the signed prekey advertises: a first contact selects its session's suite from
	// them, and verifies the prekey over them. MUTATION: dropping the field
	// from ServedKeyBundle (or the column from signedPrekeySQL) fails here.
	if !strings.Contains(out, `"session_suites":2`) {
		t.Fatalf("the bundle behind the door carries its advertised session suites: %s", out)
	}
	// MUTATION: the mailbox left out — the sender has nothing to deposit into.
	if !strings.Contains(out, `"mailbox_id":"`+mboxA+`"`) || !strings.Contains(out, `"delivery_x25519_pub":"dx"`) {
		t.Fatalf("ios-a with its mailbox and delivery key: %s", out)
	}
	// MUTATION: a device with no mailbox served as published — a deposit to
	// nowhere, or the whole answer refused for one device.
	if !strings.Contains(out, `{"device_id":"px-b","not_published":"no_mailbox"}`) {
		t.Fatalf("px-b named in its place: %s", out)
	}
	// Devices in id order, every one in its place.
	if strings.Index(out, `"device_id":"ios-a"`) > strings.Index(out, `"device_id":"px-b"`) {
		t.Fatalf("devices in id order: %s", out)
	}
	// MUTATION: a caller read — an account beside the door it read.
	if oh.Host.CallerJWT != "" || strings.Contains(strings.Join(oh.Host.Logs, " "), door) {
		t.Fatal("no account asked, no door logged")
	}
	if !strings.Contains(oh.Host.TxOps[0], `"dep:keys:`+door+`"`) {
		t.Fatalf("the door's own read budget: %s", oh.Host.TxOps[0])
	}
	if strings.Contains(out, "opk") {
		t.Fatalf("no claim unless asked: %s", out)
	}
}

func TestKeys_aClaimIsChargedToTheDoorsClaimBudgetAndTakesAKey(t *testing.T) {
	open("contact")
	oh.Host.BatchResults[1] = oh.BatchOf(
		[]interface{}{map[string]interface{}{"device_id": "ios-a"}},
		[]interface{}{map[string]interface{}{"device_id": "ios-a", "mailbox_id": mboxA}},
	)
	oh.Host.QueryResults = []string{doorRow("contact"), cred, spk,
		`[{"opk_id":"o1","x25519_opk_pub":"ox","mlkem_opk_pub":"om"}]`}
	oh.Host.TxResults = []string{spent, spent,
		`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":0},{"rows_affected":0},{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, body(`,"claim_prekeys":true,"device_ids":["ios-a"]`))
	// MUTATION: the claim charged nothing — a contact drains a pool through
	// its door without bound.
	if !strings.Contains(oh.Host.TxOps[1], `"dep:claim:`+door+`"`) {
		t.Fatalf("the door's claim budget: %v", oh.Host.TxOps)
	}
	// A message claim spends nothing of the call budget.
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), `"ringk:`) {
		t.Fatalf("a message claim on the call budget: %v", oh.Host.TxOps)
	}
	if !strings.Contains(out, `"opk":{"opk_id":"o1"`) || !strings.Contains(out, `"opk_exhausted":false`) {
		t.Fatalf("a key claimed: %s", out)
	}
}

func TestKeys_theCallPoolIsServedAndClaimedThroughTheDoor(t *testing.T) {
	open("contact")
	oh.Host.BatchResults[1] = oh.BatchOf(
		[]interface{}{map[string]interface{}{"device_id": "ios-a"}},
		[]interface{}{map[string]interface{}{"device_id": "ios-a", "mailbox_id": mboxA}},
	)
	oh.Host.QueryResults = []string{doorRow("contact"), cred, spk,
		`[{"opk_id":"o9","x25519_opk_pub":"ox","mlkem_opk_pub":"om"}]`}
	oh.Host.TxResults = []string{spent, spent,
		`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":0},{"rows_affected":0},{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, bodyOf("call", `,"claim_prekeys":true,"device_ids":["ios-a"]`))
	// MUTATION: the message pool served (or claimed) for a call — the call's
	// handshake is answered from the wrong pool, or a DM's key is spent on it.
	if !strings.Contains(out, `"pool":"call"`) || !strings.Contains(out, `"opk":{"opk_id":"o9"`) {
		t.Fatalf("the call pool's bundle and its claimed key: %s", out)
	}
	asked := false
	for _, q := range oh.Host.Queries {
		if q.Query == oh.PrekeyCandidatesSQL && strings.Contains(q.Args, `"call"`) {
			asked = true
		}
	}
	if !asked {
		t.Fatalf("the candidates read of the call pool: %v", oh.Host.Queries)
	}
}

// A call key's claim is charged where a ring is: the door into the device's
// mailbox, 20 an hour, just before the key is spent; never the message budget.
func TestKeys_aCallClaimIsChargedPerDoorIntoTheMailbox(t *testing.T) {
	claimTx := `{"committed":true,"results":[{"rows_affected":1},{"rows_affected":0},{"rows_affected":0},{"rows_affected":0}]}`
	callOpen := func() {
		open("contact")
		oh.Host.ClockMs = 1790000000000
		oh.Host.BatchResults[1] = oh.BatchOf(
			[]interface{}{map[string]interface{}{"device_id": "ios-a"}},
			[]interface{}{map[string]interface{}{"device_id": "ios-a", "mailbox_id": mboxA}},
		)
		oh.Host.QueryResults = []string{doorRow("contact"), cred, spk,
			`[{"opk_id":"o9","x25519_opk_pub":"ox","mlkem_opk_pub":"om"}]`}
	}
	callOpen()
	oh.Host.TxResults = []string{spent, spent, claimTx}
	out := oh.RunMain(t, main, bodyOf("call", `,"claim_prekeys":true,"device_ids":["ios-a"]`))
	if !strings.Contains(out, `"opk":{"opk_id":"o9"`) {
		t.Fatalf("a key claimed: %s", out)
	}
	key := "ringk:" + door + ":" + mboxA
	var spend []oh.TxOp
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, `"`+key+`"`) {
			var batch struct {
				Ops []oh.TxOp `json:"ops"`
			}
			if err := json.Unmarshal([]byte(raw), &batch); err != nil {
				t.Fatal(err)
			}
			spend = batch.Ops
		}
	}
	// MUTATION: one key per door — a person with two devices is called ten times an hour.
	if len(spend) != 2 || spend[1].Args[1] != key || spend[1].Args[6] != float64(oh.DoorCallKeyClaimsPerHour) {
		t.Fatalf("the door into the mailbox, %d an hour: %v", oh.DoorCallKeyClaimsPerHour, spend)
	}
	// Its own commit prunes the key at the hour, as a ring stamp's does.
	if spend[0].Args[0] != key || spend[0].Args[1] != float64(1790000000000/60000*60000-oh.RingStampsKeep) {
		t.Fatalf("pruned at the hour: %v", spend[0])
	}
	// MUTATION: the shared key — a call spends a message's budget.
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), `"dep:claim:`) {
		t.Fatalf("a call claim on the message budget: %v", oh.Host.TxOps)
	}

	// Over the budget: RATE_LIMITED by its name, with the wait, and no key spent.
	callOpen()
	oh.Host.QueryResults = append(oh.Host.QueryResults[:3], `{"rows":[{"looked_up_at":1789999800000}]}`)
	oh.Host.TxResults = []string{spent, `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`}
	out = oh.RunMain(t, main, bodyOf("call", `,"claim_prekeys":true,"device_ids":["ios-a"]`))
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"door_key_claim_budget"`) ||
		!strings.Contains(out, `"retry_after"`) {
		t.Fatalf("the claim budget refuses by name: %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "one_time_prekeys") || strings.Contains(out, `"opk"`) {
		t.Fatalf("no key spent over the budget: %s %v", out, oh.Host.TxOps)
	}
}

// A device that is not published is not charged: a made-up id leaves no stamp.
func TestKeys_anUnpublishedDeviceIsNotCharged(t *testing.T) {
	open("contact")
	oh.Host.BatchResults[1] = oh.BatchOf(
		[]interface{}{map[string]interface{}{"device_id": "ios-a"}},
		[]interface{}{},
	)
	oh.Host.QueryResults = []string{doorRow("contact"), cred, spk}
	oh.Host.TxResults = []string{spent}
	out := oh.RunMain(t, main, bodyOf("call", `,"claim_prekeys":true,"device_ids":["ios-a"]`))
	// MUTATION: charged before the bundle — every made-up device id a stamp.
	if !strings.Contains(out, `"not_published":"no_mailbox"`) || strings.Contains(strings.Join(oh.Host.TxOps, "\n"), `"ringk:`) {
		t.Fatalf("named in its place, nothing charged: %s %v", out, oh.Host.TxOps)
	}
}

func TestKeys_aClaimingReadNamesExactlyOneDevice(t *testing.T) {
	for _, pool := range []string{"msg", "call"} {
		for _, ids := range []string{``, `,"device_ids":["ios-a","px-b"]`} {
			open("contact")
			out := oh.RunMain(t, main, bodyOf(pool, `,"claim_prekeys":true`+ids))
			// MUTATION: accepted — one unit, a key of every device.
			if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"device_ids"`) ||
				strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "user_lookups") {
				t.Fatalf("%s %q: refused, nothing charged: %s %v", pool, ids, out, oh.Host.TxOps)
			}
		}
	}
	// A read that claims nothing may name any devices, or none.
	open("contact")
	if out := oh.RunMain(t, main, body(``)); strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("a plain read: %s", out)
	}
}

func TestKeys_theDoorsRefusals(t *testing.T) {
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"pool":"msg"}`); !strings.Contains(out, "DOOR_OP_NEEDS_CAP_SOCKET") {
		t.Fatalf("no grant: %s", out)
	}
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	if out := oh.RunMain(t, main, body("")); !strings.Contains(out, "DOOR_CLOSED") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a closed door spends nothing: %s", out)
	}
	open("contact")
	// MUTATION: a token taken on a contact door — the shape the intro path
	// spends silently accepted where it means nothing.
	if out := oh.RunMain(t, main, body(`,"intro_token":{"e":202611,"t":"x","y":"y"}`)); !strings.Contains(out, "INTRO_TOKEN_UNEXPECTED") {
		t.Fatalf("a contact door takes no token: %s", out)
	}
	open("intro")
	// MUTATION: an intro door read with no token — a stranger reads any
	// account's keys for free.
	if out := oh.RunMain(t, main, body("")); !strings.Contains(out, "INTRO_TOKEN_REQUIRED") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an intro door takes a token: %s", out)
	}
	oh.ResetHost()
	// MUTATION: a request with no pool (or one the door does not serve) served
	// anyway — a claim spends a one-time prekey of a pool the server guessed.
	for _, b := range []string{bodyOf("", ""), bodyOf("sig", ""), body(`,"after_roster_version":-1`), body(`,"device_ids":["a","a"]`), body(`,"device_ids":["a","b","c","d","e","f"]`)} {
		if out := oh.RunMain(t, main, b); !strings.Contains(out, "VALIDATION_FAILED") {
			t.Fatalf("%s: %s", b, out)
		}
	}
}

func TestKeys_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-keys-ops.json", []oh.OpsVectorEntry{
		{Name: "door", Kind: "query", SQL: oh.DoorRowSQL},
		{Name: "intro bind", Kind: "exec", SQL: oh.IntroBindSQL},
		{Name: "intro spend", Kind: "query", SQL: oh.IntroSpendRowSQL},
		{Name: "roster links", Kind: "query", SQL: oh.RosterLinksSQL},
		{Name: "devices", Kind: "query", SQL: devicesSQL},
		{Name: "mailboxes", Kind: "query", SQL: mailboxesSQL},
		{Name: "credential", Kind: "query", SQL: oh.KeyCredentialSQL},
		{Name: "signed prekey", Kind: "query", SQL: oh.SignedPrekeySQL},
		{Name: "prekey candidates", Kind: "query", SQL: oh.PrekeyCandidatesSQL},
		{Name: "prekey claim", Kind: "exec", SQL: oh.PrekeyClaimSQL},
	})
}

// One intro token buys one first contact's reads of the door, no more: counted against the token before the door's
// budgets, so a stranger with one token neither exhausts the door's reads for
// every other first contact nor drains the account's one-time prekeys.
func TestKeys_anIntroTokenReadsWhatOneFirstContactReads(t *testing.T) {
	clock := time.Date(2026, 11, 8, 12, 0, 0, 0, time.UTC).UnixMilli()
	epoch := oh.IntroKeyEpoch(clock)
	nonce := make([]byte, introvoprf.NonceBytes)
	for i := range nonce {
		nonce[i] = 7
	}
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 0x5a
	}
	stub := func(s []byte, e uint32, input []byte) ([]byte, error) {
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], e)
		sum := sha512.Sum512(append(append(append([]byte{}, s...), b[:]...), input...))
		return sum[:], nil
	}
	evaluateIntro = stub
	y, _ := stub(seed, epoch, introvoprf.TokenInput(epoch, nonce))
	hash := introvoprf.TokenHash(introvoprf.TokenInput(epoch, nonce))
	tok := fmt.Sprintf(`,"intro_token":{"e":%d,"t":"%s","y":"%s"}`, epoch,
		base64.StdEncoding.EncodeToString(nonce), base64.StdEncoding.EncodeToString(y))
	bound := fmt.Sprintf(`{"rows":[{"door_id":"%s","uses":0,"first_spent_min":%d}]}`, door, clock/60000)

	// within the token's counts: the token is charged its read and its one
	// claimed device first, then the door
	open("intro")
	oh.Host.ClockMs = clock
	oh.Host.Secrets[oh.IntroSeedSecret] = strings.Repeat("5a", 32)
	oh.Host.QueryResults = []string{doorRow("intro"), bound, cred, spk,
		`[{"opk_id":"o1","x25519_opk_pub":"ox","mlkem_opk_pub":"om"}]`}
	oh.Host.BatchResults[1] = oh.BatchOf(
		[]interface{}{map[string]interface{}{"device_id": "ios-a"}},
		[]interface{}{map[string]interface{}{"device_id": "ios-a", "mailbox_id": mboxA}},
	)
	oh.Host.TxResults = []string{oh.TxAuto, spent, spent, spent, spent,
		`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":0},{"rows_affected":0},{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, body(`,"claim_prekeys":true,"device_ids":["ios-a"]`+tok))
	if !strings.Contains(out, `"opk":{"opk_id":"o1"`) {
		t.Fatalf("a first contact's claiming read: %s", out)
	}
	tx := strings.Join(oh.Host.TxOps, "\n")
	reads, claims, doorKeys := strings.Index(tx, `"dep:tokr:`+hash+`"`), strings.Index(tx, `"dep:tokc:`+hash+`"`), strings.Index(tx, `"dep:keys:`+door+`"`)
	// MUTATION: the token's counts dropped, or charged after the door's — one
	// token reads the door's whole hour.
	if reads < 0 || claims < 0 || doorKeys < 0 || reads > doorKeys || claims > doorKeys {
		t.Fatalf("the token's read and claim, before the door's budget: %v", oh.Host.TxOps)
	}
	if !strings.Contains(oh.Host.TxOps[2], fmt.Sprintf(`[1,"dep:tokc:%s"`, hash)) ||
		!strings.Contains(oh.Host.TxOps[2], fmt.Sprintf(`,1,%d,`, oh.IntroTokenClaims)) {
		t.Fatalf("one device claimed, against the token's %d: %s", oh.IntroTokenClaims, oh.Host.TxOps[2])
	}
	if !strings.Contains(oh.Host.TxOps[1], fmt.Sprintf(`,1,%d,`, oh.IntroTokenKeyReads)) {
		t.Fatalf("one read, against the token's %d: %s", oh.IntroTokenKeyReads, oh.Host.TxOps[1])
	}

	// past the token's reads: INTRO_TOKEN_SPENT, and the door's budgets untouched
	for name, results := range map[string][]string{
		"reads":  {oh.TxAuto, `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`},
		"claims": {oh.TxAuto, spent, `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`},
	} {
		open("intro")
		oh.Host.ClockMs = clock
		oh.Host.Secrets[oh.IntroSeedSecret] = strings.Repeat("5a", 32)
		oh.Host.QueryResults = []string{doorRow("intro"), bound, `{"rows":[]}`}
		oh.Host.TxResults = results
		out := oh.RunMain(t, main, body(`,"claim_prekeys":true,"device_ids":["ios-a"]`+tok))
		// MUTATION: a token past its count read on — the door's 120 an hour
		// are one stranger's.
		if !strings.Contains(out, `"code":"INTRO_TOKEN_SPENT"`) || !strings.Contains(out, `"reason":"intro_token_reads"`) {
			t.Fatalf("%s: the token has read its first contact: %s", name, out)
		}
		if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), `"dep:keys:`) || strings.Contains(out, `"devices"`) {
			t.Fatalf("%s: nothing of the door's spent, nothing served: %v", name, oh.Host.TxOps)
		}
	}
}
