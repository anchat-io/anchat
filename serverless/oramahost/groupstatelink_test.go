//go:build !wasip1

// A departure carries its signed group state link: the link claims its
// position in the departure's own transaction, so a taken position rolls the
// whole departure back.
package oramahost

import (
	"strings"
	"testing"
)

func TestGroupStateLink_validNeedsEveryFieldAndAPositionPastGenesis(t *testing.T) {
	ok := GroupStateLink{Seq: 3, LinkBlob: "b", AuthorSig: "s", CreatedAt: "t"}
	if !ok.Valid() {
		t.Fatal("a complete link past genesis must be valid")
	}
	for _, bad := range []GroupStateLink{
		{Seq: 0, LinkBlob: "b", AuthorSig: "s", CreatedAt: "t"}, // genesis is create-group's
		{Seq: 3, AuthorSig: "s", CreatedAt: "t"},
		{Seq: 3, LinkBlob: "b", CreatedAt: "t"},
		{Seq: 3, LinkBlob: "b", AuthorSig: "s"},
	} {
		if bad.Valid() {
			t.Fatalf("%+v must not be valid", bad)
		}
	}
}

func TestInsertGroupStateLinkOp_aTakenPositionFailsTheStatement(t *testing.T) {
	op := InsertGroupStateLinkOp("g1", "me", GroupStateLink{Seq: 4, LinkBlob: "b", AuthorSig: "s", CreatedAt: "t"})
	// No conflict clause: the failure is what rolls the departure back with it.
	if strings.Contains(strings.ToUpper(op.SQL), "ON CONFLICT") || strings.Contains(strings.ToUpper(op.SQL), "OR IGNORE") {
		t.Fatalf("a taken position must fail, not be skipped: %s", op.SQL)
	}
	if len(op.Args) != 6 || op.Args[0] != "g1" || op.Args[1] != int64(4) || op.Args[3] != "me" || op.Args[4] != "s" {
		t.Fatalf("unexpected args: %v", op.Args)
	}
}

func TestLinkPositionOf_oursNeedsTheAuthorAndTheSignature(t *testing.T) {
	cases := []struct {
		name string
		rows []linkHolder
		want LinkPosition
	}{
		{"free", nil, PositionFree},
		{"ours", []linkHolder{{AuthorUserID: "me", AuthorSig: "sig"}}, PositionOurs},
		{"another member's link", []linkHolder{{AuthorUserID: "bob", AuthorSig: "other"}}, PositionTaken},
		// Every member has seen the signature; it must not let another caller
		// pass as the link's author.
		{"our signature, someone else calling", []linkHolder{{AuthorUserID: "bob", AuthorSig: "sig"}}, PositionTaken},
	}
	for _, c := range cases {
		if got := linkPositionOf(c.rows, "me", "sig"); got != c.want {
			t.Fatalf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
}

// An admission's answer names the link the server holds, by its
// position and the SHA-256 (hex) of its author_sig as carried.
func TestHeldAnswerNamesTheLink(t *testing.T) {
	got := GroupStateLink{Seq: 4, AuthorSig: "sig"}.HeldAnswer()
	if got["seq"] != int64(4) ||
		got["author_sig_sha256"] != "a543997d84f12798350c09bdef2cdb171bf41ed3e4a5f808af2feb0c56263009" {
		t.Fatalf("HeldAnswer = %v", got)
	}
}
