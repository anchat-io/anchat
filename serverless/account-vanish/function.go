// account-vanish — handler for `account.vanish`. Hard-deletes the caller's
// user-side data: messages tombstoned, participant rows marked left, profile
// wiped, sessions invalidated, fan-out wake to multi-device.
//
// Everything it writes — the ~18 deletes and updates, its event, its record,
// and a copy owed to every peer — is ONE commit.
// The legacy multi-call shape paid ~26 sequential Raft round-trips and
// routinely hit the 15s function timeout.
//
// A DEVICE SIGNS IT. Vanish destroys the
// account, and until device-bound sessions exist a session
// minted from a phished seed could otherwise perform it. So it needs
// Sign_{I_dev}("anchat-vanish-v4" ∥ suite ∥ user_id ∥ roster_version ∥ nonce ∥
// timestamp) from a device that is active in the latest roster and has a
// registered credential — something the seed does not give. The server
// checks that the signed version is the head (a device removed since cannot
// sign one), that the timestamp is within 5 minutes of its own clock, and
// that the nonce was never used; the nonce is spent in the same commit as the
// vanish, so a replay inside the window is refused and a vanish that failed
// to commit has not spent it. The duress vanish (App Lock destruct) sends the
// same fields. Every refusal is AUTH_FORBIDDEN, with the reason in details.
package main

import (
	"encoding/json"
	"time"

	oh "anchat/serverless/oramahost"
)

// vanishWindow — how far the signed timestamp may be from the server's clock.
const vanishWindow = 5 * time.Minute

// openRequests names the set of groups the account has an open join request in
// (commit_marks), each closed by the vanish on its admins' topic.
const openRequests = "open-requests"

// memberOf names the set of conversations the account was a member of
// (commit_marks): each gets its messages' bodies erased from the events log and
// a `member.purged` on its topic.
const memberOf = "member-of"

// vanishLogReach selects (over `conversation_participants p`; args: the account,
// the vanish's time) the account's rows in conversations whose events log may
// still hold its events — the set memberOf marks. A conversation it
// was in: never one it was only invited to (still PENDING) or only asked to
// join (a request, never admitted), where it said nothing, and whose members a
// vanish tells nothing (neither side of a request learns of the
// other); a former member (ever_member) who asked again, or was invited again,
// was in it. A member removed, banned or gone is in it while its events can be.
// And whose row is current — ended by this very vanish, at its time — or ended
// within the log's reach: an event is kept 7 days and pruned once a day
// (prune-events-log, 04:00), so a row ended more than 9 days ago (a day's
// margin over the client-stamped `left_at`) has nothing of the account left in
// the log, and a `member.purged` there would only tell people who never saw the
// account that it existed.
var vanishLogReach = `p.user_id = ?
	  AND (p.ever_member = 1
	       OR (COALESCE(p.acceptance_status, 'ACCEPTED') != 'PENDING' AND NOT ` + oh.JoinRequestRowSQL("p") + `))
	  AND (p.left_at IS NULL OR p.left_at = ?
	       OR p.left_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-9 days'))`

