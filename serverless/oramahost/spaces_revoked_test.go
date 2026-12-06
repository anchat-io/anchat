//go:build !wasip1

package oramahost

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// Removing a device frees its Space seats and lets its SFU session
// go in the same action, instead of up to a minute later in space-reap.

const revokedSpaceRow = `[{"space_id":"s-1","conversation_id":"g-1","host_user_id":"host-1","host_tier":"VIP",` +
	`"max_participants":0,"started_at":"2026-10-23T10:00:00.000Z","ends_at":"","ended_at":"","live":1}]`

const revokedMembers = `[{"user_id":"host-1"},{"user_id":"u-a"}]`

// rows is a V2 answer: the rows the statement returned.
func rows(r string) string { return `{"rows":` + r + `}` }

func settleRead(seatKey, session string) string {
	return `[{"seat_key":"` + seatKey + `","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"` + session + `"}]`
}

// scriptRevokedSeat scripts one removed device's seat in one live Space: the
// seats read, the Space, the group's members, and the freed seat owed.
func scriptRevokedSeat() {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{rows(`[{"space_id":"s-1","seat_key":"k-b"}]`), revokedSpaceRow,
		revokedMembers, settleRead("k-b", "did-b")}
	Host.TxResults = []string{TxAuto}
}

// Which seat goes, among a user's devices, other users' seats of the same
// device id, left seats and ended Spaces, is the seats statement's: it is
// EXECUTED in tests/specs/revoked-seats-sql.test.ts (the vector below).
func TestFreeRevokedSeats_bug908_freesTheRevokedSeatAndKicksItsSession(t *testing.T) {
	scriptRevokedSeat()
	freed, owed, err := FreeRevokedSeats("u-a")
	if err != nil || freed != 1 || owed != 0 {
		t.Fatalf("freed=%d owed=%d err=%v", freed, owed, err)
	}
	// MUTATION: the revoked_devices predicate dropped or loosened.
	q := Host.Queries[0]
	for _, want := range []string{
		"p.user_id = ?", "p.left_at IS NULL", "s.ended_at IS NULL",
		"FROM revoked_devices r", "r.user_id = p.user_id AND r.device_id = p.device_id",
	} {
		if !strings.Contains(q.Query, want) {
			t.Fatalf("the seats of removed devices of one user, in live Spaces: missing %q in %s", want, q.Query)
		}
	}
	if q.Args != `["u-a"]` {
		t.Fatalf("scoped to the one user: %s", q.Args)
	}
	// MUTATION: SettleRoom skipped, or a person's kick — the removed device
	// stays in the room, or the account's other device is thrown out too.
	if w := Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-b" ||
		w[0].User != "u-a" || w[0].Room != "s-1" {
		t.Fatalf("the removed device's session alone: %+v", w)
	}
	// MUTATION: reason LEFT or SILENT — the members hear the wrong cause, and
	// SILENT would not free a seat that answered.
	ops := strings.Join(Host.TxOps, "\n")
	if !strings.Contains(ops, "space.participant_left") || !strings.Contains(ops, `REMOVED`) {
		t.Fatalf("space.participant_left with reason REMOVED: %s", ops)
	}
	if !strings.Contains(ops, `k-b`) {
		t.Fatalf("that seat: %s", ops)
	}
	// Settled: the seat is recorded released, by its own left_at.
	if len(Host.Executes) != 1 || !strings.Contains(Host.Executes[0].Query, "SET released_at") ||
		!strings.Contains(Host.Executes[0].Args, `"k-b"`) {
		t.Fatalf("k-b recorded settled: %+v", Host.Executes)
	}
	if len(Host.Publishes) == 0 {
		t.Fatal("the members' devices are woken")
	}
}

func TestFreeRevokedSeats_bug908_twoRevokedDevicesInOneSpace_areFreedAndKickedEachOnItsOwn(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{
		rows(`[{"space_id":"s-1","seat_key":"k-b"},{"space_id":"s-1","seat_key":"k-c"}]`),
		revokedSpaceRow, revokedMembers, settleRead("k-b", "did-b"),
		revokedSpaceRow, revokedMembers, settleRead("k-c", "did-c"),
	}
	Host.TxResults = []string{TxAuto, TxAuto}
	freed, owed, err := FreeRevokedSeats("u-a")
	// MUTATION: the loop stops after the first seat of a Space — the second
	// removed device keeps listening.
	if err != nil || freed != 2 || owed != 0 {
		t.Fatalf("freed=%d owed=%d err=%v", freed, owed, err)
	}
	if w := Host.WebRTC; len(w) != 2 || w[0].Op != "kick_device" || w[0].Device != "did-b" ||
		w[1].Op != "kick_device" || w[1].Device != "did-c" {
		t.Fatalf("each session by its own: %+v", w)
	}
	if len(Host.TxOps) != 2 || !strings.Contains(Host.TxOps[0], "k-b") || !strings.Contains(Host.TxOps[1], "k-c") {
		t.Fatalf("each seat freed by its own commit: %v", Host.TxOps)
	}
	if len(Host.Executes) != 2 {
		t.Fatalf("each recorded settled: %+v", Host.Executes)
	}
}

