//go:build !wasip1

package oramahost

import (
	"encoding/hex"
	"strings"
)

// TestMailboxRefundKeyHex is the MAILBOX_REFUND_KEY the function tests install:
// 32 bytes of 0x6b.
var TestMailboxRefundKeyHex = strings.Repeat("6b", MailboxRefundKeyBytes)

// SetTestMailboxRefundKey installs the test key in the mock host's secrets.
// Call it after ResetHost, which empties them.
func SetTestMailboxRefundKey() { Host.Secrets[MailboxRefundKeySecret] = TestMailboxRefundKeyHex }

// TestMailboxRefundKey is the key as the functions read it.
func TestMailboxRefundKey() []byte {
	k, err := hex.DecodeString(TestMailboxRefundKeyHex)
	if err != nil {
		panic(err)
	}
	return k
}