type request struct {
	UserID   string `json:"user_id"`
	VanishAt string `json:"vanish_at"`

	// The device-signed authorization.
	DeviceID      string `json:"device_id"`
	RosterVersion int64  `json:"roster_version"`
	Nonce         string `json:"nonce"`     // base64, 16..64 random bytes
	Timestamp     string `json:"timestamp"` // ISO-8601, the signer's clock
	DeviceSig     string `json:"device_sig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id required", false)
		return
	}
	if req.VanishAt == "" {
		oh.AckError("VALIDATION_FAILED", "vanish_at required", false)
		return
	}
	if req.DeviceID == "" || req.RosterVersion <= 0 || req.Nonce == "" || req.Timestamp == "" || req.DeviceSig == "" {
		oh.AckError("VALIDATION_FAILED",
			"device_id, roster_version, nonce, timestamp and device_sig are required", false)
		return
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// Right after auth, before the signature's gates:
	// a vanish that committed and is sent again is answered as it was — its
	// nonce is spent and its roster may have moved since. The account vanishes
	// once: every vanish of it is the same request, whichever device signed it
	// and with whatever nonce, so the key is the account and the digest names
	// nothing else.
	w, done := oh.BeginWrite("account.vanish", caller, req.UserID, struct {
		UserID string `json:"user_id"`
	}{req.UserID})
	if done {
		return
	}

	nonce, ok := deviceAuthorizes(req)
	if !ok {
		return
	}
	signerKeys, ok := signerDeliveryKeys(req.UserID, req.DeviceID)
	if !ok {
		return
	}

	// THE ACCOUNT'S GROUPS DO NOT GO OWNERLESS. An owner leaves a
	// group only by handing it over or deleting it (3123), and a vanish — silent,
	// perhaps under duress — cannot stop to choose. So each group this account
	// owns goes to its longest-standing admin, or is deleted for everyone when it
	// has none. After every check above, so a
	// vanish refused for its signature changes nothing; before the vanish's own
	// commit, and each group in a commit of its own the size of a manual transfer
	// or delete. A retry resumes where this stopped: a group done is no longer
	// this account's; its copies are owed under the vanish's own key, so a
	// retry delivers what a run that stopped left. The one gap is a roster published in the instant between
	// the head check above and the commit below — the vanish is then refused with
	// its groups already settled, a race the device signing it would have to lose
	// to its own other device.
	handedOver, deletedGroups, err := oh.ResolveOwnedGroups(req.UserID, req.VanishAt, w.Key())
	if err != nil {
		oh.LogError("account.vanish: owned groups not all settled: " + err.Error())
		oh.AckError("STORAGE_ERROR", "the account's groups could not all be settled", true)
		return
	}
	if handedOver+deletedGroups > 0 {
		oh.LogInfo("account.vanish: owned groups settled")
	}

	// The account's avatar file goes with it: every claim it holds is
	// moved to the release owner in the commit below and the release job is owed,
	// which unpins the file once nothing else holds it and drops the claim. The
	// profile is a ciphertext, so the claim in `avatar_files` is the only place
	// that says which file the account showed (oramahost/avatarfiles.go).
	profileTopic := "user/" + req.UserID + "/profile"
	accountTopic := "user/" + req.UserID + "/account"

	ids := map[string]string{"user_id": req.UserID, "vanished_at": req.VanishAt}
	// The signed statement travels with the event, for a device that can still
	// read it; one that cannot asks `account.vanish-status`. Either way a
	// device wipes only on the signature.
	vanishEvent := map[string]interface{}{
		"user_id":          req.UserID,
		"vanished_at":      req.VanishAt,
		"server_timestamp": oh.NowMillis(),
		"device_id":        req.DeviceID,
		"roster_version":   req.RosterVersion,
	}

	// THE ACCOUNT'S OPEN JOIN REQUESTS END AS WITHDRAWALS.
	// A request is admins-only data: its requester was never
	// admitted, and no member is told of its end, nor of the account — a group
	// the account only asked to join contributes nobody to the purge's audience
	// (vanishPeers). Its admins are told on the group's admins' topic, as a
	// withdrawal tells them (`join-request.closed`, the row PENDING and left), so
	// the request leaves their inbox: before, the purge on their feeds deleted
	// the row, and told every member of the group with it. Each such group is
	// marked in the change before the rows end and its topic's seq moved, the
	// row stamped with it (no event on the group's topic: a request's end is no
	// member's business), its close owed after the change.
	marks, _ := w.Across(oh.Across{Name: openRequests, Refs: oh.Cond{
		SQL: `SELECT p.conversation_id AS ref FROM conversation_participants p
		      WHERE p.user_id = ? AND p.left_at IS NULL AND ` + oh.JoinRequestRowSQL("p"),
		Args: []interface{}{req.UserID},
	}})
	requestsIn := w.In(openRequests, "conversation_participants.conversation_id")

	// === ONE commit ========================================================
	// FK / ordering rules: messages → reactions/receipts (children first),
	// participants left, peripheral tables, users row last.
	//
	// The nonce is spent with the vanish, never before it — and FIRST in the
	// change, so a refusal of it is recognisable by its place. A plain
	// INSERT: a concurrent replay of the same nonce fails this whole commit
	// on the (user_id, nonce) key instead of vanishing twice, and is answered
	// `nonce_reused` (Taken). Stored as the canonical encoding of its bytes, so
	// a replay cannot pass as new by re-encoding them.
	const nonceOp = 0
	change := []oh.DBOp{oh.Exec(
		`INSERT INTO vanish_nonces (user_id, nonce, used_at_ms) VALUES (?, ?, (unixepoch('now') * 1000))`,
		req.UserID, nonce,
	)}

	// THE SIGNED STATEMENT, KEPT. The wallets go in this same
	// commit, and every other device resolves itself through its wallet — so
	// the account topic's announcement is unreadable to all of them. The
	// statement is what they verify instead, served without any wallet
	// mapping (`account.vanish-status`). The signing device's credential is
	// copied beside it; each column is NOT NULL, so a device with no stored
	// credential fails the whole commit rather than vanishing the account
	// with a statement no one can check.
	//
	// THE HEAD, AT THE COMMIT. `deviceAuthorizes` checked the signed version
	// against the head it read; a roster published between that read and
	// this commit (the signer removed, its key renewed) would otherwise let a
	// vanish signed at a superseded version through. The version is written
	// only while it is still the head — NULL otherwise, and the NOT NULL
	// column fails this statement, so the commit, by its place.
	//
	// THE DELIVERY-KEY COMMITMENT. Signed inside the credential, so the
	// copy cannot be re-verified without it, and computed (SHA-256, which SQL
	// has not) from the delivery keys stored beside the credential, read once
	// the signer is authorized (signerKeys). Written only while those keys are
	// still the row's — NULL otherwise, failing the NOT NULL column like the
	// head guard: a renewal in between moved both the keys and the head.
	const statementOp = 1
	change = append(change, oh.Exec(
		`INSERT INTO vanished_accounts
		   (user_id, device_id, roster_version, nonce, signed_at, device_sig, vanished_at,
		    cred_ed25519_pub, cred_x25519_pub, cred_mlkem_pub, cred_account_sig,
		    cred_created_at, cred_expires_at, cred_suite, cred_delivery_keys_hash)
		 VALUES (?, ?,
		   (SELECT ? WHERE (SELECT MAX(roster_version) FROM device_rosters WHERE user_id = ?) = ?),
		   ?, ?, ?, ?,
		   (SELECT ed25519_pub FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT x25519_pub  FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT mlkem_pub   FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT account_sig FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT created_at  FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT expires_at  FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT suite       FROM device_credentials WHERE user_id = ? AND device_id = ?),
		   (SELECT ? WHERE EXISTS (SELECT 1 FROM device_credentials
		                            WHERE user_id = ? AND device_id = ?
		                              AND delivery_x25519_pub = ? AND delivery_mlkem_pub = ?)))`,
		req.UserID, req.DeviceID,
		req.RosterVersion, req.UserID, req.RosterVersion,
		nonce, req.Timestamp, req.DeviceSig, req.VanishAt,
		req.UserID, req.DeviceID, req.UserID, req.DeviceID, req.UserID, req.DeviceID,
		req.UserID, req.DeviceID, req.UserID, req.DeviceID, req.UserID, req.DeviceID,
		req.UserID, req.DeviceID,
		signerKeys.hash, req.UserID, req.DeviceID, signerKeys.x25519, signerKeys.mlkem,
	))

	// The groups of the account's open requests, marked before the audience is
	// read and anything changes — in the change, after the two statements whose
	// refusals are recognised by their place (nonceOp, statementOp).
	change = append(change, marks...)

	// EVERY PEER ERASES THE ACCOUNT: each person the
	// account is related to is owed one `account.purged` on their feed, the topic
	// every device always holds, where the client erases every local footprint of
	// the account in one transaction. It used to be a second function on a
	// trigger, fanning out after this commit with nothing recording what it had
	// not reached; now it is owed here, delivered after the commit and by the
	// sweep. The audience is selected INSIDE the commit (vanishPeers). A peer
	// offline past the events log's retention is closed by the durable
	// `users.reconcile` boot check, where a row survives the vanish (a group).
	//
	// A CONTACT is not told here: the server holds no DM and
	// no person's block, so it cannot name them. The vanishing device deposits
	// `account.vanishing` to each contact first, and a contact that missed it
	// learns ACCOUNT_VANISHED on the next door op (MailboxAccountPurgeOps keeps
	// the doors closed with the mark).
	change = append(change, w.OweToSelected(profileTopic, oh.Copy{
		Kind: oh.CopyEvent, EventType: "account.purged",
		Data: map[string]interface{}{
			"user_id":          req.UserID,
			"purged_at":        req.VanishAt,
			"server_timestamp": oh.NowMillis(),
		},
		IDs: map[string]string{"user_id": req.UserID},
	}, vanishPeers(req.UserID))...)

	change = append(change,
		oh.Exec(
			`UPDATE messages SET deleted_at = ?, encrypted_content = '' WHERE sender_id = ?`,
			req.VanishAt, req.UserID,
		),
		oh.Exec(`DELETE FROM message_reactions WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM message_receipts WHERE user_id = ?`, req.UserID),
		// Every row of the account ends. An open join request (marked above,
		// openRequests) ends at its group's seq, the request's axis, which its
		// close on the admins' topic carries; a member's row as it always did.
		oh.Exec(
			`UPDATE conversation_participants SET left_at = ?,
			        server_seq = CASE WHEN `+requestsIn.SQL+` THEN `+oh.AcrossSeqOf("conversation_participants.conversation_id")+`
			                          ELSE server_seq END
			 WHERE user_id = ? AND left_at IS NULL`,
			append(append([]interface{}{req.VanishAt}, requestsIn.Args...), req.UserID)...,
		),
		// The group avatars it set and was still charged for go to each group's
		// owner, or to nobody for a group deleted: it left every
		// group in the statement above. Its own groups were handed over or
		// deleted before this commit (ResolveOwnedGroups), each moving its
		// charges in its own commit.
		oh.GroupAvatarChargesOfUserOp(req.UserID, oh.Always()),
		// Every group block naming them (one row per pair, migration 0184; a
		// calls block is a door's ring flag). A late block naming them is refused after this: the user row
		// keeps deleted_at, which every block change checks (oramahost/blocks.go).
		// (Mutes, conversation pins and a person's blocks are the account's sealed
		// records: they go with its account_records.)
		oh.Exec(`DELETE FROM group_blocks WHERE user_id = ?`, req.UserID),
		// Every ban naming them: a group's ban list holds no account
		// that is gone. The bans they decided as an admin stay — they are the
		// group's.
		oh.Exec(`DELETE FROM group_bans WHERE user_id = ?`, req.UserID),
		// The decisions on pairs that name them as the TARGET — a group's ban of
		// them included (their own go with
		// EndUserDecisionsOps below): another owner's memory of a pair with an
		// account that is gone.
		oh.Exec(
			`DELETE FROM state_decisions WHERE kind IN ('block-call', 'group-ban') AND entity = ?`,
			req.UserID,
		),
		oh.Exec(`DELETE FROM user_devices WHERE user_id = ?`, req.UserID),
		// Which session each device acted through: an account gone has none.
		// And the keys its removed devices' bindings were kept to be proved by
		// (migration 0158): no session of the account is owed an end any more.
		oh.Exec(`DELETE FROM device_session_bindings WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM revoked_device_keys WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM user_settings WHERE user_id = ?`, req.UserID),
		// The NFT scan's budget is the signed-in wallet's — the
		// scan runs before the account exists — so its rows go by the account's
		// wallets, before they do.
		oh.Exec(`DELETE FROM user_lookups WHERE caller_user_id IN
		           (SELECT '`+oh.NFTVerifyBudgetKeyPrefix+`' || wallet_address FROM wallets WHERE user_id = ?)`, req.UserID),
		oh.Exec(`DELETE FROM wallets WHERE user_id = ?`, req.UserID),
		// THE ACCOUNT'S KEY MATERIAL. Nothing may open a
		// session with a vanished account, recover it, or push to it:
		//   - the recovery vault and its verifier: kept, they were offline
		//     guessing material for the recovery words;
		//   - every device's prekeys, signed and one-time, and the marks naming
		//     the current ones: `prekeys.fetch` served a vanished account to
		//     former co-members (ever_member), and a sender opened a session
		//     nobody would ever read;
		//   - every device's credential, and the pending ones a join or a
		//     recovery carried. The signer's is copied into the statement above
		//     (statementOp, read earlier in this same commit), which is all
		//     `account.vanish-status` verifies with;
		//   (No push registration is the account's: every wake goes to the
		//   topic a device named on its mailbox row, purged with the mailboxes
		//   below, and reads the device's credential, deleted here; Orama's
		//   account-keyed push_devices is read and written by nothing of ours.)
		// Kept, on purpose: the roster chain and the pinned account key
		// (`device_rosters`, `account_identities`). The status's links are read
		// from the rosters and verified under that key; a roster stored with no
		// pinned key reads as a corrupt chain (RosterChainFor, LoadStoredChain).
		// Both are public keys and signatures, no secret.
		oh.Exec(`DELETE FROM recovery_vaults WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM user_one_time_prekeys WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM user_signed_prekeys WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM signed_prekey_marks WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM device_credentials WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM device_join_requests WHERE user_id = ?`, req.UserID),
		oh.Exec(`DELETE FROM pending_recoveries WHERE user_id = ?`, req.UserID),
		// And the archive-key envelopes its devices sealed that nobody acked yet. Each waits in
		// a member's key mailbox while the member cannot judge its sender, which a vanished
		// account never is again, and an unacked share hides its want from every other holder
		// (oh.ShareHidesWantSQL): a key the account minted looped on a member's phone with
		// nobody to answer it, though any holder could.
		oh.Exec(`DELETE FROM archive_key_shares WHERE sender_user_id = ?`, req.UserID),
		// The account's two profile ciphertexts and its username tag go with it: nothing about the person is left but the row that keeps its
		// id from being signed up again (deleted_at), which every block change
		// and users.reconcile read. The claims on its avatar files are moved to
		// the release owner, whose job unpins them.
		oh.Exec(`DELETE FROM profiles WHERE user_id = ?`, req.UserID),
		// And the own-device keyring: ciphertext of the contacts' keys, sealed under
		// a root only the account's devices held.
		oh.Exec(`DELETE FROM profile_keyrings WHERE user_id = ?`, req.UserID),
		// And the profile-root escrow: the root of one epoch sealed to the
		// recovery key's escrow key; ciphertext, but the account's all the same.
		oh.Exec(`DELETE FROM profile_escrows WHERE user_id = ?`, req.UserID),
		// And the signer's public keys kept beside the profile.
		oh.Exec(`DELETE FROM profile_signer_keys WHERE user_id = ?`, req.UserID),
		oh.ReleaseAllAvatarsOp(oh.AvatarOwnerOfUser(req.UserID)),
		oh.Exec(
			`UPDATE users
			 SET is_active = 0, deleted_at = ?,
			     username_tag = NULL,
			     last_seen = NULL,
			     status = 'OFFLINE', preferences = NULL
			 WHERE user_id = ?`,
			req.VanishAt, req.UserID,
		),
		// No call has a server row naming the account: a 1:1 call's history is
		// each device's own, and a group call's seats name
		// nobody — the reaper ends a call whose seats fall
		// silent. Nothing of the account's calls is left to release.
	)
	// WHAT A MEMBER WHO JOINS LATER READS OF THE ACCOUNT. The
	// purge above reaches the members of this moment, on their feeds. A public
	// group's member who joins later reads the conversation's own topic from
	// the start instead, and the account's messages were there, whole, for the
	// events log's 7 days: handed to the newcomer and opened with the group's
	// archive key. So, for each conversation the account's events may still be
	// in (vanishLogReach), marked after its rows ended (a request's row keeps
	// the seq its own set gave it):
	//   - its messages' bodies leave the events log: each `message.new` /
	//     `message.edited` it sent becomes a tombstone (oh.EraseMessageEventsOp),
	//     laid in by a device as the tombstone row a delete leaves;
	//   - every reaction event that is its own, or on one of its messages,
	//     becomes a removal with no emoji (`reaction.removed`): who reacted with
	//     what and when is not served for a week more, and a newcomer holds no
	//     live reaction on a message that is gone;
	//   - every pin event of one of its messages, or made by it, becomes an
	//     unpin (`message.unpinned`, the same ids): a newcomer's replay ends with
	//     no such pin, as the server's rows do (deleted below);
	//   - one `member.purged` on the conversation's topic, after them, at its
	//     own seq: the newcomer's device purges the account as `account.purged`
	//     does (the tombstone first), so its rows, its messages' tombstones and
	//     what hangs off them go, and nothing after it comes back;
	//   - the pins of its messages and the pins it made go: the snapshot serves
	//     pins unfiltered by the message's deletion;
	//   - every attachment row of its messages is marked for the clearing job,
	//     which unpins each stored file (unless something else holds it) and
	//     records the row released (oh.JobClearAttachments). Only a public
	//     group's (or its room's) messages have rows here (migration 0212: a DM's and a private group's files are claims, released by the
	//     delivery-plane purge below); a vanish frees every file of the
	//     account's either way. The replayed descriptors named them, and nothing
	//     else ever reclaimed them.
	purgedMarks, purgedEvents := w.Across(oh.Across{Name: memberOf, Refs: oh.Cond{
		SQL:  `SELECT p.conversation_id AS ref FROM conversation_participants p WHERE ` + vanishLogReach,
		Args: []interface{}{req.UserID, req.VanishAt},
	}, Event: oh.AcrossEvent{
		Type: "member.purged",
		// The account's row as the change left it: `deleted_at` is the vanish's.
		JSON: `json_object('user_id', vu.user_id, 'conversation_id', m.ref,
		                   'purged_at', vu.deleted_at, 'server_timestamp', (unixepoch('now') * 1000))`,
		Joins:    `JOIN users vu ON vu.user_id = ?`,
		JoinArgs: []interface{}{req.UserID},
		IDs:      `json_object('conversation_id', m.ref, 'user_id', vu.user_id)`,
	}})
	marked := oh.Cond{SQL: `topic IN (SELECT topic FROM commit_marks WHERE key = ? AND name = ?)`,
		Args: []interface{}{w.Key(), memberOf}}
	ofItsMessages := `json_extract(data, '$.message_id') IN (SELECT message_id FROM messages WHERE sender_id = ?)`
	change = append(change, purgedMarks...)
	change = append(change,
		oh.EraseMessageEventsOp(req.VanishAt, marked,
			oh.Cond{SQL: `json_extract(data, '$.sender_id') = ?`, Args: []interface{}{req.UserID}}),
		oh.Exec(`UPDATE events SET type = 'reaction.removed', data = json_object(
		           'message_id', json_extract(data, '$.message_id'),
		           'conversation_id', json_extract(data, '$.conversation_id'),
		           'user_id', json_extract(data, '$.user_id'),
		           'emoji', '',
		           'server_seq', json_extract(data, '$.server_seq'),
		           'server_timestamp', json_extract(data, '$.server_timestamp'))
		         WHERE type IN ('reaction.added', 'reaction.removed') AND `+marked.SQL+`
		           AND CASE WHEN json_valid(data)
		                    THEN json_extract(data, '$.user_id') = ? OR `+ofItsMessages+`
		                    ELSE 0 END`,
			append(append([]interface{}{}, marked.Args...), req.UserID, req.UserID)...),
		oh.Exec(`UPDATE events SET type = 'message.unpinned', data = json_object(
		           'conversation_id', json_extract(data, '$.conversation_id'),
		           'message_id', json_extract(data, '$.message_id'),
		           'server_seq', json_extract(data, '$.server_seq'),
		           'server_timestamp', json_extract(data, '$.server_timestamp'))
		         WHERE type = 'message.pinned' AND `+marked.SQL+`
		           AND CASE WHEN json_valid(data)
		                    THEN json_extract(data, '$.pinned_by') = ? OR `+ofItsMessages+`
		                    ELSE 0 END`,
			append(append([]interface{}{}, marked.Args...), req.UserID, req.UserID)...),
		oh.Exec(`DELETE FROM message_pins
		         WHERE pinned_by = ? OR message_id IN (SELECT message_id FROM messages WHERE sender_id = ?)`,
			req.UserID, req.UserID),
		oh.Exec(`UPDATE message_attachments SET clearing_key = ?
		         WHERE unpinned_at IS NULL
		           AND message_id IN (SELECT message_id FROM messages WHERE sender_id = ?)`,
			w.Key(), req.UserID),
	)
	// Every privacy exception the account held ends with it.
	change = append(change, oh.EndUserExceptionsOps(req.UserID)...)
	// And the memory of who decided each flag last (migration 0148):
	// the exception rows above are only the exposures that stood; this table
	// keeps the decisions that ended them too, and outlives them in every other
	// case, so it ends here with the account and nowhere else.
	change = append(change, oh.Exec(`DELETE FROM conversation_privacy_decisions WHERE user_id = ?`, req.UserID))
	// And every other value it decided last (migration 0164):
	// a mute, a setting, a role, a reaction. Kept past the values they decided
	// so a late write is judged against them, they name the account and its
	// devices, and nothing else ever deletes them.
	change = append(change, oh.EndUserDecisionsOps(req.UserID)...)
	// And the account's budgets in the lookup table (migration 0151):
	// when a phone that
	// forgot it sent its own removal (device.revoke-self), and when
	// it relayed a Solana request (rpc-solana-http). A call
	// prunes only its own key's old rows, and a gone account never calls again.
	// And its contact and key-mailbox budgets: when it
	// invited, requested or deposited keys, never whom. (The DM request and
	// friend-code budgets left with the server's DMs.) And its fetch-caps
	// budget: when it asked a public group's file caps again. And its
	// push-topic budget: when its devices named their push topics.
	// And its pair-code budget: when it set its pair code.
	// And its archive-want signal budget: when it asked for keys.
	// And its escrow-read budget: when it read its profile escrow.
	// And its NFT-reconcile budget: when it asked its NFT tier again.
	// And its group-creation budget: when it created public groups.
	inviteKey, joinKey := oh.ContactBudgetRowKeys(req.UserID)
	change = append(change, oh.Exec(`DELETE FROM user_lookups WHERE caller_user_id IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		req.UserID, oh.SelfRevokeBudgetRowKey(req.UserID),
		oh.BlockBudgetRowKey(req.UserID), oh.GiftBudgetRowKey(req.UserID),
		inviteKey, joinKey, oh.KeyMailboxBudgetRowKey(req.UserID),
		oh.FetchCapsBudgetKey(req.UserID), oh.PushTopicBudgetKey(req.UserID),
		oh.PairCodeBudgetRowKey(req.UserID), oh.ArchiveWantSignalRowKey(req.UserID),
		oh.EscrowFetchBudgetKey(req.UserID), oh.NftReconcileBudgetRowKey(req.UserID),
		oh.GroupCreateBudgetRowKey(req.UserID)))
	// And its relay budgets, one key per provider (oh.RelayProviders, oh.RelayBudgetRowKey):
	// `solana-relay:` (Helius), `relay-alchemy:` (Alchemy), `relay-esplora:` (Esplora) and
	// `relay-prices:` (the prices endpoint past its cache), each with the account's id — when
	// it asked the chain gateways or the price sources. Every provider's key, whatever the
	// list holds.
	relayKeys, err := json.Marshal(oh.RelayBudgetRowKeys(req.UserID))
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not encode the relay budget keys", false)
		return
	}
	change = append(change, oh.Exec(
		`DELETE FROM user_lookups WHERE caller_user_id IN (SELECT value FROM json_each(?))`, string(relayKeys)))
	// And every pair budget that names it (migration 0202): whose
	// prekeys it claimed, and who claimed its — a relation, so it ends with
	// either account. (The ring kind left: a ring is charged to a
	// door and a mailbox, which the account's purge takes.)
	change = append(change, oh.PairBudgetsOfUserOp(req.UserID))
	// And the gift codes the account redeemed (migration 0187): which
	// account redeemed which code, and when. The code's own counter stays (a use
	// is spent).
	change = append(change, oh.Exec(`DELETE FROM gift_redemptions WHERE user_id = ?`, req.UserID))
	// And which of AnChat's notices it was sent (migration 0312): the
	// notice stays (its other accounts hold it); this account is no longer on it.
	change = append(change, oh.Exec(`DELETE FROM system_notice_recipients WHERE user_id = ?`, req.UserID))
	// And a held name the operator granted it and it never took, and a standing
	// grant (migration 0323): a grant names an account.
	change = append(change, oh.Exec(`DELETE FROM reserved_name_grants WHERE user_id = ?`, req.UserID))
	change = append(change, oh.Exec(`DELETE FROM reserved_name_operators WHERE user_id = ?`, req.UserID))
	// And its suspension, the log of it and its place among the reviewers
	// (migration 0324): a gone account holds nothing. The
	// reports it MADE cannot be found by it and are not looked for: no report
	// row names its reporter (the reporter is inside the seal), and its report
	// budget is an HMAC tag by the hour, gone within a day (the prune).
	change = append(change, oh.Exec(`DELETE FROM account_suspensions WHERE user_id = ?`, req.UserID))
	change = append(change, oh.Exec(`DELETE FROM account_suspension_actions WHERE user_id = ?`, req.UserID))
	change = append(change, oh.Exec(`DELETE FROM report_reviewers WHERE user_id = ?`, req.UserID))
	// And its App Store and Google Play lines, with the binding references it
	// minted: a store subscription is bound to one account
	// for that account's life, and released when it goes, so the buyer can
	// restore it into a new account. The store keeps billing until the buyer
	// cancels there (the app's vanish warning says so). Crypto, gift, trial and
	// admin lines stay: a payment's signature is unique and is never redeemed
	// twice, and the trial's "never had a subscription" guard reads the rows.
	change = append(change, oh.Exec(`DELETE FROM subscriptions WHERE user_id = ? AND source IN ('APPLE', 'GOOGLE')`, req.UserID))
	change = append(change, oh.Exec(`DELETE FROM store_purchase_intents WHERE user_id = ?`, req.UserID))
	// And its test tier (the development namespace's tier switch): no
	// line, nothing anyone paid for, nothing kept.
	change = append(change, oh.Exec(`DELETE FROM tier_overrides WHERE user_id = ?`, req.UserID))
	// And everything the delivery plane holds of it: every mailbox of its
	// devices with the deposits in it, every door it issued, its issuance
	// counts and its door budgets. A vanished account takes no deposit more.
	change = append(change, oh.MailboxAccountPurgeOps(req.UserID)...)
	// And its sealed intro records: a lookup of its name or
	// code then answers random bytes, as for a name nobody holds.
	change = append(change, oh.DirectoryAccountPurgeOps(req.UserID)...)

	// The account's own topic is told after the commit, from rows written in it.
	// NOTHING is published on `users/global` any more: peers learn the
	// vanish from `account.purged` on their feed (owed above) and, past the
	// events log, from `users.reconcile`.
	owe := w.OweTo(profileTopic, oh.Copy{Kind: oh.CopyEvent, EventType: "account.vanished", Data: vanishEvent, IDs: ids},
		[]string{accountTopic})
	owe = append(owe, w.OweRelease(oh.AvatarOwnerOfUser(req.UserID))...)
	owe = append(owe, w.OweJoinRequestEventAcross(openRequests, "join-request.closed", req.UserID)...)
	owe = append(owe, purgedEvents...)
	// The release of the attachments marked above, run from fanout-sweep,
	// which queues their files for erasure. No claims are named: the
	// account's DM and private-group claims are released and queued by its
	// delivery-plane purge, in this commit; the kick starts the eraser on them.
	owe = append(owe, w.OweTo("", oh.Copy{Kind: oh.CopyJob, EventType: oh.JobClearAttachments, Part: memberOf},
		[]string{oh.JobTopic})...)
	owe = append(owe, w.OweTo("", oh.NewEraseKickCopy(), []string{oh.EraseKickTopic})...)
	w.Commit(oh.Write{
		Home:   profileTopic,
		Change: change,
		Event:  w.Event(profileTopic, "account.vanished", vanishEvent, ids, 0),
		Owe:    owe,
		Taken: func(at int) bool {
			switch at {
			case nonceOp:
				// Another request spent this nonce between our read and our
				// commit. Nothing here was written.
				oh.AckReason("AUTH_FORBIDDEN", "nonce_reused", false, nil)
				return true
			case statementOp:
				return answerStatementRefused(req)
			}
			return false
		},
	}, oh.Done(map[string]interface{}{"vanished_at": req.VanishAt}), oh.Unguarded())
}

