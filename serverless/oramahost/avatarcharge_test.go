package oramahost

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// A group avatar's charge follows the group, carried by its owner. The rule is one statement (groupAvatarRechargeSQL), RUN against a real
// SQLite by tests/specs/group-avatar-charge-sql.test.ts from the vectors below;
// these tests hold its scope, its condition and its place in every commit that
// ends a role.

func TestGroupAvatarChargeOp_isScopedAndHeldToTheWrite(t *testing.T) {
	applied := Cond{SQL: `EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`, Args: []interface{}{"k"}}
	op := GroupAvatarChargeOp("g1", applied)
	// MUTATION: the group term dropped — one group's departure moves the
	// charges of every group the departed account set an avatar in.
	if !strings.Contains(op.SQL, "AND avatar_files.owner = ? AND "+applied.SQL) || op.Args[0] != "conversation:g1" {
		t.Fatalf("scoped to the group's own rows: %s %v", op.SQL, op.Args)
	}
	// MUTATION: not held to the write — a refused removal moves a charge.
	if op.Args[len(op.Args)-1] != "k" {
		t.Fatalf("held to the write: %v", op.Args)
	}
	u := GroupAvatarChargesOfUserOp("user-1", Always())
	// MUTATION: the account term dropped — a vanish re-charges every group's rows.
	if !strings.Contains(u.SQL, "AND avatar_files.charged_to = ? AND 1") || u.Args[0] != "user-1" {
		t.Fatalf("scoped to the account's charges: %s %v", u.SQL, u.Args)
	}
	// A user's claim (a profile avatar, measured, never counted) and a release
	// row are never charged by this statement.
	if !strings.Contains(op.SQL, "avatar_files.owner LIKE 'conversation:%' AND avatar_files.charged_to IS NOT NULL") {
		t.Fatalf("only a group's charged rows: %s", op.SQL)
	}
}

// indexOfSQL is the first statement of `ops` whose SQL holds `frag`, -1 for none.
func indexOfSQL(ops []DBOp, frag string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, frag) {
			return i
		}
	}
	return -1
}

func TestGroupAvatarCharge_isMovedInEveryCommitThatEndsARole(t *testing.T) {
	where := Cond{SQL: `? = 1`, Args: []interface{}{1}}
	recharge := "UPDATE avatar_files\n\t   SET charged_to ="

	// A hand-over: the old owner leaves, its charges go to the new owner.
	h := OwnerHandoverOps("g1", "owner", "admin", "t", where)
	left := indexOfSQL(h, "SET left_at = ?, role = 'MEMBER'")
	// MUTATION: the move dropped from the hand-over — the old owner, gone from
	// the group, stays charged for a file it cannot release.
	// MUTATION: the move placed before the old owner's row is left — it reads
	// the old owner as still standing, and moves nothing.
	if at := indexOfSQL(h, recharge); at < 0 || left < 0 || at < left || h[at].Args[0] != "conversation:g1" {
		t.Fatalf("a hand-over moves the group's charges after the old owner left: at %d, left %d", at, left)
	}

	// A delete: the group's rows are charged to nobody, after its tombstone.
	d := ConversationDeleteOps("g1", "t", where)
	tomb := indexOfSQL(d, "UPDATE conversations SET status = 'DELETED'")
	// MUTATION: the release dropped from the delete — a deleted group's avatar
	// stays counted against the owner until the release job runs.
	if at := indexOfSQL(d, recharge); at < 0 || at < tomb || d[at].Args[0] != "conversation:g1" {
		t.Fatalf("a delete releases the group's charges after its tombstone: at %d, tombstone %d", at, tomb)
	}
}

// The rule as shared vectors (tests/vectors/group-avatar-charge-ops.json). The
// write's guard is a stand-in (`? = 1`): 1 applies, 0 refused. Regenerate after
// a deliberate change:
// WRITE_GROUP_AVATAR_CHARGE_VECTORS=1 go test -count=1 -run TestGroupAvatarCharge_vectors .
func TestGroupAvatarCharge_vectors(t *testing.T) {
	applies := Cond{SQL: `? = 1`, Args: []interface{}{1}}
	refused := Cond{SQL: `? = 1`, Args: []interface{}{0}}
	type vector struct {
		Name string `json:"name"`
		Ops  []DBOp `json:"ops"`
	}
	got := []vector{
		{"group-1 recharges", []DBOp{GroupAvatarChargeOp("group-1", applies)}},
		{"group-1 recharges, refused", []DBOp{GroupAvatarChargeOp("group-1", refused)}},
		{"user-1 recharges", []DBOp{GroupAvatarChargesOfUserOp("user-1", applies)}},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := "../../tests/vectors/group-avatar-charge-ops.json"
	if os.Getenv("WRITE_GROUP_AVATAR_CHARGE_VECTORS") == "1" {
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
		t.Fatal("the group avatar charge changed: run tests/specs/group-avatar-charge-sql against it — " +
			"WRITE_GROUP_AVATAR_CHARGE_VECTORS=1 go test -count=1 -run TestGroupAvatarCharge_vectors .")
	}
}
