//go:build !wasip1

// The gateway refuses a group state link no member would accept.
//
// `tests/vectors/group-state-chain.json` is written by the TS suite
// (tests/specs/group-state-vectors.test.ts) and read here unchanged: the same
// bytes, the same hashes, and — for every link a member refuses — the same
// refusal.
//
// RULE FOR THIS FILE: every case traces to the contract in groupstateguard.go
// — a link an honest client writes is written, a link a member refuses is not.
package oramahost

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type groupStateWireCandidate struct {
	ConversationID string `json:"conversation_id"`
	CallerUserID   string `json:"caller_user_id"`
	Seq            int64  `json:"seq"`
	LinkBlob       string `json:"link_blob"`
	AuthorSig      string `json:"author_sig"`
	CreatedAt      string `json:"created_at"`
}

func (w groupStateWireCandidate) candidate() GroupStateCandidate {
	return GroupStateCandidate{
		ConversationID: w.ConversationID, CallerUserID: w.CallerUserID, Seq: w.Seq,
		LinkBlob: w.LinkBlob, AuthorSig: w.AuthorSig, CreatedAt: w.CreatedAt,
	}
}

type groupStateVectors struct {
	Published    map[string]string `json:"published"`
	VanishProofs map[string]string `json:"vanish_proofs"`
	Links        []struct {
		groupStateWireCandidate
		CanonicalHex string `json:"canonical_hex"`
		HashHex      string `json:"hash_hex"`
		Change       string `json:"change"`
	} `json:"links"`
	Refused []struct {
		Name          string                  `json:"name"`
		Prefix        int                     `json:"prefix"`
		Candidate     groupStateWireCandidate `json:"candidate"`
		Reason        string                  `json:"reason"`
		ClientRefuses bool                    `json:"client_refuses"`
	} `json:"refused"`
}

func loadGroupStateVectors(t *testing.T) groupStateVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "group-state-chain.json"))
	if err != nil {
		t.Fatalf("read shared vectors: %v", err)
	}
	var v groupStateVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("decode shared vectors: %v", err)
	}
	if len(v.Links) == 0 || len(v.Refused) == 0 {
		t.Fatal("the vectors hold no links or no refused cases")
	}
	return v
}

func (v groupStateVectors) published(t *testing.T) map[string][]byte {
	out := map[string][]byte{}
	for id, k := range v.Published {
		out[id] = mustB64(t, k)
	}
	return out
}

// prefixHead is the link a candidate judged on the first n links extends.
func (v groupStateVectors) prefixHead(t *testing.T, n int) *GroupStateFields {
	if n == 0 {
		return nil
	}
	f, err := ParseGroupStateFields(v.Links[n-1].LinkBlob)
	if err != nil {
		t.Fatalf("parse honest link %d: %v", n-1, err)
	}
	return &f
}

// judge runs the guard's checks as GuardGroupStateLink does, on what the
// gateway would read: the link at seq-1 is the prefix's head only when that is
// the position the candidate names.
func (v groupStateVectors) judge(t *testing.T, c GroupStateCandidate, prefix int) string {
	link, sig, reason := ReadGroupStateCandidate(c)
	if reason != "" {
		return reason
	}
	prev := v.prefixHead(t, prefix)
	if prev != nil && prev.Seq != link.Seq-1 {
		prev = nil
	}
	return JudgeGroupStateLink(link, sig, prev, v.published(t), v.vanished(t))
}

// vanished stands in for the guard's vanish record: a proof holds when it is
// the one the vectors say the server holds for that account.
func (v groupStateVectors) vanished(t *testing.T) VanishProofHolds {
	return func(proof []byte, userID string) bool {
		held, ok := v.VanishProofs[userID]
		return ok && BytesEqual(mustB64(t, held), proof)
	}
}

func TestGroupStateVectors_eachHonestLinkMakesTheChangeItNames(t *testing.T) {
	v := loadGroupStateVectors(t)
	seen := map[string]bool{}
	for i := 1; i < len(v.Links); i++ {
		link, err := ParseGroupStateFields(v.Links[i].LinkBlob)
		if err != nil {
			t.Fatalf("link %d: %v", i, err)
		}
		got := JudgePublicGroupChange(v.prefixHead(t, i).Members, link, v.vanished(t))
		if got != v.Links[i].Change {
			t.Fatalf("link %d: the rule calls it %q, the vectors %q", i, got, v.Links[i].Change)
		}
		seen[got] = true
	}
	for _, c := range []string{ChangeRekey, ChangeAdd, ChangeLeave, ChangeRemoval, ChangeRoleChange, ChangeHandOver, ChangeSuccession} {
		if !seen[c] {
			t.Fatalf("the honest chain never makes a %s", c)
		}
	}
}

func TestGroupStateVectors_aSuccessionNobodyCanJudgeIsRefused(t *testing.T) {
	// MUTATION: no vanish record read treated as a proof that holds.
	v := loadGroupStateVectors(t)
	last := len(v.Links) - 1
	link, sig, reason := ReadGroupStateCandidate(v.Links[last].candidate())
	if reason != "" {
		t.Fatal(reason)
	}
	if got := JudgeGroupStateLink(link, sig, v.prefixHead(t, last), v.published(t), nil); got != LinkRefusedChangeNotAllowed {
		t.Fatalf("a succession with no vanish to hold it to: got %q", got)
	}
}

func TestGroupStateVectors_rebuildToTheSameBytesAndHashes(t *testing.T) {
	v := loadGroupStateVectors(t)
	for i, l := range v.Links {
		f, err := ParseGroupStateFields(l.LinkBlob)
		if err != nil {
			t.Fatalf("link %d: %v", i, err)
		}
		if got := hex.EncodeToString(CanonicalGroupStateLink(f)); got != l.CanonicalHex {
			t.Fatalf("link %d: canonical bytes differ\n got %s\nwant %s", i, got, l.CanonicalHex)
		}
		if got := hex.EncodeToString(GroupStateHash(f)); got != l.HashHex {
			t.Fatalf("link %d: hash differs", i)
		}
	}
}