// vanishPeers selects the feed of every peer a vanish tells,
// each once, however many ways it is related: every active member of a
// conversation the account is, or was, a member of (a group co-member), the
// account's own row read by user and conversation only, so it does not matter
// whether the vanish has ended it yet. A join request is no membership: a group the account only asked to join — its request open,
// declined or withdrawn, never admitted (`ever_member` 0) — tells nobody, and
// another person's open request in a group the account is in is not a member
// who is told: neither side of a request learns anything of the other.
//
// The account itself is never a peer (its own devices are told on the account
// topic). No contact and no block is a peer: the server
// holds no DM and no person's block; the vanishing device tells its contacts
// by deposit, as oramahost.RelatedUsers no longer reads them either.
func vanishPeers(userID string) oh.Cond {
	return oh.Cond{SQL: `SELECT DISTINCT 'user/' || p2.user_id || '/feed' AS topic
	                 FROM conversation_participants p1
	                 JOIN conversation_participants p2 ON p2.conversation_id = p1.conversation_id
	                 WHERE p1.user_id = ? AND p2.user_id != ? AND p2.left_at IS NULL
	                   AND (p1.ever_member = 1 OR NOT ` + oh.JoinRequestRowSQL("p1") + `)
	                   AND NOT ` + oh.JoinRequestRowSQL("p2"),
		Args: []interface{}{userID, userID}}
}

