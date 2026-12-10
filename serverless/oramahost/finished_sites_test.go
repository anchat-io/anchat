//go:build !wasip1

package oramahost

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// EVERY FUNCTION A CLIENT CAN CALL IS ON ONE SIDE OF THE SIGNUP LINE. An account whose signup never finished (`users.is_active` = 0)
// does nothing past signup. So every function a client can
// call (not `internal: true`) either asks `RequireFinishedCaller` (or, in a
// batch, `OwnsFinishedIdentityQuery` + `AckUnlessFinishedOwner`), or is listed
// below — in `unfinishedMayCall` with the reason an unfinished account still
// needs it, or in `readsOnly` — and a function listed as reading only is held
// to that: it writes, publishes and commits nothing.
//
// Default deny, read from the source: a new function that forgets the rule
// fails here before it ships, whether it writes itself or through a helper.
var unfinishedMayCall = map[string]string{
	// Signup itself. Since the account-live gate an onboarding client
	// sends nothing else: every device, key, sync and recovery call starts once
	// the account is live, so none of them is open to an unfinished one.
	"user-create":   "is signup",
	"user-finalize": "finishes signup",
	// Leaving.
	"account-vanish": "an account may always leave",
	// A device leaving: public, sent after the phone erased itself, with no
	// session and so no caller to ask about. The signed link names
	// the account and the device, and all it can do is remove that device.
	"device-revoke-self": "a device may always leave, and is sent after it erased itself",
	// No account asked: the onboarding NFT check runs before any account exists.
	// (The wallet relays judge the caller: oh.RawWalletGate / oh.RawWalletCaller,
	// rpc-solana-http too.)
	"nft-verify": "onboarding NFT check before any account exists",
	// The router: every op it forwards is judged by its own function.
	"rpc-router": "forwards to functions that judge the caller themselves",
	// A deposit: public, called by the router from a door socket,
	// which carries no account. The door it came through is its whole
	// credential (its row, its capability, its budget), and all it can do is
	// put a sealed blob in the mailbox behind that door.
	"mailbox-deposit": "anonymous by design: a capability socket has no account",
	"mailbox-relay":   "anonymous by design: a capability socket has no account (a call frame through a door)",
	// A group call's seat ops: public, called by
	// the router from a call-cap socket — a pooled, concealed capability — so
	// no op of a call carries the account. The seat's secret or its binding to
	// the cap is the credential.
	"group-call-create":    "anonymous by design: a call-cap socket has no account",
	"group-call-add":       "anonymous by design: a call-cap socket has no account",
	"group-call-join":      "anonymous by design: a call-cap socket has no account",
	"group-call-decline":   "anonymous by design: a call-cap socket has no account",
	"group-call-leave":     "anonymous by design: a call-cap socket has no account",
	"group-call-heartbeat": "anonymous by design: a call-cap socket has no account",
	"group-call-remove":    "anonymous by design: a call-cap socket has no account",
	// The reads of a door's account: public, called
	// by the router from a door socket, which carries no account. The door is
	// their whole credential — its row, its capability, its budget; an intro
	// door's token — and all they can read is what that door's account shows
	// whoever holds the door. Not read-only: a read stamps the door's budget,
	// binds an intro token to its door, and door.keys claims one-time prekeys.
	"door-keys":     "anonymous by design: a capability socket has no account",
	"door-profile":  "anonymous by design: a capability socket has no account",
	"door-presence": "anonymous by design: a capability socket has no account",
	// A private lookup: public, called with no session, so
	// there is no caller to ask about. The lookup token is the whole credential
	// (issued blind to a finished account, unlinkable to it), and all it can do is
	// evaluate a blinded name and read one sealed record.
	"directory-evaluate": "anonymous by design: a lookup names no searcher",
	"directory-find":     "anonymous by design: a lookup names no searcher",
	// A device link's relay: public, called with
	// no session — the new phone has none, and the existing one must not name
	// its account before the admission that follows does. The rendezvous secret
	// from the QR is the credential; opening is paid with a blind link token
	// (issued only to a finished account, unlinkable to it), and all a call can
	// touch is the one rendezvous's five opaque slots.
	"link-relay": "a device link's relay: the rendezvous secret is the credential",
	// A peek (the iPhone's notification extension): public, sent
	// with no session, because the extension must never touch the account's
	// refresh token. The signature of the mailbox's peek key is the whole
	// credential, and all it can do is read a page of that one mailbox (sealed
	// deposits). A mailbox exists only for a device of a
	// finished account (mailbox-register asks), so there is no unfinished
	// account behind one.
	"mailbox-peek": "no caller: the mailbox's peek key signs, with no session",
	// The private group log: public, called with no
	// session, so there is no caller to ask about. A write token of the log's
	// set, the admin key or the owner key signs, and blind VOPRF tokens (issued
	// only to finished accounts, unlinkable to them) pay; all a call can touch
	// is the one log it names.
	"group-log-create":     "anonymous by design: the signature is the credential",
	"group-log-append":     "anonymous by design: the signature is the credential",
	"group-log-read":       "anonymous by design: the signature is the credential",
	"group-log-slot-index": "anonymous by design: the signature is the credential",
	"group-log-slot-get":   "anonymous by design: the signature is the credential",
	"group-log-slot-put":   "anonymous by design: the signature is the credential",
	"group-log-box-put":    "anonymous by design: the signature is the credential",
	"group-log-box-index":  "anonymous by design: the signature is the credential",
	"group-log-box-get":    "anonymous by design: the signature is the credential",
	// The group index's read: public, the index key (from the recovery
	// words) signs; a phone that lost every device reads it before it is active.
	"group-index-get": "anonymous by design: the signature is the credential",
	// Its prune: public for the same reason; the index key signs the
	// ids it removes, and nothing but that key removes an entry.
	"group-index-prune": "anonymous by design: the signature is the credential",
}

