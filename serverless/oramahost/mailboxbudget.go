package oramahost

import "fmt"

// THE BUDGETS OF THE DELIVERY PLANE.
//
// What an account may mint and close, and what may be deposited through one
// door. They live in the lookups' table (0151) under keys of their own, like
// every other budget (userlookups.go: one row per unit, counted and recorded
// in one statement, so two calls in parallel cannot both take the last slot),
// with two differences that are the delivery plane's:
//
//   - a stamp is the MINUTE, not the millisecond (`looked_up_at` holds the
//     minute times 60 000): what the design keeps at rest is the minute, and a
//     budget row is at rest;
//   - a call may spend several units at once (a batch of doors, a list to
//     close): all of them or none, in the one statement.
//
// A deposit's budget is per DOOR, never per sender (the server does not know
// one): `dep:<door_id>`. Its stamps are checked and written inside the
// deposit's own commit (mailbox-deposit), and pruned with the delivery plane
// (mailbox-prune), since a door that stops being used is never spent on again
// and its rows would otherwise outlive it.
//
// The figures are the spec's starting values: configuration, here and nowhere
// else.
const (
	// ContactDoorBatch is the unit of contact doors: batches are padded to it,
	// so a batch's size says nothing beyond its padding.
	ContactDoorBatch = 32
	// ContactDoorBatchesPerDay: 64 batches of 32, 2048 contact doors a day. A
	// private group's admission mints one door for every other
	// member at once, so two admissions into 256-member groups in a day need
	// ~510 doors each; 512 a day could not cover them.
	ContactDoorBatchesPerDay = 64
	// IntroDoorsPerDay: intro doors an account may mint in a day.
	IntroDoorsPerDay = 2
	// QRDoorsPerHour / QRDoorsPerDay: friend-QR doors an account may mint. A code
	// lives ten minutes and an open, attended code screen puts up a new one about
	// every five (~13 an hour); the hour holds that and the friends made in it,
	// the day four such hours. Live at once: at most an hour's, each for ten minutes.
	QRDoorsPerHour = 30
	QRDoorsPerDay  = 120
	// DepositsPerDoorPerHour / DepositsPerDoorPerDay: what one door takes.
	DepositsPerDoorPerHour = 600
	DepositsPerDoorPerDay  = 2400
	// MailboxStoredMax bounds the deposits one mailbox stores at once, acknowledged or not: a device's mailbox is not a store without end. A device that reads
	// and acknowledges holds a page or two (MailboxPageMaxDeposits) plus what it cannot judge yet,
	// which it bounds itself (its held-wait caps, well under this), so the bound is met only by a
	// device away for weeks under heavy traffic. Counted from the rows (the deposits' primary key
	// leads with the mailbox), no counter to keep.
	//
	// NOT "no single contact fills it" (the re-check): a door's daily budget does not bound
	// what it keeps STORED — a peer holds several doors of an account at once (one per issuing
	// device, renewals overlapping, a co-member's pair doors kept when it becomes a contact), each
	// opens every mailbox of the account, and a deposit the device holds stays for the retention.
	// What bounds one contact is DoorStoredMax below: a door keeps at most that many stored in one
	// mailbox, so filling this bound takes 25 open doors of the account held at once, which only
	// the account's own hand-overs give, and a block closes them all.
	//
	// Past either bound a deposit is refused MAILBOX_FULL, ONE name for both (the sender cannot
	// tell "your door" from "the mailbox"); the sender handles it by that name (DepositScheduler).
	MailboxStoredMax = 100_000
	// DoorStoredMax bounds the deposits ONE door keeps stored in ONE mailbox at once
	// (`mailbox_door_stored`, oramahost/mailboxrefund.go; the re-check). The number: an honest
	// contact writing to a device away for two weeks at a busy 250 deposits a day (messages,
	// receipts, reactions, a group's traffic through a pair door) keeps ~3,500; 4,096 lies above
	// it, and 100,000 / 4,096 is 25 doors held at once to fill a mailbox alone. Charged in the
	// deposit's commit, refunded in the ack's and the prune's.
	DoorStoredMax = 4_096
	// SharedDoorsStoredMax bounds what the doors no contact holds alone (intro and friend-QR)
	// keep stored in ONE mailbox at once, TOGETHER (server migration 0270):
	// each such door is one door for everyone who holds it, and an account holds many at once
	// (IntroDoorsPerDay mints living days, QRDoorsPerDay living minutes), so door by door they could
	// take most of MailboxStoredMax and shut the mailbox to the account's contacts on an absent
	// device. Together they keep what one door may: strangers can never take more than 4,096 of
	// a mailbox's 100,000 from its contacts. What it does not change: a flood of strangers with
	// tokens still shuts these doors to every other stranger until the device is back (a stated
	// residual). Counted from the rows by door kind, in the deposit's commit; MAILBOX_FULL past
	// it, the one name.
	SharedDoorsStoredMax = 4_096

	// THE SAME ROOMS IN SIZE CLASSES. A
	// deposit is k classes of DepositClassBytes, 1 ≤ k ≤ WireDepositMaxClasses (oh.AckUnlessDepositFramed,
	// stored on the row as `size_class`), so a count of deposits bounds bytes only up to a factor of
	// eight: DoorStoredMax deposits of the largest class are 256 MiB kept by one door, in each of
	// the account's mailboxes. Each room is therefore held to a CLASS bound beside its count, a
	// deposit weighing its own k, the class a sender already pays in padding: no other weight
	// exists to drift from it. Judged in the same statements as the counts (mailbox-deposit), one
	// name past any of them: MAILBOX_FULL.
	//
	// DoorStoredClassesMax: one door in one mailbox, `mailbox_door_stored.classes` (server
	// migration 0275), charged in the deposit's commit by the deposit's k, refunded by the ack and
	// the prune by the k of the rows they delete. 8,192 classes of 8,192 B are 64 MiB; reached by
	// 1,024 deposits of the largest class — which the longest message carrying its handshake is
	// (eight classes, deposit-size-class.test.ts), so 1,024 longest messages from an honest
	// contact to a device away for weeks (Risk). A door of one-class deposits meets
	// DoorStoredMax first (4,096 classes): the class bound changes nothing for it.
	DoorStoredClassesMax = 8_192
	// SharedDoorsClassesMax: the intro and QR doors together in one mailbox, summed from the rows
	// by door kind over the deposits' covering index (server migration 0275).
	SharedDoorsClassesMax = 8_192
	// MailboxStoredClassesMax: one mailbox, summed from its rows over the same index. 131,072
	// classes are 1 GiB (100,000 deposits of the largest class were 6.1 GiB); 16 doors at their
	// class bound fill it, as 25 at their count bound fill MailboxStoredMax.
	MailboxStoredClassesMax = 131_072

	// THE RINGS' RESERVE (a call rings even when the callee's mailbox is
	// full). A ring's start and end are judged against every room above PLUS these: a mailbox or
	// a door at its bound still takes a ring, so the person still hears the call. Storage cannot
	// use the reserve: only a deposit carrying a ring's start or end enters it, and each is held to
	// its own ring budget (RingsPerDoorPerHour and RingEndsPerDoorPerHour per door,
	// RingsPerMailboxPerHour and RingEndsPerMailboxPerHour per mailbox), and the reserve itself is
	// bounded in classes, so even rings of the largest class keep it at 512 KiB. A stored
	// answer (`phase: "answer"`) is NOT given the reserve: it has no ring budget of its own (it
	// takes the deposit budget alone, 600 an hour), so it would fill the reserve in minutes; and
	// the client stores the answer as a plain deposit and relays it beside, so a caller whose own
	// mailbox is full still reads it on its socket. The shared doors' room has no reserve: only a
	// contact's door rings (RING_NEEDS_CONTACT).
	RingRoomReserveDeposits = 64
	RingRoomReserveClasses  = 64
	// RingReserveMaxClasses: the largest ring the reserve takes. "Ring" is the
	// sender's word about a sealed blob: a reserve open to any class was emptied by eight 8-class
	// "rings" from one door. Only a ring of at most this many classes enters it; a larger ring
	// deposit is judged against the ordinary rooms, as any deposit is. The number is the largest
	// REAL ring, measured with the client's encoders (tests/specs/ring-reserve-classes.test.ts):
	//   a group-call ring (group.seat: four roster seats at the longest device id, the adder's
	//   tier certificate, the seat secret, the ring's hash), with its handshake and the sender
	//   certificate: event 1,406 B, content Padmé'd to 1,792 B, deposit 8,529 B: TWO classes
	//   (8,192 B each, suite 2's class; it was one class of 12,288 B);
	//   a 1:1 ring (call.ring) carries the SDP offer, written after the vanilla-ICE wait so with
	//   its relay candidates: with its handshake one class holds an offer of up to 790 B, two
	//   classes one of up to 8,598 B. An audio+video offer is several kilobytes, below that: a
	//   first-contact video ring is TWO classes (the margin is the offer's: one past 8,598 B is
	//   three classes and takes the ordinary rooms, as any deposit does).
	// So two. 64 reserve classes then hold 32 rings, as many as the 60-an-hour mailbox ring
	// budget lets through in half an hour, where before 8 deposits took all of it.
	RingReserveMaxClasses = 2
	// RingReserveDoorDeposits / RingReserveDoorClasses: ONE door's share of the mailbox's rings'
	// reserve. The mailbox's reserve is one room for every door that rings
	// it, and one door's hourly ring budget alone (RingsPerDoorPerHour starts and
	// RingEndsPerDoorPerHour ends, 60 deposits of up to RingReserveMaxClasses classes) was more than
	// its 64 classes: one contact calling a full mailbox again and again took every ring the reserve
	// held for the rest. A ring may now go past the mailbox's own bound only while the rings its
	// door keeps stored in that mailbox (`mailbox_door_stored` under RingStoredTag) stay within
	// these: a quarter of the reserve, so it takes four doors to fill it and one door never can.
	// 16 classes are eight one-class calls (a start and an end each, in an answered session) or
	// five first-contact calls (a two-class ring, group or video, and its one-class end: three
	// classes each) waiting on an absent device. The share counts every ring the door keeps stored, those
	// that landed while the mailbox had room included: a door with that many rings waiting has
	// rung enough for the device to see, and the reserve is left to the others. A mailbox under
	// its own bound takes a ring whatever the share (the share is of the reserve only).
	RingReserveDoorDeposits = 16
	RingReserveDoorClasses  = 16

	// DoorRevokesPerDay: doors an account may close in a day.
	DoorRevokesPerDay = 1024
)

