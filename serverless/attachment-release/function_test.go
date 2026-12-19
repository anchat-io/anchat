//go:build !wasip1

// attachment.release: marks the caller's own claims
// released, for the prune's immediate unpin; no storage call here.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRelease_marksTheCallersOwnClaims(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":2}]}`}
	out := oh.RunMain(t, main, `{"attachment_ids":["x1","x2"]}`)
	if out != `{"ok":true,"result":{"released":2}}` {
		t.Fatalf("counted: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE file_claims")
	// MUTATION: the user filter dropped — an account releases another's files.
	if !strings.Contains(ops[0].SQL, "user_id = ?") || !strings.Contains(ops[0].SQL, "released_min IS NULL") ||
		ops[0].Args[1] != "user-1" {
		t.Fatalf("own, unreleased claims: %v", ops)
	}
	// MUTATION: an unpin made in the request — 15-26 s each.
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatal("no storage call")
	}
	for _, b := range []string{`{"attachment_ids":[]}`, `{"attachment_ids":["a","a"]}`} {
		oh.CallerOfDevice()
		if out := oh.RunMain(t, main, b); !strings.Contains(out, `"reason":"attachment_ids"`) {
			t.Fatalf("%s: %s", b, out)
		}
	}
}

// A thumbnail is a claim of its own, named by its stored file id:
// its claim id is the uploader's devices' alone.
func TestRelease_namesAThumbnailByItsFileID(t *testing.T) {
	const thumb = "fedcba9876543210fedcba9876543210"
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":2}]}`}
	out := oh.RunMain(t, main, `{"attachment_ids":["x1"],"file_ids":["`+thumb+`"]}`)
	if out != `{"ok":true,"result":{"released":2}}` {
		t.Fatalf("counted: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE file_claims")
	// MUTATION: the file ids not read — a deleted video's frame stays fetchable.
	if !strings.Contains(ops[0].SQL, "file_id IN") || ops[0].Args[3] != `["`+thumb+`"]` || ops[0].Args[2] != `["x1"]` {
		t.Fatalf("by claim id or by file id: %v", ops)
	}
	for b, reason := range map[string]string{
		`{"file_ids":["x?immediate=true"]}`:                               "file_ids",
		`{"file_ids":["QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"]}`: "file_ids",
		`{"file_ids":["` + thumb + `","` + thumb + `"]}`:                  "file_ids",
		`{"attachment_ids":[],"file_ids":[]}`:                             "attachment_ids",
	} {
		oh.CallerOfDevice()
		if out := oh.RunMain(t, main, b); !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%s: %s", b, out)
		}
	}
}

func TestRelease_vector(t *testing.T) {
	oh.CheckOpsVector(t, "attachment-release-ops.json", []oh.OpsVectorEntry{{Name: "release", Kind: "exec", SQL: releaseSQL}})
}

// The release queues its files for erasure in its own commit and starts the
// eraser: a delete for everyone is gone from the network in seconds, not at the
// next hourly pass.
func TestRelease_queuesItsFilesInTheSameCommitAndStartsTheEraser(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":1}]}`}
	oh.RunMain(t, main, `{"attachment_ids":["x1"]}`)
	// MUTATION: the queue in a commit of its own, or none — a released claim
	// whose file nobody erases.
	ops := oh.CommitWith(t, "UPDATE file_claims SET released_min", "INSERT INTO file_erasures")
	if q := oh.SQLOf(ops, "INSERT INTO file_erasures"); !strings.Contains(q, "user_id = ? AND released_min IS NOT NULL") {
		t.Fatalf("the caller's released claims; got %s", q)
	}
	// MUTATION: no kick — the file waits for the eraser's next minute.
	kicked := false
	for _, p := range oh.Host.Publishes {
		kicked = kicked || p.Topic == oh.EraseKickTopic
	}
	if !kicked {
		t.Fatalf("the eraser started; publishes %v", oh.Host.Publishes)
	}
}

func TestRelease_nothingReleasedStartsNothing(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`}
	oh.RunMain(t, main, `{"attachment_ids":["not-mine"]}`)
	// MUTATION: a kick on every call — anyone's requests naming nothing start
	// erase lanes without end.
	for _, p := range oh.Host.Publishes {
		if p.Topic == oh.EraseKickTopic {
			t.Fatalf("no kick for a release of nothing; publishes %v", oh.Host.Publishes)
		}
	}
}