// answerStatementRefused answers a vanish whose signed statement its commit
// refused. Nothing was written. The head is read again to say WHICH fact
// refused it: a roster published since the signature was checked, or anything
// else (a credential gone) — two facts, two answers.
func answerStatementRefused(req request) bool {
	var heads []struct {
		V *int64 `json:"v"`
	}
	if err := oh.DBQueryV2(
		`SELECT MAX(roster_version) AS v FROM device_rosters WHERE user_id = ?`,
		[]interface{}{req.UserID}, &heads,
	); err != nil {
		oh.AckDBError("account.vanish: head re-read failed", err)
		return true
	}
	if len(heads) == 1 && heads[0].V != nil && *heads[0].V != req.RosterVersion {
		oh.AckReason("AUTH_FORBIDDEN", "roster_version_not_head", false, nil)
		return true
	}
	oh.LogError("account.vanish: statement refused at the head it was signed over")
	oh.AckError("STORAGE_ERROR", "account.vanish: the signed statement could not be stored", false)
	return true
}

// deviceAuthorizes checks the device signature on a vanish and
// returns the nonce as it is stored — the canonical encoding of its bytes —
// and whether the vanish may go on; on refusal it has acked AUTH_FORBIDDEN
// with the reason.
// storedDeliveryKeys — the signer's delivery keys as stored beside its
// credential, and the commitment they make (oh.ServedDeliveryKeysHash: "" for a
// row that holds none).
type storedDeliveryKeys struct {
	x25519, mlkem, hash string
}

