// door-keys — handler for the `door.keys` op.
//
// A contact reads the keys of the account behind a door it holds: the roster
// chain (as `roster.chain` serves it) and every device's prekey bundle with the
// device's mailbox (as `prekeys.fetch` serves a bundle), a one-time prekey
// claimed per device when it is about to open sessions. It is how a sender
// learns which devices to deposit to, and how a recipient reads the roster of
// a sender it has to verify (a reply door).
//
// THE DOOR IS THE WHOLE RELATION. It came on the door's own socket, which
// carries no account: the router hands this function the door's grant
// (`__cap`) and nothing of who reads. So the server learns "someone holding
// door D read U's keys", never who; a block that closes the door closes key
// access in the same act. Public, and reachable only through the router
// (`invocable_by: [rpc-router]`), as mailbox-deposit is.
//
// THE ORDER, each refusal by name:
//
//  1. the request's shape;
//  2. the door (oh.DoorGate): DOOR_OP_NEEDS_CAP_SOCKET with no grant;
//     DOOR_CLOSED; ACCOUNT_VANISHED with the signed statement and the roster
//     links after `after_roster_version` (the device verifies the vanish from
//     this one answer);
//  3. an intro door takes an intro token, bound to it with no deposit use
//     counted (oh.IntroTokenOpensRead: INTRO_TOKEN_REQUIRED, _INVALID,
//     _SPENT), and the token buys one first contact's reads: at most
//     oh.IntroTokenKeyReads reads and oh.IntroTokenClaims claimed devices
//     (INTRO_TOKEN_SPENT `intro_token_reads`); a
//     contact door takes none (INTRO_TOKEN_UNEXPECTED);
//  4. the door's budgets: 120 reads an hour (RATE_LIMITED `door_keys_budget`);
//     a claim of the message pool, 20 an hour through the door
//     (`door_key_claim_budget`) — this replaces the pair budget a contact's
//     prekey claim was charged to;
//  5. the roster chain (oh.RosterChainFor), then each device: a device not
//     served is named in its place (`not_published`: no_credential, lapsed,
//     no_signed_prekey, no_mailbox) and the sender skips it alone. A claim of
//     the call pool is charged here, where the key is spent, to the door INTO
//     the device's mailbox: 20 an hour (oh.AckDoorCallKeyClaimSpent,
//     `door_key_claim_budget`), the ring budget's shape.
//
// A CLAIMING READ NAMES EXACTLY ONE DEVICE (VALIDATION_FAILED `device_ids`
// otherwise): one read, one key, one unit. A read naming several, or none (all),
// took one key per device for one unit.
//
// `after_roster_version` absent is 0: a first contact walks from genesis. The
// chain is paged (oh.RosterChainMaxLinks); a device further behind asks again
// from `latest_version`'s side.
//
// TWO POOLS, NAMED BY THE REQUEST. `pool` is "msg" (a DM's sessions) or "call"
// (a 1:1 or group call's sessions, whose handshakes draw from their own pool): a contact rings through the door it already holds, because
// the account plane's `prekeys.fetch` would name the pair (the caller and the
// account it reads). Each pool's claims have their own budget: a call never
// spends a message's, nor the reverse. A request that names no pool is refused:
// the claim spends a one-time prekey of the pool it names, so the server never
// guesses which.
//
// LOGGING: a failure the function and the step. No door, account, device or
// token.
package main

import (
	"sort"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	AfterRosterVersion *int64             `json:"after_roster_version"`
	ClaimPrekeys       bool               `json:"claim_prekeys"`
	Pool               string             `json:"pool"`
	DeviceIDs          []string           `json:"device_ids"`
	IntroToken         *oh.IntroTokenWire `json:"intro_token"`
	Cap                *oh.DoorGrant      `json:"__cap"`
}

// notPublishedNoMailbox names a device with no mailbox yet (it registers one
// once it is a member of its roster): nothing can be deposited to it.
const notPublishedNoMailbox = "no_mailbox"

// servedPools are the pools a door serves bundles of.
var servedPools = map[string]bool{"msg": true, "call": true}

const (
	// devicesSQL: the account's credentialed devices.
	devicesSQL = `SELECT device_id FROM device_credentials WHERE user_id = ?`
	// mailboxesSQL: the account's mailboxes, by device.
	mailboxesSQL = `SELECT device_id, mailbox_id FROM mailboxes WHERE user_id = ?`
)

// evaluateIntro is the server's evaluation of a token input under the intro
// root with its epoch's info (RFC 9497 POPRF): introvoprf, through a variable so
// a test drives the gate without the curve.
var evaluateIntro = func(seed []byte, epoch uint32, input []byte) ([]byte, error) {
	k, err := introvoprf.DeriveIntroRoot(seed)
	if err != nil {
		return nil, err
	}
	return k.Evaluate(input, introvoprf.IntroInfo(epoch))
}