func TestFreeRevokedSeats_bug908_aKickThatFails_leavesTheSeatFreedAndOwed(t *testing.T) {
	scriptRevokedSeat()
	Host.RejectWebRTC = true
	freed, owed, err := FreeRevokedSeats("u-a")
	// MUTATION: the kick's failure returned — a committed revocation looks
	// failed to its caller. MUTATION: not counted — nobody can tell it is owed.
	if err != nil || freed != 1 || owed != 1 {
		t.Fatalf("freed, and owed: freed=%d owed=%d err=%v", freed, owed, err)
	}
	// MUTATION: recorded released though the kick failed — space-reap never
	// tries it again and the device stays in the room.
	if len(Host.Executes) != 0 {
		t.Fatalf("released_at stays NULL: %+v", Host.Executes)
	}
	if !strings.Contains(strings.Join(Host.Logs, "\n"), "owed") {
		t.Fatalf("a failed kick is logged: %v", Host.Logs)
	}
}

func TestFreeRevokedSeats_bug908_noSeat_noSFUCall(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{rows(`[]`)}
	freed, owed, err := FreeRevokedSeats("u-a")
	if err != nil || freed != 0 || owed != 0 {
		t.Fatalf("freed=%d owed=%d err=%v", freed, owed, err)
	}
	if len(Host.WebRTC) != 0 || len(Host.TxOps) != 0 || len(Host.Executes) != 0 || len(Host.Queries) != 1 {
		t.Fatalf("nothing held: one read, no write, no SFU call: %+v %+v", Host.Queries, Host.WebRTC)
	}
}

func TestFreeRevokedSeats_bug908_aSeatsReadThatFails_isAnError_notNoSeats(t *testing.T) {
	for name, answer := range map[string]string{
		"nothing came back": "",
		"the host's error":  `{"error":"database is locked"}`,
	} {
		ResetHost()
		Host.QueryResults = []string{answer}
		freed, owed, err := FreeRevokedSeats("u-a")
		// MUTATION: the failed read answered (0, 0, nil) — a removed device keeps
		// its seat and the revoke reports nothing owed.
		if err == nil || freed != 0 || owed != 0 {
			t.Fatalf("%s: a read that failed is said: freed=%d owed=%d err=%v", name, freed, owed, err)
		}
		// The host's own classification, not a hand-built one.
		dbErr, ok := err.(*DBError)
		if !ok || !strings.HasPrefix(dbErr.Op, "db_query_v2") || !dbErr.Retryable() {
			t.Fatalf("%s: the classified, retryable error of the read: %#v", name, err)
		}
		if len(Host.WebRTC) != 0 {
			t.Fatalf("%s: no kick on no evidence: %+v", name, Host.WebRTC)
		}
	}
}

func TestFreeRevokedSeats_bug908_aSpaceThatCannotBeRead_isOwed_andTheRestGoOn(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	// Two seats in two Spaces; the first Space's read answers nothing usable.
	Host.QueryResults = []string{
		rows(`[{"space_id":"s-0","seat_key":"k-0"},{"space_id":"s-1","seat_key":"k-b"}]`),
		``,
		revokedSpaceRow, revokedMembers, settleRead("k-b", "did-b"),
	}
	Host.TxResults = []string{TxAuto}
	freed, owed, err := FreeRevokedSeats("u-a")
	// MUTATION: the loop stops, or the unreadable Space counts as nothing.
	if err != nil || freed != 1 || owed != 1 {
		t.Fatalf("one freed, one owed: freed=%d owed=%d err=%v", freed, owed, err)
	}
	if w := Host.WebRTC; len(w) != 1 || w[0].Device != "did-b" {
		t.Fatalf("the readable Space is settled: %+v", w)
	}
}