// readsOnly — functions that answer from what the caller may already see and
// change nothing. Held to it below: none of them may write, publish, commit or
// push.
var readsOnly = map[string]bool{
	"account-vanish-status":   true,
	"archivekey-fetch-shares": true, "archivekey-wants-pending": true, "archivekey-wants": true,
	"blocks-reconcile": true, "conversation-membership-snapshot": true,
	"conversation-participants-snapshot": true, "conversation-sync-summary": true,
	"device-join-list": true, "device-join-status": true,
	"device-mail-fetch": true, "discovery-find-by-slug": true, "discovery-search-groups": true,
	"group-state-fetch": true,
	"messages-history":  true, "prekeys-count": true,
	"recovery-status": true, "recovery-vault-status": true,
	"roster-chain": true, "roster-fetch": true,
	"slug-check-availability": true, "storage-usage": true,
	"sync-backfill": true, "sync-deltas": true,
	"user-find-by-wallet": true, "user-snapshot": true, "user-tiers": true, "username-check": true,
	"users-reconcile": true,
}

var (
	writesRe   = regexp.MustCompile(`DBTransaction|DBExecute|oh\.Exec\(|AppendEvent|IdempotencyRecord|oh\.\w*(Publish|Commit|PushSend|Wake)\w*\(|PubSub`)
	internalRe = regexp.MustCompile(`(?m)^internal:\s*true\s*$`)
)

func TestFinished_everyFunctionIsOnOneSide(t *testing.T) {
	files, err := filepath.Glob("../*/function.go")
	if err != nil {
		t.Fatal(err)
	}
	gated, seen := 0, map[string]bool{}
	for _, f := range files {
		name := filepath.Base(filepath.Dir(f))
		if name == "oramahost" || name == "migrate" {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		yaml, _ := os.ReadFile(filepath.Join(filepath.Dir(f), "function.yaml"))
		if internalRe.Match(yaml) {
			continue
		}
		code := string(src)
		asks := strings.Contains(code, "oh.RequireFinishedCaller()") ||
			strings.Contains(code, "oh.RawWalletGate(") || strings.Contains(code, "oh.RawWalletCaller(") ||
			(strings.Contains(code, "oh.OwnsFinishedIdentityQuery(") && strings.Contains(code, "oh.AckUnlessFinishedOwner("))
		_, open := unfinishedMayCall[name]
		reads := readsOnly[name]
		sides := 0
		for _, b := range []bool{asks, open, reads} {
			if b {
				sides++
			}
		}
		switch {
		case sides > 1:
			t.Errorf("%s is on more than one side (asks=%v, open to unfinished=%v, reads only=%v): pick one", name, asks, open, reads)
		case asks:
			gated++
			// MUTATION: a second, unchecked lookup of the caller beside the
			// checked one — the rule held on one path and not the other.
			if strings.Contains(code, "oh.JwtSubjectUserID()") || strings.Contains(code, "oh.CallerUserID()") {
				t.Errorf("%s asks for a finished caller and also looks the caller up another way: one lookup", name)
			}
		case open:
			seen[name] = true
		case reads:
			seen[name] = true
			// MUTATION: a write added to a function listed as reading only.
			if writesRe.MatchString(code) {
				t.Errorf("%s is listed as reading only, but writes, publishes or commits: gate it", name)
			}
		default:
			// MUTATION: a function with neither — an unfinished account calls it.
			t.Errorf("%s neither asks RequireFinishedCaller nor is listed: gate it, or say why not", name)
		}
	}
	for name := range unfinishedMayCall {
		if !seen[name] {
			t.Errorf("%s is listed in unfinishedMayCall but is not a function a client can call: drop it", name)
		}
	}
	for name := range readsOnly {
		if !seen[name] {
			t.Errorf("%s is listed in readsOnly but is not a function a client can call: drop it", name)
		}
	}
	if gated < 100 {
		t.Fatalf("only %d functions ask for a finished caller: the scan found less than it should", gated)
	}
}