// signerDeliveryKeys reads them; on a failure it has acked and returns false.
// No row is not a failure here: the commit's NOT NULL credential copy refuses it.
func signerDeliveryKeys(userID, deviceID string) (storedDeliveryKeys, bool) {
	var rows []struct {
		Suite             int64  `json:"suite"`
		DeliveryX25519Pub string `json:"delivery_x25519_pub"`
		DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
	}
	if err := oh.DBQueryV2(
		`SELECT suite, delivery_x25519_pub, delivery_mlkem_pub
		   FROM device_credentials WHERE user_id = ? AND device_id = ? LIMIT 1`,
		[]interface{}{userID, deviceID},
		&rows,
	); err != nil {
		oh.AckDBError("account.vanish: signer delivery keys lookup failed", err)
		return storedDeliveryKeys{}, false
	}
	if len(rows) == 0 {
		return storedDeliveryKeys{}, true
	}
	r := rows[0]
	return storedDeliveryKeys{
		x25519: r.DeliveryX25519Pub,
		mlkem:  r.DeliveryMlkemPub,
		hash:   oh.ServedDeliveryKeysHash(r.Suite, r.DeliveryX25519Pub, r.DeliveryMlkemPub),
	}, true
}

func deviceAuthorizes(req request) (string, bool) {
	nonce, okNonce := oh.DecodeB64(req.Nonce, -1)
	sig, okSig := oh.DecodeB64(req.DeviceSig, 64)
	if !okNonce || len(nonce) < 16 || len(nonce) > 64 || !okSig {
		oh.AckError("VALIDATION_FAILED", "nonce must be 16 to 64 bytes and device_sig 64 bytes, base64", false)
		return "", false
	}
	canonicalNonce := oh.B64Encode(nonce)

	chain, err := oh.LoadStoredChain(req.UserID)
	if err != nil {
		oh.AckChainLoadError("account.vanish: chain lookup failed", err)
		return "", false
	}
	key, suite, _, standing, err := oh.ActiveDeviceKey(chain.Head, req.UserID, req.DeviceID)
	if err != nil {
		oh.AckChainLoadError("account.vanish: device lookup failed", err)
		return "", false
	}
	switch standing {
	case "expired":
		// A device that lapsed speaks for nobody — the forgotten
		// phone in a drawer least of all may erase the account.
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonSignerExpired, false, nil)
		return "", false
	case "active":
	default:
		oh.AckReason("AUTH_FORBIDDEN", "device_not_active", false, nil)
		return "", false
	}
	// The head, exactly: a device removed by a later roster signed an older
	// version, and must not be able to vanish the account it was removed from.
	if req.RosterVersion != chain.HeadVersion() {
		oh.AckReason("AUTH_FORBIDDEN", "roster_version_not_head", false, nil)
		return "", false
	}
	signedAt, err := time.Parse(time.RFC3339Nano, req.Timestamp)
	if err != nil {
		oh.AckError("VALIDATION_FAILED", "timestamp must be ISO-8601", false)
		return "", false
	}
	skew := time.Duration(oh.NowMillis()-signedAt.UnixMilli()) * time.Millisecond
	if skew > vanishWindow || skew < -vanishWindow {
		oh.AckReason("AUTH_FORBIDDEN", "outside_window", false, nil)
		return "", false
	}
	signed := oh.CanonicalBytes(oh.LabelVanish, suite, req.UserID, req.RosterVersion, nonce, req.Timestamp)
	if !oh.VerifyEd25519Strict(sig, signed, key) {
		oh.AckReason("AUTH_FORBIDDEN", "signature_invalid", false, nil)
		return "", false
	}

	var used []struct {
		Nonce string `json:"nonce"`
	}
	if err := oh.DBQueryV2(
		`SELECT nonce FROM vanish_nonces WHERE user_id = ? AND nonce = ? LIMIT 1`,
		[]interface{}{req.UserID, canonicalNonce}, &used,
	); err != nil {
		oh.AckDBError("account.vanish: nonce lookup failed", err)
		return "", false
	}
	if len(used) > 0 {
		oh.AckReason("AUTH_FORBIDDEN", "nonce_reused", false, nil)
		return "", false
	}
	return canonicalNonce, true
}