func TestFreeRevokedSeats_bug908_aSeatFreedMeanwhile_isNotCountedNorKicked(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{rows(`[{"space_id":"s-1","seat_key":"k-b"}]`), revokedSpaceRow, revokedMembers}
	Host.TxResults = []string{TxAutoLost} // space-reap, or the device itself, freed it first
	freed, owed, err := FreeRevokedSeats("u-a")
	if err != nil || freed != 0 || owed != 0 {
		t.Fatalf("freed=%d owed=%d err=%v", freed, owed, err)
	}
	if len(Host.WebRTC) != 0 {
		t.Fatalf("the writer that freed it settles it: %+v", Host.WebRTC)
	}
}

func TestFreeRevokedSeats_bug908_aSeatNotFreed_isOwedToSpaceReap(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{rows(`[{"space_id":"s-1","seat_key":"k-b"}]`), revokedSpaceRow, revokedMembers}
	Host.TxResults = []string{""} // the commit failed
	freed, owed, err := FreeRevokedSeats("u-a")
	if err != nil || freed != 0 || owed != 1 {
		t.Fatalf("not freed, owed: freed=%d owed=%d err=%v", freed, owed, err)
	}
	if len(Host.WebRTC) != 0 {
		t.Fatalf("a seat still held is not settled here: %+v", Host.WebRTC)
	}
}

// The cap is a time budget: a seat costs up to 2.5 s (the Space and members
// read, the commit, SettleRoom's read, kick and mark), and the seats may use
// half of the SHORTEST timeout among the writers that finish through
// FinishRoster (the other half is auth, verifying the link, the roster commit,
// the purge and the announcement).
func TestRevokedSeatsMax_bug908_fitsHalfOfTheShortestWritersTimeout(t *testing.T) {
	minTimeout, shortest := 0, ""
	for _, fn := range []string{"device-revoke", "device-approve", "roster-publish", "recovery-complete"} {
		yaml, err := os.ReadFile(filepath.Join("..", fn, "function.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		m := regexp.MustCompile(`(?m)^timeout:\s*(\d+)\s*$`).FindSubmatch(yaml)
		if m == nil {
			t.Fatalf("%s/function.yaml names no timeout", fn)
		}
		seconds, _ := strconv.Atoi(string(m[1]))
		if minTimeout == 0 || seconds < minTimeout {
			minTimeout, shortest = seconds, fn
		}
	}
	const worstSeatMs = 2500
	// MUTATION: the cap raised - an invocation runs into its deadline partway
	// through the seats, after a roster commit it then cannot acknowledge.
	if RevokedSeatsMax*worstSeatMs > minTimeout*1000/2 {
		t.Fatalf("%d seats at %d ms is past half of %s's %d s", RevokedSeatsMax, worstSeatMs, shortest, minTimeout)
	}
	// And it is the largest value that fits: a cap lowered for no reason
	// leaves a removed device's seat listening until space-reap.
	if (RevokedSeatsMax+1)*worstSeatMs <= minTimeout*1000/2 {
		t.Fatalf("%d would still fit half of %s's %d s", RevokedSeatsMax+1, shortest, minTimeout)
	}
}

func TestFreeRevokedSeats_bug908_atMostRevokedSeatsMaxAreFreed_theRestAreOwed(t *testing.T) {
	const total = RevokedSeatsMax + 5
	ResetHost()
	Host.RowsAffected = 1
	seats := make([]string, 0, total)
	results := []string{}
	txs := []string{}
	for i := 0; i < total; i++ {
		seats = append(seats, fmt.Sprintf(`{"space_id":"s-1","seat_key":"k-%02d"}`, i))
	}
	results = append(results, rows("["+strings.Join(seats, ",")+"]"))
	for i := 0; i < RevokedSeatsMax; i++ {
		results = append(results, revokedSpaceRow, revokedMembers,
			settleRead(fmt.Sprintf("k-%02d", i), fmt.Sprintf("did-%02d", i)))
		txs = append(txs, TxAuto)
	}
	Host.QueryResults = results
	Host.TxResults = txs
	freed, owed, err := FreeRevokedSeats("u-a")
	// MUTATION: no cap - an invocation with many seats runs past its wall-time
	// budget (a seat costs seconds) or its SFU calls partway and loses the rest
	// unsaid.
	if err != nil || freed != RevokedSeatsMax || owed != total-RevokedSeatsMax {
		t.Fatalf("freed=%d owed=%d err=%v", freed, owed, err)
	}
	if len(Host.WebRTC) != RevokedSeatsMax {
		t.Fatalf("%d SFU calls, no more than the cap: %d", RevokedSeatsMax, len(Host.WebRTC))
	}
	if !strings.Contains(strings.Join(Host.Logs, "\n"), "left to space-reap") {
		t.Fatalf("the seats left to space-reap are logged: %v", Host.Logs)
	}
}