func codec() oh.IntroCodec {
	return oh.IntroCodec{Input: introvoprf.TokenInput, Hash: introvoprf.TokenHash, Evaluate: evaluateIntro,
		NonceBytes: introvoprf.NonceBytes, OutputBytes: introvoprf.OutputBytes}
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	// 1. Shapes.
	after := int64(0)
	if req.AfterRosterVersion != nil {
		if *req.AfterRosterVersion < 0 {
			oh.AckReason("VALIDATION_FAILED", "after_roster_version", false, nil)
			return
		}
		after = *req.AfterRosterVersion
	}
	if !servedPools[req.Pool] {
		oh.AckReason("VALIDATION_FAILED", "pool", false, nil)
		return
	}
	// MUTATION: a claiming read of several devices, or of none — one unit, a key of each.
	if !distinctDeviceIDs(req.DeviceIDs) || (req.ClaimPrekeys && len(req.DeviceIDs) != 1) {
		oh.AckReason("VALIDATION_FAILED", "device_ids", false, nil)
		return
	}
	nowMs := oh.NowMillis()

	// 2. The door.
	doorID, door, ok := oh.DoorGate(req.Cap, nowMs/60000, &after, "door-keys")
	if !ok {
		return
	}
	// 3. Its token, and what the token has read:
	// counted before the door's budgets, so a token past its count spends none
	// of what every other first contact shares.
	if door.Kind == oh.DoorKindIntro {
		tok, ok := oh.IntroTokenOpensRead(req.IntroToken, doorID, codec(), nowMs, "door-keys")
		if !ok {
			return
		}
		if !oh.AckIntroTokenKeyReadsSpent(tok.Hash, claimsOf(req), "door-keys") {
			return
		}
	} else if oh.AckIfIntroTokenOnContactDoor(req.IntroToken) {
		return
	}
	// 4. Its budgets.
	if !oh.AckDoorReadBudgetSpent(oh.DoorKeysBudgetKey(doorID), oh.ReasonDoorKeysBudget, oh.DoorKeysPerHour, "door-keys") {
		return
	}
	// The call pool's claim is charged per device, where it is spent (deviceEntry).
	// MUTATION: a call claim on the door's one key — a person with two devices is
	// called ten times an hour, and messages share what calls spend.
	if req.ClaimPrekeys && req.Pool == "msg" && !oh.AckDoorReadBudgetSpent(oh.DoorKeyClaimBudgetKey(doorID),
		oh.ReasonDoorKeyClaimBudget, oh.DoorKeyClaimsPerHour, "door-keys") {
		return
	}

	// 5. The chain, then the devices.
	roster, ok := oh.RosterChainFor(door.UserID, after, oh.RosterChainMaxLinks, false, "door-keys")
	if !ok {
		return
	}
	var creds []struct {
		DeviceID string `json:"device_id"`
	}
	var boxes []struct {
		DeviceID  string `json:"device_id"`
		MailboxID string `json:"mailbox_id"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(devicesSQL, door.UserID),
		oh.Query(mailboxesSQL, door.UserID),
	}, []interface{}{&creds, &boxes}); err != nil {
		oh.AckDBError("door-keys: step:devices", err)
		return
	}
	mailboxOf := make(map[string]string, len(boxes))
	for _, b := range boxes {
		mailboxOf[b.DeviceID] = b.MailboxID
	}
	ids := req.DeviceIDs
	if len(ids) == 0 {
		for _, c := range creds {
			ids = append(ids, c.DeviceID)
		}
		sort.Strings(ids)
	}
	devices := make([]map[string]interface{}, 0, len(ids))
	for _, deviceID := range ids {
		entry, ok := deviceEntry(doorID, door.UserID, deviceID, mailboxOf[deviceID], req.Pool, req.ClaimPrekeys)
		if !ok {
			return
		}
		devices = append(devices, entry)
	}
	oh.AckOk(map[string]interface{}{"user_id": door.UserID, "roster": roster, "devices": devices})
}

// deviceEntry is one device's place in the answer: its bundle with its mailbox
// (and a claimed one-time prekey when asked), or why it is not published. On a
// failure (or a call claim over its budget) it has answered.
func deviceEntry(doorID, userID, deviceID, mailboxID, pool string, claim bool) (map[string]interface{}, bool) {
	kb, err := oh.KeyBundleFor(userID, deviceID, pool)
	if err != nil {
		oh.LogError("door-keys: step:bundle failed")
		oh.AckError("STORAGE_ERROR", "a prekey bundle could not be read", true)
		return nil, false
	}
	if kb.NotPublished != "" {
		return map[string]interface{}{"device_id": deviceID, "not_published": kb.NotPublished}, true
	}
	if mailboxID == "" {
		return map[string]interface{}{"device_id": deviceID, "not_published": notPublishedNoMailbox}, true
	}
	entry := kb.Bundle
	entry["mailbox_id"] = mailboxID
	if !claim {
		return entry, true
	}
	// MUTATION: charged before the bundle — an unpublished device, or a made-up id,
	// spends the door's call budget and leaves a stamp.
	if pool == "call" && !oh.AckDoorCallKeyClaimSpent(doorID, mailboxID, "door-keys") {
		return nil, false
	}
	claimed, err := oh.ClaimOneTimePrekey(userID, deviceID, pool)
	if err != nil {
		// The database's own text is nobody's on the wire, and the ids are
		// nobody's in this log.
		oh.LogError("door-keys: step:claim failed")
		oh.AckError("STORAGE_ERROR", "prekey claim failed", true)
		return nil, false
	}
	entry["opk_exhausted"] = claimed == nil
	if claimed != nil {
		entry["opk"] = claimed
	}
	return entry, true
}

// claimsOf is how many devices a read claims a one-time prekey for, as the
// token is charged: the devices it names, or every device an account may have
// when it names none (the account's own count is read only after the charge).
func claimsOf(req request) int {
	if !req.ClaimPrekeys {
		return 0
	}
	if len(req.DeviceIDs) > 0 {
		return len(req.DeviceIDs)
	}
	return oh.WireMaxDevicesPerAccount
}

// distinctDeviceIDs: at most an account's devices, none empty, none twice.
// None at all is every device.
func distinctDeviceIDs(ids []string) bool {
	if len(ids) > oh.WireMaxDevicesPerAccount {
		return false
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}