func TestGroupStateVectors_anHonestChainIsWrittenLinkByLink(t *testing.T) {
	v := loadGroupStateVectors(t)
	for i, l := range v.Links {
		if reason := v.judge(t, l.candidate(), i); reason != "" {
			t.Fatalf("honest link %d refused: %s", i, reason)
		}
	}
}

func TestGroupStateVectors_everyRefusedLinkIsRefusedForItsReason(t *testing.T) {
	defer RegisterOtherTestSuite()()
	v := loadGroupStateVectors(t)
	for _, r := range v.Refused {
		if got := v.judge(t, r.Candidate.candidate(), r.Prefix); got != r.Reason {
			t.Fatalf("%s: got %q, want %q", r.Name, got, r.Reason)
		}
	}
}

func TestLessUTF16_ordersAsJavaScriptDoes(t *testing.T) {
	// UTF-8 puts U+FF61 first; UTF-16 puts the surrogate pair of U+1F600 first.
	if !lessUTF16("\U0001f600astral", "｡wide") || lessUTF16("｡wide", "\U0001f600astral") {
		t.Fatal("members must sort by UTF-16 code unit, as the client signs them")
	}
	if !lessUTF16("ab", "abc") || lessUTF16("abc", "abc") {
		t.Fatal("a prefix sorts first, and nothing is less than itself")
	}
}

// --- The guard as a function sees it: one read batch, then the answer. ---

// guardBatch scripts the guard's one read: the link at seq-1 (nil: none) and
// the published keys.
func guardBatch(prev *string, prevSeq int64, published map[string]string) string {
	prevRows := []map[string]interface{}{}
	if prev != nil {
		prevRows = append(prevRows, map[string]interface{}{"seq": prevSeq, "link_blob": *prev})
	}
	keyRows := []map[string]interface{}{}
	for id, k := range published {
		keyRows = append(keyRows, map[string]interface{}{"user_id": id, "account_public_key": k})
	}
	return BatchOf(prevRows, keyRows)
}

func TestGuardGroupStateLink_writesAnHonestLink(t *testing.T) {
	v := loadGroupStateVectors(t)
	ResetHost()
	Host.BatchResults = []string{guardBatch(&v.Links[0].LinkBlob, 0, v.Published)}

	var ok bool
	ack := RunMain(t, func() { ok = GuardGroupStateLink(v.Links[1].candidate()) }, "")

	if !ok || ack != "" {
		t.Fatalf("an honest link must be written, unanswered; ok=%v ack=%s", ok, ack)
	}
	reads := Host.TxOps
	if len(reads) != 1 || !strings.Contains(reads[0], "seq = ?") || !strings.Contains(reads[0], "account_identities") {
		t.Fatalf("one batch reads the link before and the keys; got %v", reads)
	}
}

func TestGuardGroupStateLink_refusesAndNamesTheReason(t *testing.T) {
	v := loadGroupStateVectors(t)
	ResetHost()
	Host.BatchResults = []string{guardBatch(&v.Links[0].LinkBlob, 0, v.Published)}
	forged := v.Links[1].candidate()
	forged.AuthorSig = base64.StdEncoding.EncodeToString(make([]byte, 64))

	var ok bool
	ack := RunMain(t, func() { ok = GuardGroupStateLink(forged) }, "")

	if ok || !strings.Contains(ack, `"`+ChainLinkRefused+`"`) || !strings.Contains(ack, LinkRefusedBadSignature) {
		t.Fatalf("a link no member accepts is refused, with its reason; ok=%v ack=%s", ok, ack)
	}
	if strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("the same link is refused however often it is sent; ack=%s", ack)
	}
}

func TestGuardGroupStateLink_aChainItCannotReadIsNotAGuess(t *testing.T) {
	v := loadGroupStateVectors(t)
	ResetHost()
	Host.BatchResults = []string{`{"results":[],"error":"leader lost"}`}

	var ok bool
	ack := RunMain(t, func() { ok = GuardGroupStateLink(v.Links[1].candidate()) }, "")

	if ok || !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could-not-read is neither accept nor refuse; ok=%v ack=%s", ok, ack)
	}
}

func TestGuardGroupStateLink_aStoredLinkThatDoesNotParseRefusesWhatExtendsIt(t *testing.T) {
	v := loadGroupStateVectors(t)
	ResetHost()
	junk := "{junk"
	Host.BatchResults = []string{guardBatch(&junk, 0, v.Published)}

	var ok bool
	ack := RunMain(t, func() { ok = GuardGroupStateLink(v.Links[1].candidate()) }, "")

	if ok || !strings.Contains(ack, LinkRefusedChainUnreadable) {
		t.Fatalf("nothing can be built on a link no member can read; ok=%v ack=%s", ok, ack)
	}
}

func TestGuardGroupStateLink_aRefusalBeforeAnyReadReadsNothing(t *testing.T) {
	v := loadGroupStateVectors(t)
	ResetHost()
	c := v.Links[1].candidate()
	c.CallerUserID = "bob"

	var ok bool
	ack := RunMain(t, func() { ok = GuardGroupStateLink(c) }, "")

	if ok || !strings.Contains(ack, LinkRefusedNotThisRequest) || len(Host.TxOps) != 0 {
		t.Fatalf("a link sent by someone other than its author is refused unread; ok=%v ack=%s reads=%v",
			ok, ack, Host.TxOps)
	}
}
