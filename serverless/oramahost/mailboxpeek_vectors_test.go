//go:build !wasip1

package oramahost

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// tests/vectors/mailbox-peek.json: the bytes a peek key signs and the signature
// over them, read by the three implementations (this verifier, the app's TS
// reference `mailboxPeek.ts`, the extension's Swift signer) so that none can
// drift from the others.
func TestMailboxPeek_sharedVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "mailbox-peek.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []struct {
			Name      string `json:"name"`
			PubB64    string `json:"peek_pub_b64"`
			MailboxID string `json:"mailbox_id"`
			AfterSeq  int64  `json:"after_seq"`
			AtMin     int64  `json:"at_min"`
			BytesHex  string `json:"signed_bytes_hex"`
			SigB64    string `json:"sig_b64"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		got := hex.EncodeToString(CanonicalMailboxPeek(c.MailboxID, c.AfterSeq, c.AtMin))
		if got != c.BytesHex {
			t.Fatalf("%s: signed bytes\n got %s\nwant %s", c.Name, got, c.BytesHex)
		}
		pub, ok := DecodeB64OneSpelling(c.PubB64, MailboxPeekPubBytes)
		sig, ok2 := DecodeB64OneSpelling(c.SigB64, MailboxPeekSigBytes)
		if !ok || !ok2 {
			t.Fatalf("%s: key or signature spelling", c.Name)
		}
		if !VerifyMailboxPeek(pub, sig, c.MailboxID, c.AfterSeq, c.AtMin) {
			t.Fatalf("%s: the signature does not verify", c.Name)
		}
	}
}
