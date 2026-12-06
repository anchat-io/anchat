// archivekey-want — handler for `archivekey.want`. A device saying which
// archive keys it cannot read.
//
// NOT A REQUEST ADDRESSED TO ANYONE, AND THAT IS THE DESIGN.
//
// There is no right member to ask. Every member holds the key, so naming one
// would reintroduce exactly the single point of failure this shape exists to
// remove: AnChat v1 had one device wrap every key for every member, and when it
// went offline halfway the distribution was partial and silent — which is what
// "keys sometimes don't work" was. A want is a fact posted to the group, and
// whichever holder comes online first answers it.
//
// The cost of history therefore scales with what is actually READ, not with the
// size of the group or its age: a want exists only because some device met a
// message it could not open.
//
// Wants are deleted when answered (see `archivekey-distribute`), unlike shares
// which are kept. A want is a question; once it has an answer, leaving it would
// have every other holder re-wrap a key the asker already has.
//
// IT ALSO CARRIES THE ONE FACT ONLY THE ASKER KNOWS: that a member's sealed
// envelopes do not open here. A pairwise ratchet has no back-channel — a sender
// whose session has drifted past the receiver's keeps producing ciphertext
// nobody can read and is never told, so the pair deadlocks and the want is
// re-posted and re-answered forever. `unopenable_from` is the retry receipt for
// that: the named members drop their session with this device, and their next
// answer is a fresh handshake instead of another unreadable envelope.
//
// It rides on the want rather than being stored, because it is only ever
// actionable by a member who is LISTENING. One who is offline misses nothing:
// the asker still cannot read, so it asks again, and the report goes with it.
//
// AND IT REACHES THE MEMBERS CERTAIN TO HOLD THE KEY.
//
// "Whichever holder comes online first answers" was not true: a holder hears a
// want only on a topic it is subscribed to, and a member subscribes to a
// conversation's topic only while that chat is open. A holder online on any
// other screen never heard it — seen on a phone: a room's key sat on the
// owner's open phone while a newcomer's want for it went unanswered. The asker
// names the authors of the messages it cannot open (`holders`): whoever wrote
// with a key holds it. Each named author who is a member AND has written in
// this conversation is signalled on their own account topic, which every one
// of their devices holds for the whole session. Bounded by the authors of what
// is being read, never by the membership — the cost argument above stands.
//
// AND IT WAKES THOSE HOLDERS WHOSE APP IS NOT RUNNING.
//
// Every frame above reaches only a socket open at that instant. A want is durable, so
// the commit that records a NEW one also owes each holder it signals (the asker's own
// account and the authors) one silent wake by tag, and charges the signal in the same
// commit (oramahost/archivewantwake.go, archivewantbudget.go): at most one wake per holder
// account per 15 minutes, a want still standing waking it again after that, sent through
// `archive-want-push-handler`, `{v, type, t}` and nothing else. The asker's own account is
// woken only when another of its devices would hear it.
//
//	Request:  { conversation_id, device_id, key_ids: [string], unopenable_from?: [user_id], holders?: [user_id] }
//	Response: { recorded: int }
package main

import oh "anchat/serverless/oramahost"

const maxKeyIDs = 200

// A key id is the base64 of a 32-byte hash (44 characters, archiveKey.ts
// `archiveKeyId`). Room to spare, and a bound: an id is stored and served to
// every member, so its length is not the asker's to choose.
const maxKeyIDLen = 64

// THE OPEN WANTS ONE DEVICE MAY HOLD IN ONE CONVERSATION.
// Nothing deletes a want for a key that does not exist, and wants used to be
// served oldest first to every holder: a member who filed a few hundred ids
// for no key kept them at the head of the list for ever, and the real wants
// behind them were never read. A device restoring a long history names the
// keys of what it is reading, a few per window; anything past this waits for
// its earlier wants to be answered (its reconcile asks again).
const maxOpenWantsPerDevice = 400

// wantHorizonMs: a want older than this is dropped (the events log's 7-day
// horizon). An honest asker that is still missing the key asks again on its
// next reconcile, fresh; a want for a key nobody holds goes away.
const wantHorizonMs = int64(7 * 24 * 60 * 60 * 1000)

