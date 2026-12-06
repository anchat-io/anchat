package introvoprf

import (
	"bytes"
	"encoding/binary"
	"testing"
)

// THE DEVICE-LINK TOKENS: the intro machinery under a third root,
// info and input label. A link token pays for one link-relay rendezvous and
// nothing else.

func TestLink_labelsAndInput(t *testing.T) {
	if LinkRootLabel != "anchat-link-root-v1" || LinkInfoPrefix != "anchat-link-key-v1:" ||
		LinkTokenLabel != "anchat-link-token-v1" {
		t.Fatal("the link labels are not the protocol's")
	}
	if string(LinkInfo(202611)) != "anchat-link-key-v1:202611" {
		t.Fatalf("link info %q", LinkInfo(202611))
	}
	nonce := bytes.Repeat([]byte{9}, NonceBytes)
	x := LinkTokenInput(202611, nonce)
	if len(x) != LinkTokenInputBytes || LinkTokenInputBytes != 56 {
		t.Fatalf("link token input is %d bytes", len(x))
	}
	if string(x[:20]) != LinkTokenLabel || binary.BigEndian.Uint32(x[20:24]) != 202611 || !bytes.Equal(x[24:], nonce) {
		t.Fatal("link token input is not label ‖ u32be(epoch) ‖ t")
	}
	if bytes.Equal(x, LookupTokenInput(202611, nonce)) || bytes.Equal(x, TokenInput(202611, nonce)) {
		t.Fatal("a link input equals another family's")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("a short nonce was taken")
		}
	}()
	LinkTokenInput(202611, nonce[:31])
}

// MUTATION: the link root is the lookup root (or the info lacks its prefix), and
// a lookup token opens a rendezvous, or a link token pays for a lookup.
func TestLink_familiesAreSeparate(t *testing.T) {
	link, err := DeriveLinkRoot(introTestSeed)
	if err != nil {
		t.Fatal(err)
	}
	lookup, _ := DeriveLookupRoot(introTestSeed)
	intro, _ := DeriveIntroRoot(introTestSeed)
	if link.PublicKey == lookup.PublicKey || link.PublicKey == intro.PublicKey || link.KeyID == lookup.KeyID {
		t.Fatal("the link root coincides with another")
	}
	nonce := bytes.Repeat([]byte{3}, NonceBytes)
	const epoch = 202611
	x := LinkTokenInput(epoch, nonce)
	y, err := link.Evaluate(x, LinkInfo(epoch))
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := link.VerifyToken(x, LinkInfo(epoch), y); err != nil || !ok {
		t.Fatalf("a genuine link token does not verify: %v", err)
	}
	if ok, _ := lookup.VerifyToken(x, LinkInfo(epoch), y); ok {
		t.Fatal("a link token verifies under the lookup root")
	}
	if ok, _ := link.VerifyToken(x, LookupInfo(epoch), y); ok {
		t.Fatal("a link token verifies under the lookup info")
	}
	if ok, _ := link.VerifyToken(x, LinkInfo(epoch+1), y); ok {
		t.Fatal("a month's link token verifies under the next month's info")
	}
	lx := LookupTokenInput(epoch, nonce)
	ly, _ := lookup.Evaluate(lx, LookupInfo(epoch))
	if ok, _ := link.VerifyToken(lx, LinkInfo(epoch), ly); ok {
		t.Fatal("a lookup token verifies under the link root")
	}
}