// MailboxRooms are the bounds one deposit is judged against: the mailbox's, its door's and the
// shared doors', each in deposits and in classes (mailbox-deposit binds them into the gate read
// and the commit alike, so the answer by name and the commit's own check never disagree).
type MailboxRooms struct {
	MailboxDeposits, MailboxClasses int
	DoorDeposits, DoorClasses       int
	SharedDeposits, SharedClasses   int
	// BaseMailboxDeposits / BaseMailboxClasses: the mailbox's own bound, without the reserve, and
	// ShareDeposits / ShareClasses the door's share of the reserve (RingReserveDoor*). A ring
	// that does not fit the base enters the reserve only within its door's share; for a deposit
	// without the reserve the base is the mailbox's room itself, so the share never decides.
	BaseMailboxDeposits, BaseMailboxClasses int
	ShareDeposits, ShareClasses             int
}

// MailboxRoomsFor is the rooms of a deposit of k classes: the bounds above, and for a ring's
// start or end (`ring`) of at most RingReserveMaxClasses classes the mailbox's and the door's
// raised by the rings' reserve. A larger "ring" is judged against the rooms alone: the reserve
// is held for what a real ring is. The shared doors' room is never raised: no
// intro or QR door rings. The mailbox's reserve is entered only within the door's share of it
// (ShareDeposits / ShareClasses, judged by mailbox-deposit's ringShareCond).
func MailboxRoomsFor(ring bool, k int) MailboxRooms {
	r := MailboxRooms{
		MailboxDeposits: MailboxStoredMax, MailboxClasses: MailboxStoredClassesMax,
		DoorDeposits: DoorStoredMax, DoorClasses: DoorStoredClassesMax,
		SharedDeposits: SharedDoorsStoredMax, SharedClasses: SharedDoorsClassesMax,
		BaseMailboxDeposits: MailboxStoredMax, BaseMailboxClasses: MailboxStoredClassesMax,
		ShareDeposits: RingReserveDoorDeposits, ShareClasses: RingReserveDoorClasses,
	}
	if ring && k <= RingReserveMaxClasses {
		r.MailboxDeposits += RingRoomReserveDeposits
		r.MailboxClasses += RingRoomReserveClasses
		r.DoorDeposits += RingRoomReserveDeposits
		r.DoorClasses += RingRoomReserveClasses
	}
	return r
}