// insertWantSQL records one want while the device holds fewer than
// maxOpenWantsPerDevice in the conversation. Counting and inserting are one
// statement, and the statements of one transaction see each other's rows, so a
// call cannot pass the cap in one go. Args: the want's five columns, then the
// conversation, the device and the cap.
const insertWantSQL = `INSERT INTO archive_key_wants
	   (conversation_id, key_id, requester_device_id, requester_user_id, created_at)
	 SELECT ?, ?, ?, ?, ?
	  WHERE (SELECT COUNT(*) FROM archive_key_wants
	          WHERE conversation_id = ? AND requester_device_id = ?) < ?
	 ON CONFLICT(conversation_id, key_id, requester_device_id) DO NOTHING`

// pruneWantsSQL drops the conversation's wants past the horizon, in the
// transaction that records new ones (idx_archive_key_wants_group). Args: the
// conversation, the oldest created_at kept.
const pruneWantsSQL = `DELETE FROM archive_key_wants WHERE conversation_id = ? AND created_at < ?`

// A group has one sender per envelope and a device meets a handful before it
// gives up; a list near this size is not a chat reporting what it read.
const maxUnopenableFrom = 50

// The authors of what one chat window cannot open: a handful.
const maxHolders = 20

type request struct {
	ConversationID string   `json:"conversation_id"`
	DeviceID       string   `json:"device_id"`
	KeyIDs         []string `json:"key_ids"`
	UnopenableFrom []string `json:"unopenable_from"`
	Holders        []string `json:"holders"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.DeviceID == "" || len(req.KeyIDs) == 0 {
		oh.AckError("VALIDATION_FAILED", "conversation_id, device_id and key_ids required", false)
		return
	}
	// Bounded so one call cannot be used to write an unbounded number of rows.
	// A window of messages names a handful of keys; anything near this ceiling
	// is not a chat scrolling back.
	if len(req.KeyIDs) > maxKeyIDs {
		oh.AckError("VALIDATION_FAILED", "too many key_ids in one want", false)
		return
	}
	if len(req.UnopenableFrom) > maxUnopenableFrom {
		oh.AckError("VALIDATION_FAILED", "too many unopenable_from entries", false)
		return
	}
	if len(req.Holders) > maxHolders {
		oh.AckError("VALIDATION_FAILED", "too many holders", false)
		return
	}
	for _, keyID := range req.KeyIDs {
		if len(keyID) > maxKeyIDLen {
			oh.AckError("VALIDATION_FAILED", "key_id too long", false)
			return
		}
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// Only a member may ask. A want names a key id and a conversation, so an
	// outsider posting them would learn nothing — but it would let anyone write
	// rows into a group they have no business in, and let them observe which
	// keys a group is using by watching what gets answered.
	// Not a participant, by name: a device that still holds
	// this conversation as its own reads the reason and converges, never the
	// words. A membership that could not be read is not "not a member".
	member, readable := oh.ParticipationOf(req.ConversationID, caller)
	if !readable {
		oh.AckError("STORAGE_ERROR", "participant lookup failed", true)
		return
	}
	if !member {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "not a participant of this conversation", false,
			map[string]interface{}{"reason": oh.ReasonNotAParticipant})
		return
	}
	// The device must be this account's, and not one it removed — one
	// question asked one way everywhere (oh.RequireActiveDevice).
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}

	// THE HOLDERS, read before the commit, because the commit owes each of them a wake: the asker's own account (its other devices hold what the account holds) and
	// each author the asker could not read who is a member AND has written here — naming anyone
	// else would let a member wake arbitrary accounts. A read that fails is said, not taken for
	// "nobody": nothing is recorded, and the asker posts the want again on its next reconcile.
	authors := []string{}
	if named := otherHolders(req.Holders, caller); len(named) > 0 {
		var ok bool
		authors, ok = authorsAmong(req.ConversationID, named)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the conversation's authors", true)
			return
		}
	}
	holders := append([]string{caller}, authors...)

	now := oh.NowMillis()
	ops := []oh.DBOp{oh.Exec(pruneWantsSQL, req.ConversationID, now-wantHorizonMs)}
	for _, keyID := range req.KeyIDs {
		if keyID == "" {
			continue
		}
		// DO NOTHING on conflict: asking twice for the same key is the ordinary
		// case (a chat re-read before anyone answered), and it must not move the
		// timestamp — a want that kept refreshing itself would look perpetually
		// new to the holder deciding what to answer first.
		ops = append(ops, oh.Exec(insertWantSQL,
			req.ConversationID, keyID, req.DeviceID, caller, now,
			req.ConversationID, req.DeviceID, maxOpenWantsPerDevice,
		))
	}
	if len(ops) == 1 {
		oh.AckError("VALIDATION_FAILED", "no usable key_ids", false)
		return
	}
	wantsEnd := len(ops)
	receipt := len(req.UnopenableFrom) > 0
	// The signal is charged IN THIS COMMIT, only where the call has news (archivewantbudget.go),
	// and the holders' wakes are owed in it only where the charge was recorded and a want was
	// added (archivewantwake.go): work that waits is written down, with the want it is for.
	spendAt := len(ops)
	ops = append(ops, oh.ArchiveWantSignalSpendOps(caller, now, receipt, req.ConversationID, req.DeviceID)...)
	wakesAt := len(ops)
	ops = append(ops, oh.ArchiveWantWakeOps(oh.ArchiveWant{
		ConversationID: req.ConversationID, DeviceID: req.DeviceID, Caller: caller, NowMs: now,
	}, holders)...)

	res, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("failed to record archive key wants", err)
		return
	}
	// The wants this call added: an id already asked for, or one past the cap,
	// adds none. Said, never assumed from what was sent.
	if len(res.Results) != len(ops) {
		oh.AckDBError("failed to record archive key wants", &oh.DBError{Op: "archive_key_wants",
			Code: oh.DBCodeMalformedEnvelope, Message: "an answer per statement was not returned"})
		return
	}
	recorded := int64(0)
	for _, r := range res.Results[1:wantsEnd] {
		recorded += r.RowsAffected
	}
	if !signalOwed(recorded, receipt, oh.ArchiveWantSignalSpent(res, spendAt)) {
		return
	}
	// The wakes this commit owed, sent now; what does not go stays owed for fanout-sweep.
	oh.SendArchiveWantWakes(oh.ArchiveWantOwed(res, wakesAt, holders))

	// AN EPHEMERAL EVENT, NOT A WAKE — and the difference decides whether anyone
	// hears it. A wake carries `ids` and tells the client "pull the topic"; the
	// client duly pulls the events log, which never held this, and nothing
	// happens. A want is not history and has no seq to catch up to, so it goes
	// out the way typing and presence do: a flat payload the receiver's handler
	// reads directly.
	//
	// This is the line that makes an answer prompt rather than eventual — a
	// holder with the app open responds within the round trip instead of
	// whenever it next happens to reconcile.
	// `unopenable_from` is echoed VERBATIM and the server draws no conclusion
	// from it. It names members whose ciphertext does not open on this device,
	// and only those members can act on it — by dropping their own session with
	// the asker. Acting is a local decision each of them makes after checking
	// its own id is in the list; a gateway that "helpfully" filtered or fanned
	// this out per member would be deciding whose sessions get reset.
	//
	// `requester_user_id` travels because a session is keyed on (user, device),
	// and the responder needs both to drop the right one.
	signal := map[string]interface{}{
		"type":                "archive-key.wanted",
		"conversation_id":     req.ConversationID,
		"requester_device_id": req.DeviceID,
		"requester_user_id":   caller,
		"unopenable_from":     req.UnopenableFrom,
		"timestamp":           now,
	}
	oh.PubSubPublishEvent("conversation/"+req.ConversationID, signal)

	// AND, FOR A ROOM, ON ITS PARENT GROUP'S TOPIC.
	//
	// A room's own topic has exactly one kind of subscriber: a device with THAT
	// room open. The holders are in the group, or nowhere. So the want was
	// recorded, `archivekey.wants` was taught to return a group's rooms' wants
	// along with its own — and none of it ran, because nothing told a holder to
	// look. The room stayed shut until somebody happened to open that exact
	// room on a device that had the key.
	//
	// ONE extra publish, not one per member. The alternative considered and
	// rejected was fanning to every member's feed, which turns a single
	// newcomer into a publish per member — the membership-sized cost this whole
	// design exists to avoid. The parent topic reaches whoever has the group
	// open, which is both cheap and precisely the population that can answer.
	//
	// The payload still names the ROOM, so the receiver reconciles the room and
	// finds the room's want. It is the delivery route that changes, not the
	// subject.
	if parent := oh.ParentGroupOf(req.ConversationID); parent != "" && parent != req.ConversationID {
		oh.PubSubPublishEvent("conversation/"+parent, signal)
	}

	// AND ON THE ASKER'S OWN ACCOUNT TOPIC, which every device of that account
	// holds for the whole session.
	//
	// The conversation topic reaches only devices with that chat open. For a
	// member's NEW device the most available holder is the member's OTHER
	// device — the same account, a member of every group it is in, always
	// online on this topic. A restored phone asked for the key of a public
	// group and nobody heard: its sibling did not have the group open, and the
	// group sat behind a spinner until someone happened to open it. One more
	// publish per want, to one account — not a fan-out per member.
	oh.PubSubPublishEvent("user/"+caller+"/account", signal)

	// AND ON THE ACCOUNT TOPIC OF EACH AUTHOR THE ASKER COULD NOT READ — the
	// members certain to hold the key (see the header), as read before the commit.
	for _, holder := range authors {
		oh.PubSubPublishEvent("user/"+holder+"/account", signal)
	}
	signalled := len(authors)

	oh.AckOk(map[string]interface{}{"recorded": recorded, "holders_signalled": signalled})
}

// The named holders, once each, without the asker (its own account topic is
// signalled above) and without blanks.
func otherHolders(named []string, caller string) []string {
	seen := map[string]bool{caller: true, "": true}
	out := make([]string, 0, len(named))
	for _, id := range named {
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}

// Which of `userIDs` are accepted, current participants of the conversation
// AND have written in it. ok=false when that could not be read.
func authorsAmong(conversationID string, userIDs []string) ([]string, bool) {
	placeholders := ""
	args := make([]interface{}, 0, len(userIDs)+1)
	args = append(args, conversationID)
	for i, id := range userIDs {
		if i > 0 {
			placeholders += ", "
		}
		placeholders += "?"
		args = append(args, id)
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !oh.DBQueryInto(
		`SELECT p.user_id AS user_id FROM conversation_participants p
		  WHERE p.conversation_id = ?
		    AND p.user_id IN (`+placeholders+`)
		    AND p.left_at IS NULL
		    AND (p.acceptance_status IS NULL OR p.acceptance_status = 'ACCEPTED')
		    AND EXISTS (SELECT 1 FROM messages m
		                 WHERE m.conversation_id = p.conversation_id
		                   AND m.sender_id = p.user_id)`,
		args,
		&rows,
	) {
		return nil, false
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.UserID)
	}
	return out, true
}

// signalOwed says whether this call's want is signalled, and
// answers the call when it is not. A call with no news — every id already
// asked for, or past the cap, and no retry receipt — signals nothing: the want
// it repeats is already where holders read it (archivekey-wants, and
// archivekey-wants-pending for a holder that was offline when it was first
// signalled). One with news was charged to the account's signal budget in the
// commit (oramahost/archivewantbudget.go); over it, the want stands and nobody is
// woken — no frame, and no wake owed (the wakes' condition reads the charge).
func signalOwed(recorded int64, receipt bool, spent bool) bool {
	if recorded == 0 && !receipt {
		oh.AckOk(map[string]interface{}{"recorded": 0, "holders_signalled": 0, "signal": "nothing_new"})
		return false
	}
	if !spent {
		oh.AckOk(map[string]interface{}{"recorded": recorded, "holders_signalled": 0, "signal": "over_budget"})
		return false
	}
	return true
}
