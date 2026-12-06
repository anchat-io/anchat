//go:build !wasip1

package oramahost

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"strings"
	"testing"
)

// The bytes a peek key signs, pinned: the extension's signer (Swift) and this
// verifier must build the same ones, and neither can see the other's code.
func TestMailboxPeek_signedBytesVector(t *testing.T) {
	got := hex.EncodeToString(CanonicalMailboxPeek(strings.Repeat("b", 32), 4, 29400000))
	want := "00000016" + hex.EncodeToString([]byte("anchat-mailbox-peek-v1")) +
		"00000020" + strings.Repeat("62", 32) +
		"00000001" + "34" +
		"00000008" + hex.EncodeToString([]byte("29400000"))
	// MUTATION: a field dropped, reordered, or an integer framed as binary —
	// every honest extension's signature stops verifying, or one request's
	// signature serves another.
	if got != want {
		t.Fatalf("the signed bytes:\n got %s\nwant %s", got, want)
	}
	const pinned = "00000016616e636861742d6d61696c626f782d7065656b2d7631" +
		"000000206262626262626262626262626262626262626262626262626262626262626262" +
		"0000000134" +
		"000000083239343030303030"
	if got != pinned {
		t.Fatalf("the pinned vector: %s", got)
	}
}

func TestMailboxPeek_theSignatureCoversEveryFieldTheRequestActsOn(t *testing.T) {
	priv := ed25519.NewKeyFromSeed([]byte(strings.Repeat("s", 32)))
	pub := priv.Public().(ed25519.PublicKey)
	mbox := strings.Repeat("b", 32)
	sig := ed25519.Sign(priv, CanonicalMailboxPeek(mbox, 4, 29400000))
	if !VerifyMailboxPeek(pub, sig, mbox, 4, 29400000) {
		t.Fatal("the request as signed verifies")
	}
	// MUTATION: a field left out of the signed bytes — a captured request is
	// turned into one for another mailbox, another position, or a later minute.
	if VerifyMailboxPeek(pub, sig, strings.Repeat("c", 32), 4, 29400000) ||
		VerifyMailboxPeek(pub, sig, mbox, 5, 29400000) ||
		VerifyMailboxPeek(pub, sig, mbox, 4, 29400001) {
		t.Fatal("a signature serves only the request it signed")
	}
	other := ed25519.NewKeyFromSeed([]byte(strings.Repeat("o", 32))).Public().(ed25519.PublicKey)
	if VerifyMailboxPeek(other, sig, mbox, 4, 29400000) {
		t.Fatal("another key's mailbox")
	}
}

func TestMailboxPeek_theWindowIsFiveMinutesEitherWay(t *testing.T) {
	const now = 29400000
	for at, want := range map[int64]bool{
		now: true, now - 5: true, now + 5: true,
		// MUTATION: the window open on one side — a request captured once
		// reads the mailbox for ever, or a phone's clock ahead is locked out.
		now - 6: false, now + 6: false, 0: false, -1: false,
	} {
		if MailboxPeekInWindow(at, now) != want {
			t.Fatalf("at %d (now %d): want %v", at, now, want)
		}
	}
}

func TestMailboxPeek_aKeyHasOneSpelling(t *testing.T) {
	key := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32)))
	if !ValidMailboxPeekPub(key) {
		t.Fatal("32 bytes, standard base64")
	}
	for name, s := range map[string]string{
		"empty":    "",
		"31 bytes": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 31))),
		"33 bytes": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 33))),
		"url":      base64.URLEncoding.EncodeToString([]byte(strings.Repeat("\xff", 32))),
		"unpadded": strings.TrimRight(key, "="),
		"not text": "not base64 at all!",
		// MUTATION: the re-encoding compare dropped — Go's decoder passes over
		// a line break, so the stored text and the next call's differ for the
		// same key and every launch rewrites it.
		"line break": key[:10] + "\n" + key[10:],
	} {
		if ValidMailboxPeekPub(s) {
			t.Fatalf("%s accepted: %q", name, s)
		}
	}
}

func TestMailboxPeek_budgetKeyIsPrunedWithTheDeliveryPlane(t *testing.T) {
	key := MailboxPeekBudgetKey(strings.Repeat("b", 32))
	// MUTATION: a key outside mailbox-prune's `dep:` range — the stamps of a
	// mailbox that went with its device are never removed.
	if !(key >= "dep:" && key < "dep;") || !strings.HasSuffix(key, strings.Repeat("b", 32)) {
		t.Fatalf("in the delivery plane's prefix range: %s", key)
	}
	for _, other := range []string{DepositBudgetKey(strings.Repeat("b", 32)), DoorKeysBudgetKey(strings.Repeat("b", 32))} {
		if key == other {
			t.Fatalf("a budget of its own: %s", key)
		}
	}
}