// The reasons of a RATE_LIMITED delivery-plane call, each with `retry_after`
// (seconds). Retryable: the caller tries again later.
const (
	ReasonDoorMintBudget      = "door_mint_budget"
	ReasonDoorDepositBudget   = "door_deposit_budget"
	ReasonDoorRevokeBudget    = "door_revoke_budget"
	ReasonDoorMintSocketLimit = "door_mint_socket"
)

// The budget keys. Account ids are UUIDs and door ids hex, so no id spells a
// prefix.
func DoorMintBudgetKey(userID string) string   { return "doormint:" + userID }
func DoorIntroBudgetKey(userID string) string  { return "doorintro:" + userID }
func DoorQRBudgetKey(userID string) string     { return "doorqr:" + userID }
func DoorRevokeBudgetKey(userID string) string { return "doorrevoke:" + userID }
func DepositBudgetKey(doorID string) string    { return "dep:" + doorID }

// minuteStamp is the stamp of the minute holding `ms`, in milliseconds.
func minuteStamp(ms int64) int64 { return ms / 60000 * 60000 }

// spendUnitsSQL records `units` rows if, and only if, both windows have room
// for all of them. SQLite computes an INSERT … SELECT that reads its own target
// table whole before it inserts a row, so the counts are those before the
// statement: every row lands, or none (rows_affected units or 0).
const spendUnitsSQL = `INSERT INTO user_lookups (caller_user_id, looked_up_at)
 WITH RECURSIVE unit(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM unit WHERE i < ?)
 SELECT ?, ? FROM unit
  WHERE (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) + ? <= ?
    AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) + ? <= ?`

