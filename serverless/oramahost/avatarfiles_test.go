//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

const avatarCID = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"

// The unpin of a replaced avatar: it releases only a file its
// owner claimed, nothing while the owner shows it again, and keeps a file
// another holds — dropping only the owner's own claim.
func TestUnpinSuperseded_releasesOnlyWhatItsOwnerClaimed(t *testing.T) {
	run := func(owned, shows, used int) (unpinned, dropped bool) {
		ResetHost()
		cachedStorageJwt = ""
		Host.Secrets["STORAGE_GATEWAY_URL"] = "https://ns.example"
		Host.Secrets["STORAGE_NS_API_KEY"] = "k"
		token, _ := json.Marshal(map[string]interface{}{"status": 200, "body": `{"access_token":"jwt"}`})
		ok, _ := json.Marshal(map[string]interface{}{"status": 200, "body": `{}`})
		Host.HTTPResults = []string{string(token), string(ok)}
		row, _ := json.Marshal(map[string]interface{}{"owned": owned, "shows": shows, "used": used})
		Host.QueryResults = []string{`{"rows":[` + string(row) + `],"error":""}`}
		Host.ExecuteResults = []string{`{"rows_affected":1}`}
		if err := unpinSuperseded(avatarCID, "user:u1"); err != nil {
			t.Fatal(err)
		}
		for _, e := range Host.Executes {
			if strings.Contains(e.Query, "DELETE FROM avatar_files WHERE cid = ? AND owner = ?") {
				dropped = true
			}
		}
		return len(Host.HTTPResults) == 0, dropped
	}

	// MUTATION: a file never claimed released — any account names another's
	// attachment as its avatar, replaces it, and the file is gone.
	if u, d := run(0, 0, 0); u || d {
		t.Fatalf("a file never this owner's: nothing released; unpinned %v dropped %v", u, d)
	}
	// MUTATION: unpinned while the owner shows it again.
	if u, d := run(1, 1, 0); u || d {
		t.Fatalf("a file set back: kept; unpinned %v dropped %v", u, d)
	}
	// MUTATION: unpinned while another group shows it — its avatar is gone.
	if u, d := run(1, 0, 1); u || !d {
		t.Fatalf("a file another holds: kept, this owner's claim dropped; unpinned %v dropped %v", u, d)
	}
	// MUTATION: the claim left behind — a row for a file that is gone.
	if u, d := run(1, 0, 0); !u || !d {
		t.Fatalf("a file nobody else holds: released with its claim; unpinned %v dropped %v", u, d)
	}
}

// Each rule is a statement that fails on a key only where it is broken, and
// writes or checks nothing for a write its guard refused.
func TestClaimAvatarOps_areHeldToTheWrite(t *testing.T) {
	applied := Cond{SQL: `EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`, Args: []interface{}{"k"}}
	ops := ClaimAvatarOps(avatarCID, "user:u1", applied)
	// A claim and the one check: no attachment can name an avatar since
	// migration 0309 (a stored file id is never a content id).
	if len(ops) != 2 {
		t.Fatalf("a claim and one check; got %d", len(ops))
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "attachment_files") || strings.Contains(op.SQL, "file_claims") {
			t.Fatalf("no attachment table is read for an avatar: %s", op.SQL)
		}
	}
	// A group's file is a public image several groups may show; a user's is
	// its own alone.
	if !strings.Contains(ClaimAvatarOps(avatarCID, "conversation:g1", applied)[1].SQL, "owner LIKE 'user:%'") {
		t.Fatal("a group's claim fails only on a user's file")
	}
	for _, op := range ops {
		// MUTATION: a statement not held to the write — a refused edit claims
		// a file, or fails on a check it was never to make.
		if !strings.Contains(op.SQL, applied.SQL) || op.Args[len(op.Args)-1] != "k" {
			t.Fatalf("held to the write: %s %v", op.SQL, op.Args)
		}
	}
	if AvatarCID("https://nft.example/1.png") != "" || AvatarCID("ipfs://"+avatarCID) != avatarCID {
		t.Fatal("an avatar names a file only by a content id, bare or ipfs://")
	}
}

// The avatar rules as shared vectors (tests/vectors/avatar-files-ops.json),
// RUN against a real SQLite by tests/specs/avatar-files-sql.test.ts. The
// write's guard is a stand-in (`? = 1`, its arg the case's): 1 a write that
// applies, 0 one its guard refused. Regenerate after a deliberate change:
// WRITE_AVATAR_FILES_VECTORS=1 go test -count=1 -run TestAvatarFiles_vectors .
// The supersede moves only the account's OWN claim of the named file, and
// only where the write applied; a re-claim drops the account's own release row
// first; the vanish moves every claim.
func TestSupersedeAvatarOps_moveOnlyTheOwnersOwnClaim(t *testing.T) {
	applied := Cond{SQL: `EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`, Args: []interface{}{"k"}}
	op := SupersedeAvatarOps(avatarCID, "user:u1", applied)[0]
	// MUTATION: the owner term dropped — an account releases another's claim.
	if !strings.Contains(op.SQL, "WHERE cid = ? AND owner = ?") || !strings.Contains(op.SQL, applied.SQL) ||
		op.Args[0] != "release:user:u1" || op.Args[1] != avatarCID || op.Args[2] != "user:u1" {
		t.Fatalf("moved to the release owner, from this owner alone: %s %v", op.SQL, op.Args)
	}
	re := ReclaimAvatarOps(avatarCID, "user:u1", applied)
	if len(re) != 3 || !strings.HasPrefix(re[0].SQL, "DELETE FROM avatar_files") || re[0].Args[1] != "release:user:u1" {
		t.Fatalf("a re-claim drops the owner's own release row, then claims: %v", re)
	}
	if AvatarReleaseOwner("conversation:g1") != "release:conversation:g1" {
		t.Fatal("one rule for every owner")
	}
}

func TestAvatarFiles_vectors(t *testing.T) {
	applies := Cond{SQL: `? = 1`, Args: []interface{}{1}}
	refused := Cond{SQL: `? = 1`, Args: []interface{}{0}}
	type vector struct {
		Name string `json:"name"`
		Ops  []DBOp `json:"ops"`
	}
	got := []vector{
		{"user-1 claims", ClaimAvatarOps(avatarCID, "user:user-1", applies)},
		{"user-2 claims", ClaimAvatarOps(avatarCID, "user:user-2", applies)},
		{"user-2 claims, refused", ClaimAvatarOps(avatarCID, "user:user-2", refused)},
		{"is it in use", []DBOp{Query(`SELECT `+avatarInUseSQL(`?`)+` AS n`, avatarCID)}},
		{"group-1 claims", ClaimAvatarOps(avatarCID, "conversation:group-1", applies)},
		{"group-2 claims", ClaimAvatarOps(avatarCID, "conversation:group-2", applies)},
		{"user-1 unpin state", []DBOp{unpinStateQuery(avatarCID, "user:user-1")}},
		{"user-1 drops its claim", []DBOp{dropClaimOp(avatarCID, "user:user-1")}},
		{"group-1 unpin state", []DBOp{unpinStateQuery(avatarCID, "conversation:group-1")}},
		{"group-1 drops its claim", []DBOp{dropClaimOp(avatarCID, "conversation:group-1")}},
		{"user-1 replaced avatars", []DBOp{replacedAvatarsQuery("user:user-1", 21)}},
		// A user's claim IS what it shows; a superseded or vanished one is
		// moved to the release owner, which the job lets go of.
		{"user-1 supersedes", SupersedeAvatarOps(avatarCID, "user:user-1", applies)},
		{"user-1 supersedes, refused", SupersedeAvatarOps(avatarCID, "user:user-1", refused)},
		{"user-1 reclaims", ReclaimAvatarOps(avatarCID, "user:user-1", applies)},
		{"user-1 vanishes", []DBOp{ReleaseAllAvatarsOp("user:user-1")}},
		{"release-1 unpin state", []DBOp{unpinStateQuery(avatarCID, "release:user:user-1")}},
		{"release-1 drops its claim", []DBOp{dropClaimOp(avatarCID, "release:user:user-1")}},
		{"group-1 replaced avatars", []DBOp{replacedAvatarsQuery("conversation:group-1", 21)}},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := "../../tests/vectors/avatar-files-ops.json"
	if os.Getenv("WRITE_AVATAR_FILES_VECTORS") == "1" {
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
		t.Fatal("the avatar rules changed: run tests/specs/avatar-files-sql against them — " +
			"WRITE_AVATAR_FILES_VECTORS=1 go test -count=1 -run TestAvatarFiles_vectors .")
	}
}