// spendUnits charges `units` to `key` against an hourly and a daily limit (a
// day-only budget passes its daily figure as the hourly one, which then never
// binds). allowed is true when they were recorded; over budget nothing is, and
// retryAfter is the seconds until all of them fit (at least 1).
func spendUnits(key string, units, hourLimit, dayLimit int) (retryAfter int, allowed bool, err error) {
	return spendUnitsKept(key, units, hourLimit, dayLimit, userLookupDayMs)
}

// spendUnitsKept is spendUnits whose own commit prunes the key's stamps older
// than `keepMs` (a day for the delivery plane; an hour for a stamp that says
// as much as a ring's).
func spendUnitsKept(key string, units, hourLimit, dayLimit int, keepMs int64) (retryAfter int, allowed bool, err error) {
	if units < 1 || units > hourLimit || units > dayLimit {
		return 0, false, fmt.Errorf("spend of %d units against limits %d/%d", units, hourLimit, dayLimit)
	}
	now := minuteStamp(NowMillis())
	res, err := DBTransaction([]DBOp{
		Exec(userLookupPruneSQL, key, now-keepMs),
		Exec(spendUnitsSQL, units, key, now,
			key, now-userLookupHourMs, units, hourLimit,
			key, now-userLookupDayMs, units, dayLimit),
	})
	if err != nil {
		return 0, false, err
	}
	if len(res.Results) != 2 {
		return 0, false, &DBError{Op: "delivery_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("want 2 results, got %d", len(res.Results))}
	}
	switch res.Results[1].RowsAffected {
	case int64(units):
		return 0, true, nil
	case 0:
	default:
		return 0, false, &DBError{Op: "delivery_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("a spend of %d recorded %d rows", units, res.Results[1].RowsAffected)}
	}
	retryAfter, err = budgetRetryAfter(key, now, units, hourLimit, dayLimit)
	return retryAfter, false, err
}

// budgetRetryAfter reads `key`'s stamps of the last day and says how long until
// `units` more fit both windows: a window holding n with limit L needs n-L+units
// of its oldest gone, which is retryAfterFor's one-unit wait at the limit
// L-units+1.
func budgetRetryAfter(key string, now int64, units, hourLimit, dayLimit int) (int, error) {
	var stamps []struct {
		At int64 `json:"looked_up_at"`
	}
	if err := DBQueryV2(userLookupStampsSQL, []interface{}{key, now - userLookupDayMs}, &stamps); err != nil {
		return 0, err
	}
	at := make([]int64, len(stamps))
	for i, s := range stamps {
		at[i] = s.At
	}
	return retryAfterFor(at, now, hourLimit-units+1, dayLimit-units+1), nil
}

// AckDoorMintBudgetSpent charges a batch of `count` doors of `kind` to the
// account and reports true when it may go on; over budget it has answered
// RATE_LIMITED `door_mint_budget` with `retry_after`, a host failure as one.
// A contact batch costs count/ContactDoorBatch units (count is a whole number
// of batches, checked by the router and the function); an intro door one.
func AckDoorMintBudgetSpent(userID, kind string, count int) bool {
	var retryAfter int
	var allowed bool
	var err error
	switch kind {
	case "contact":
		units := count / ContactDoorBatch
		retryAfter, allowed, err = spendUnits(DoorMintBudgetKey(userID), units,
			ContactDoorBatchesPerDay, ContactDoorBatchesPerDay)
	case "intro":
		retryAfter, allowed, err = spendUnits(DoorIntroBudgetKey(userID), count,
			IntroDoorsPerDay, IntroDoorsPerDay)
	case "qr":
		retryAfter, allowed, err = spendUnits(DoorQRBudgetKey(userID), count,
			QRDoorsPerHour, QRDoorsPerDay)
	default:
		err = fmt.Errorf("no door kind %q", kind)
	}
	return ackBudget("door-mint: step:budget_failed", ReasonDoorMintBudget, retryAfter, allowed, err)
}

// AckDoorRevokeBudgetSpent charges `n` closed doors to the account, as
// AckDoorMintBudgetSpent does (RATE_LIMITED `door_revoke_budget`).
func AckDoorRevokeBudgetSpent(userID string, n int) bool {
	retryAfter, allowed, err := spendUnits(DoorRevokeBudgetKey(userID), n, DoorRevokesPerDay, DoorRevokesPerDay)
	return ackBudget("door-revoke: step:budget_failed", ReasonDoorRevokeBudget, retryAfter, allowed, err)
}

// DepositBudgetGate is the condition, read inside a deposit's commit, that one
// more deposit through `doorID` fits both of its windows at `nowMs`.
func DepositBudgetGate(doorID string, nowMs int64) Cond {
	now := minuteStamp(nowMs)
	key := DepositBudgetKey(doorID)
	return Cond{
		SQL: `(SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
		  AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?`,
		Args: []interface{}{key, now - userLookupHourMs, DepositsPerDoorPerHour,
			key, now - userLookupDayMs, DepositsPerDoorPerDay},
	}
}

// DepositBudgetPruneOp ends the door's stamps older than the day window, in
// the commit that may add the next one.
func DepositBudgetPruneOp(doorID string, nowMs int64) DBOp {
	return Exec(userLookupPruneSQL, DepositBudgetKey(doorID), minuteStamp(nowMs)-userLookupDayMs)
}

// DepositBudgetStampOp records one deposit through `doorID`, only where
// `landed` holds (the deposit this commit inserted is there).
func DepositBudgetStampOp(doorID string, nowMs int64, landed Cond) DBOp {
	return Exec(`INSERT INTO user_lookups (caller_user_id, looked_up_at) SELECT ?, ? WHERE `+landed.SQL,
		append([]interface{}{DepositBudgetKey(doorID), minuteStamp(nowMs)}, landed.Args...)...)
}

// DepositBudgetRetryAfter is how long until one more deposit through `doorID`
// fits, read from its stamps.
func DepositBudgetRetryAfter(doorID string, nowMs int64) (int, error) {
	return budgetRetryAfter(DepositBudgetKey(doorID), minuteStamp(nowMs), 1,
		DepositsPerDoorPerHour, DepositsPerDoorPerDay)
}

// THE RING BUDGET. A 1:1 call rings through a `contact` door, which names no
// caller, so a ring is charged where the server sees it: the DOOR it comes
// through INTO the MAILBOX it rings (one window per (door, mailbox), so a
// contact with five devices is rung on each as one person rings one), and the
// MAILBOX whichever door rang it. A ring's start is judged and stamped inside
// the deposit's own commit (mailbox-deposit), as the deposit budget is. A
// ring's END is pushed at high priority too (an iPhone's CallKit call and an
// Android full-screen ring end at it), so it has a small budget of its own on
// the same two keys' shape (on the deposit budget alone it was
// a 600-an-hour push channel): RingEndsPerDoorPerHour /
// RingEndsPerMailboxPerHour. A stored answer pushes nothing and takes the
// deposit budget alone.
//
// The stamps are a call log at rest while they live, so they live an HOUR:
// prune-ring-stamps deletes every one past the hour window (a cron, every ten
// minutes), and each ring's commit prunes its own keys' old ones. Their keys
// lie OUTSIDE the `dep:` range on purpose: the delivery plane's day-old prune
// would keep them a day.
//
// THE RELAY COUNTER. A relayed frame (`mailbox.relay`) leaves no stamp per
// door: the router limits a door socket's relays in its own memory
// (RelaysPerSocketPerMinute), and the server keeps ONE counter per mailbox —
// the hour it counts and how many frames reached the mailbox in it, on the
// mailbox's own `mailbox_seq` row (migration 0247) — so a flood into one
// device stops at RelaysPerMailboxPerHour whatever sockets it comes on.
const (
	RingsPerDoorPerHour      = 20
	RingsPerMailboxPerHour   = 60
	RelaysPerSocketPerMinute = 30
	RelaysPerMailboxPerHour  = 2400
	// A rung device is ended once per call (a cancel, or `call.taken`), and an
	// answering device tells each sibling once: twice the rings leaves room for
	// both, and nothing for a flood.
	RingEndsPerDoorPerHour    = 2 * RingsPerDoorPerHour
	RingEndsPerMailboxPerHour = 2 * RingsPerMailboxPerHour
)

// ReasonDoorRingBudget / ReasonRelayBudget — the reasons of a RATE_LIMITED
// ring and relay, with `retry_after`.
const (
	ReasonDoorRingBudget    = "door_ring_budget"
	ReasonDoorRingEndBudget = "door_ring_end_budget"
	ReasonRelayBudget       = "relay_budget"
)

// RingStampsKeep is how long a ring stamp lives: its hour window.
const RingStampsKeep = userLookupHourMs

// RingDoorBudgetKey is the ring budget of a door into one mailbox.
func RingDoorBudgetKey(doorID, mailboxID string) string { return "ring:" + doorID + ":" + mailboxID }

// RingMailboxBudgetKey is a mailbox's ring budget.
func RingMailboxBudgetKey(mailboxID string) string { return "ringm:" + mailboxID }

// RingEndDoorBudgetKey is the ring-end budget of a door into one mailbox.
func RingEndDoorBudgetKey(doorID, mailboxID string) string {
	return "ringe:" + doorID + ":" + mailboxID
}

// RingEndMailboxBudgetKey is a mailbox's ring-end budget.
func RingEndMailboxBudgetKey(mailboxID string) string { return "ringem:" + mailboxID }

// RingStampsPruneSQL deletes ring, ring-end and call-key claim stamps past the
// hour, a batch at a time: the `ring:`, `ringm:`, `ringe:`, `ringem:` and
// `ringk:` prefix ranges (`;` follows `:`), so the read uses the lookups'
// index. Args: the floor, the batch size.
const RingStampsPruneSQL = `DELETE FROM user_lookups WHERE rowid IN
   (SELECT rowid FROM user_lookups
     WHERE ((caller_user_id >= 'ring:' AND caller_user_id < 'ring;')
         OR (caller_user_id >= 'ringm:' AND caller_user_id < 'ringm;')
         OR (caller_user_id >= 'ringe:' AND caller_user_id < 'ringe;')
         OR (caller_user_id >= 'ringem:' AND caller_user_id < 'ringem;')
         OR (caller_user_id >= 'ringk:' AND caller_user_id < 'ringk;'))
       AND looked_up_at <= ? LIMIT ?)`

// RingClaimsPruneSQL deletes the ring pushes' claims past the hour
// (`mailbox_rings`, one row per ring deposit pushed: a ring log at rest while
// it lives). Args: the floor minute, the batch size.
const RingClaimsPruneSQL = `DELETE FROM mailbox_rings WHERE rowid IN
   (SELECT rowid FROM mailbox_rings WHERE rung_min <= ? LIMIT ?)`

// RelayCountersPruneSQL clears a mailbox's relay counter once its hour has
// passed: the hour and count of a mailbox's relayed frames
// say that it was in a call that hour, so they do not outlive it. Args: the
// current hour, the batch size.
const RelayCountersPruneSQL = `UPDATE mailbox_seq SET relay_hour = 0, relay_count = 0
  WHERE rowid IN (SELECT rowid FROM mailbox_seq WHERE relay_count > 0 AND relay_hour < ? LIMIT ?)`

// RingRoomSQL: one more ring fits the (door, mailbox) hour and the mailbox's
// hour, a condition a ring's commit holds its insert to (RingBudgetGate binds
// it). Args: door key, hour floor, door limit, mailbox key, hour floor,
// mailbox limit.
const RingRoomSQL = `(SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
		  AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?`

// RingBudgetGate is the condition, read inside a ring's commit, that one more
// ring through `doorID` into `mailboxID` fits both hours at `nowMs`.
func RingBudgetGate(doorID, mailboxID string, nowMs int64) Cond {
	now := minuteStamp(nowMs)
	return Cond{SQL: RingRoomSQL, Args: []interface{}{
		RingDoorBudgetKey(doorID, mailboxID), now - userLookupHourMs, RingsPerDoorPerHour,
		RingMailboxBudgetKey(mailboxID), now - userLookupHourMs, RingsPerMailboxPerHour,
	}}
}

// RingBudgetPruneOps end the two keys' stamps past the hour, in the commit
// that may add the next.
func RingBudgetPruneOps(doorID, mailboxID string, nowMs int64) []DBOp {
	floor := minuteStamp(nowMs) - RingStampsKeep
	return []DBOp{
		Exec(userLookupPruneSQL, RingDoorBudgetKey(doorID, mailboxID), floor),
		Exec(userLookupPruneSQL, RingMailboxBudgetKey(mailboxID), floor),
	}
}

// ringStampSQL records one ring under a key, only where `landed` holds.
const ringStampSQL = `INSERT INTO user_lookups (caller_user_id, looked_up_at) SELECT ?, ? WHERE `

// RingBudgetStampOps record one ring through `doorID` into `mailboxID`, only
// where `landed` holds (the ring's deposit this commit inserted is there).
func RingBudgetStampOps(doorID, mailboxID string, nowMs int64, landed Cond) []DBOp {
	now := minuteStamp(nowMs)
	return []DBOp{
		Exec(ringStampSQL+landed.SQL, append([]interface{}{RingDoorBudgetKey(doorID, mailboxID), now}, landed.Args...)...),
		Exec(ringStampSQL+landed.SQL, append([]interface{}{RingMailboxBudgetKey(mailboxID), now}, landed.Args...)...),
	}
}

// RingBudgetRetryAfter is how long until one more ring through `doorID` into
// `mailboxID` fits both hours, read from their stamps.
func RingBudgetRetryAfter(doorID, mailboxID string, nowMs int64) (int, error) {
	now := minuteStamp(nowMs)
	door, err := budgetRetryAfter(RingDoorBudgetKey(doorID, mailboxID), now, 1, RingsPerDoorPerHour, 24*RingsPerDoorPerHour)
	if err != nil {
		return 0, err
	}
	box, err := budgetRetryAfter(RingMailboxBudgetKey(mailboxID), now, 1, RingsPerMailboxPerHour, 24*RingsPerMailboxPerHour)
	if err != nil {
		return 0, err
	}
	if box > door {
		return box, nil
	}
	return door, nil
}

// RingEndBudgetGate is the condition, read inside a ring end's commit, that
// one more end through `doorID` into `mailboxID` fits both hours at `nowMs`
// (the same statement as a ring's, on the end's keys and figures).
func RingEndBudgetGate(doorID, mailboxID string, nowMs int64) Cond {
	now := minuteStamp(nowMs)
	return Cond{SQL: RingRoomSQL, Args: []interface{}{
		RingEndDoorBudgetKey(doorID, mailboxID), now - userLookupHourMs, RingEndsPerDoorPerHour,
		RingEndMailboxBudgetKey(mailboxID), now - userLookupHourMs, RingEndsPerMailboxPerHour,
	}}
}

// RingEndBudgetPruneOps end the two end keys' stamps past the hour, in the
// commit that may add the next.
func RingEndBudgetPruneOps(doorID, mailboxID string, nowMs int64) []DBOp {
	floor := minuteStamp(nowMs) - RingStampsKeep
	return []DBOp{
		Exec(userLookupPruneSQL, RingEndDoorBudgetKey(doorID, mailboxID), floor),
		Exec(userLookupPruneSQL, RingEndMailboxBudgetKey(mailboxID), floor),
	}
}

// RingEndBudgetStampOps record one ring end, only where `landed` holds.
func RingEndBudgetStampOps(doorID, mailboxID string, nowMs int64, landed Cond) []DBOp {
	now := minuteStamp(nowMs)
	return []DBOp{
		Exec(ringStampSQL+landed.SQL, append([]interface{}{RingEndDoorBudgetKey(doorID, mailboxID), now}, landed.Args...)...),
		Exec(ringStampSQL+landed.SQL, append([]interface{}{RingEndMailboxBudgetKey(mailboxID), now}, landed.Args...)...),
	}
}

// RingEndBudgetRetryAfter is how long until one more ring end fits both hours.
func RingEndBudgetRetryAfter(doorID, mailboxID string, nowMs int64) (int, error) {
	now := minuteStamp(nowMs)
	door, err := budgetRetryAfter(RingEndDoorBudgetKey(doorID, mailboxID), now, 1, RingEndsPerDoorPerHour, 24*RingEndsPerDoorPerHour)
	if err != nil {
		return 0, err
	}
	box, err := budgetRetryAfter(RingEndMailboxBudgetKey(mailboxID), now, 1, RingEndsPerMailboxPerHour, 24*RingEndsPerMailboxPerHour)
	if err != nil {
		return 0, err
	}
	if box > door {
		return box, nil
	}
	return door, nil
}

// RelayCountSQL counts one relayed frame into a mailbox on its counter: a
// new hour starts the count at 1, the same hour adds one while under the
// limit. Rows affected 1: counted; 0: over the hour's limit (or no mailbox).
// Args: the hour, the hour, the mailbox, the hour, the limit.
const RelayCountSQL = `UPDATE mailbox_seq
   SET relay_count = CASE WHEN relay_hour = ? THEN relay_count + 1 ELSE 1 END,
       relay_hour = ?
 WHERE mailbox_id = ? AND (relay_hour <> ? OR relay_count < ?)`

// AckRelayCounted counts one relay into `mailboxID` and reports true when it
// may go on; otherwise it has answered (RATE_LIMITED `relay_budget` with
// `retry_after` until the next hour, or a host failure).
func AckRelayCounted(mailboxID string, nowMs int64) bool {
	hour := nowMs / userLookupHourMs
	res, err := DBTransaction([]DBOp{Exec(RelayCountSQL, hour, hour, mailboxID, hour, RelaysPerMailboxPerHour)})
	if err != nil {
		AckDBError("mailbox-relay: step:count", err)
		return false
	}
	if res.At(0).RowsAffected == 1 {
		return true
	}
	retryAfter := int(((hour+1)*userLookupHourMs - nowMs + 999) / 1000)
	if retryAfter < 1 {
		retryAfter = 1
	}
	AckReason("RATE_LIMITED", ReasonRelayBudget, true, map[string]interface{}{"retry_after": retryAfter})
	return false
}

// THE CALLS-OFF BUDGET: `mailbox.rings-off` is a setting's switch, charged to
// the account with the figures of the door flags (door-presence-flags).
const (
	RingsOffCallsPerHour = 120
	RingsOffCallsPerDay  = 1000
)

// ReasonRingsOffBudget — the reason of a RATE_LIMITED `mailbox.rings-off`.
const ReasonRingsOffBudget = "rings_off_budget"

// RingsOffBudgetKey is the account's calls-off budget in user_lookups.
func RingsOffBudgetKey(userID string) string { return "ringsoff:" + userID }

// AckRingsOffBudgetSpent charges one `mailbox.rings-off` call to the account
// and reports true when it may go on; otherwise it has answered.
func AckRingsOffBudgetSpent(userID string) bool {
	retryAfter, allowed, err := spendUnits(RingsOffBudgetKey(userID), 1, RingsOffCallsPerHour, RingsOffCallsPerDay)
	return ackBudget("mailbox-rings-off: step:budget_failed", ReasonRingsOffBudget, retryAfter, allowed, err)
}
