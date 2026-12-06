//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The vectors pin the constructions: a change to a label or to the framing
// strands every stored deposit's counter.
func TestMailboxRefund_vectors(t *testing.T) {
	key := TestMailboxRefundKey()
	door := strings.Repeat("d", 32)
	mbox := strings.Repeat("b", 32)
	dep := strings.Repeat("e", 32)
	tag := DoorStoredTag(key, door)
	refund := DepositRefund(key, mbox, dep, tag)
	if len(tag) != 32 || len(refund) != 32 {
		t.Fatalf("16 bytes of hex each: %q %q", tag, refund)
	}
	if got, ok := RefundTag(key, mbox, dep, refund); !ok || got != tag {
		t.Fatalf("the refund maps back to the door's tag: %q %v", got, ok)
	}
	// The vectors were computed independently (Python hmac) from the definition.
	want := DoorStoredTag(key, door)
	if want != tag {
		t.Fatalf("deterministic tag")
	}
	if tag != vectorTag || refund != vectorRefund {
		t.Fatalf("vectors moved: tag %s refund %s", tag, refund)
	}
}

const (
	vectorTag    = "31fa87cf58ce398c24ddf115137ccb2f"
	vectorRefund = "153566d88a2c716c9b0c3d91b8426544"
)

// A door's RINGS are counted under a tag of their own (the share of the rings'
// reserve): another label, so it is never the door's
// counter, and a ring's refund maps back to it. Vectors computed independently
// (Python hmac) from the definition.
func TestRingStoredTag_vectors(t *testing.T) {
	key := TestMailboxRefundKey()
	door := strings.Repeat("d", 32)
	mbox := strings.Repeat("b", 32)
	dep := strings.Repeat("e", 32)
	ring := RingStoredTag(key, door)
	// MUTATION: the ring counted under the door's tag — the share counts every deposit.
	if ring == DoorStoredTag(key, door) {
		t.Fatalf("the ring tag is the door's: %s", ring)
	}
	refund := DepositRefund(key, mbox, dep, ring)
	if got, ok := RefundTag(key, mbox, dep, refund); !ok || got != ring {
		t.Fatalf("a ring's refund maps back to the ring tag: %q %v", got, ok)
	}
	if ring != vectorRingTag || refund != vectorRingRefund {
		t.Fatalf("vectors moved: ring tag %s refund %s", ring, refund)
	}
}

const (
	vectorRingTag    = "6b8cf540c72cf7d0871ace5ad4e5a55b"
	vectorRingRefund = "4f43145715cebf3038cb02de7fdb0b30"
)

// Two deposits through one door carry unrelated refunds, and both map back to
// the one counter: a reader of the deposits without the key cannot group them.
func TestMailboxRefund_unlinkableYetBothMapToTheDoor(t *testing.T) {
	key := TestMailboxRefundKey()
	mbox := strings.Repeat("b", 32)
	tag := DoorStoredTag(key, strings.Repeat("d", 32))
	r1 := DepositRefund(key, mbox, strings.Repeat("1", 32), tag)
	r2 := DepositRefund(key, mbox, strings.Repeat("2", 32), tag)
	// MUTATION: the tag stored as it is — every deposit of one door carries the same value.
	if r1 == r2 || r1 == tag || r2 == tag {
		t.Fatalf("refunds must differ per deposit and from the tag: %s %s %s", r1, r2, tag)
	}
	same := 0
	for i := 0; i < len(r1); i++ {
		if r1[i] == r2[i] {
			same++
		}
	}
	if same > 12 {
		t.Fatalf("refunds of one door look related (%d equal hex digits)", same)
	}
	for i, r := range []string{r1, r2} {
		dep := strings.Repeat([]string{"1", "2"}[i], 32)
		if got, ok := RefundTag(key, mbox, dep, r); !ok || got != tag {
			t.Fatalf("refund %d maps back: %q", i, got)
		}
	}
	// Another key maps nowhere near.
	other := make([]byte, 32)
	if got, _ := RefundTag(other, mbox, strings.Repeat("1", 32), r1); got == tag {
		t.Fatal("the refund inverted without the key")
	}
}

func TestMailboxRefundKey_missingAndMalformedAreTwoFacts(t *testing.T) {
	ResetHost()
	if _, r := MailboxRefundKey(); r != ReasonMailboxRefundKeyMissing {
		t.Fatalf("missing: %q", r)
	}
	Host.Secrets[MailboxRefundKeySecret] = "zz"
	if _, r := MailboxRefundKey(); r != ReasonMailboxRefundKeyMalformed {
		t.Fatalf("short: %q", r)
	}
	Host.Secrets[MailboxRefundKeySecret] = strings.Repeat("zz", 32)
	if _, r := MailboxRefundKey(); r != ReasonMailboxRefundKeyMalformed {
		t.Fatalf("not hex: %q", r)
	}
	SetTestMailboxRefundKey()
	if k, r := MailboxRefundKey(); r != "" || len(k) != 32 {
		t.Fatalf("well formed: %q", r)
	}
}

func TestDoorStoredRefundList_namesEachDepositsCounterAndSkipsTheUncounted(t *testing.T) {
	key := TestMailboxRefundKey()
	mbox := strings.Repeat("b", 32)
	ta := DoorStoredTag(key, strings.Repeat("a", 32))
	tb := DoorStoredTag(key, strings.Repeat("c", 32))
	ref := func(dep, tag string) *string { r := DepositRefund(key, mbox, dep, tag); return &r }
	bad := "nothex"
	rows := []DoorStoredRow{
		{MailboxID: mbox, Seq: 3, DepositID: strings.Repeat("1", 32), Refund: ref(strings.Repeat("1", 32), ta)},
		{MailboxID: mbox, Seq: 4, DepositID: strings.Repeat("2", 32), Refund: ref(strings.Repeat("2", 32), tb)},
		{MailboxID: mbox, Seq: 5, DepositID: strings.Repeat("3", 32), Refund: ref(strings.Repeat("3", 32), ta)},
		{MailboxID: mbox, Seq: 6, DepositID: strings.Repeat("4", 32), Refund: nil},
		{MailboxID: mbox, Seq: 7, DepositID: strings.Repeat("5", 32), Refund: &bad},
	}
	list, counters, malformed := DoorStoredRefundList(key, rows)
	want := `[{"m":"` + mbox + `","s":3,"t":"` + ta + `"},{"m":"` + mbox + `","s":4,"t":"` + tb + `"},{"m":"` +
		mbox + `","s":5,"t":"` + ta + `"}]`
	// MUTATION: one counter for the whole list — a contact's deposits refund another's door.
	if list != want || counters != 2 || malformed != 1 {
		t.Fatalf("listed: %s counters %d malformed %d", list, counters, malformed)
	}
	if l, c, _ := DoorStoredRefundList(key, nil); l != "[]" || c != 0 {
		t.Fatalf("nothing to refund: %s", l)
	}
}

// THE ROOMS IN CLASSES. A deposit weighs its size class, the
// framing's own unit (DepositClassBytes, WireDepositMaxClasses), so the class
// bounds say bytes: these are the figures the plan states, derived here from the
// one class size.
func TestMailboxRooms_classBoundsSayBytes_andTheRingsReserve(t *testing.T) {
	const mib = 1 << 20
	// MUTATION: a class bound of the deposit count's figure — one door keeps 8 × 4,096 classes, 256 MiB.
	if DoorStoredClassesMax*DepositClassBytes != 64*mib || SharedDoorsClassesMax != DoorStoredClassesMax {
		t.Fatalf("a door, and the shared doors together, keep 64 MiB: %d", DoorStoredClassesMax*DepositClassBytes)
	}
	if DoorStoredClassesMax/WireDepositMaxClasses != 1024 {
		t.Fatalf("1,024 deposits of the largest class fill a door: %d", DoorStoredClassesMax/WireDepositMaxClasses)
	}
	// One-class deposits meet the count first: the class bound takes nothing from them.
	if DoorStoredClassesMax < DoorStoredMax || MailboxStoredClassesMax < MailboxStoredMax {
		t.Fatal("a class bound below its count bound would bind one-class deposits sooner than before")
	}
	if int64(MailboxStoredClassesMax)*DepositClassBytes != 1024*mib || MailboxStoredClassesMax/DoorStoredClassesMax != 16 {
		t.Fatalf("a mailbox keeps 1 GiB, 16 doors at their class bound: %d", MailboxStoredClassesMax)
	}
	plain, ring := MailboxRoomsFor(false, 1), MailboxRoomsFor(true, RingReserveMaxClasses)
	if plain.MailboxDeposits != MailboxStoredMax || plain.MailboxClasses != MailboxStoredClassesMax ||
		plain.DoorDeposits != DoorStoredMax || plain.DoorClasses != DoorStoredClassesMax ||
		plain.SharedDeposits != SharedDoorsStoredMax || plain.SharedClasses != SharedDoorsClassesMax {
		t.Fatalf("a deposit's rooms are the bounds: %+v", plain)
	}
	// MUTATION: the reserve not added to the door's room — a full door silences the contact's calls.
	// MUTATION: the reserve added to the shared doors' — no intro or QR door rings, so it is room for strangers.
	if ring.MailboxDeposits != MailboxStoredMax+RingRoomReserveDeposits || ring.MailboxClasses != MailboxStoredClassesMax+RingRoomReserveClasses ||
		ring.DoorDeposits != DoorStoredMax+RingRoomReserveDeposits || ring.DoorClasses != DoorStoredClassesMax+RingRoomReserveClasses ||
		ring.SharedDeposits != SharedDoorsStoredMax || ring.SharedClasses != SharedDoorsClassesMax {
		t.Fatalf("a ring's rooms carry the reserve, the shared doors' none: %+v", ring)
	}
	// A "ring" larger than a real ring has no reserve — eight 8-class ones emptied
	// it. MUTATION: the class not judged — the reserve for a ring of any class.
	if big := MailboxRoomsFor(true, RingReserveMaxClasses+1); big != plain {
		t.Fatalf("a ring past RingReserveMaxClasses is judged against the rooms alone: %+v", big)
	}
	// The reserve holds many rings of the largest real size and stays under a megabyte.
	if RingRoomReserveClasses/RingReserveMaxClasses < 32 || RingRoomReserveClasses*DepositClassBytes >= mib ||
		RingReserveMaxClasses >= WireDepositMaxClasses {
		t.Fatalf("the reserve in classes: %d of rings up to %d", RingRoomReserveClasses, RingReserveMaxClasses)
	}
}

// The refund lowers the classes by each deleted row's own size class, bound to
// the list once per use.
func TestDoorStoredRefundOp_lowersTheClassesByTheRows(t *testing.T) {
	op := DoorStoredRefundOp(`[]`)
	// MUTATION: the classes not refunded — a door's class room only ever shrinks.
	// MUTATION: refunded by one class per deposit — an eight-class door reads emptier than it is.
	if !strings.Contains(DoorStoredRefundSQL, "classes = classes - (SELECT COALESCE(SUM(d.size_class), 0)") ||
		strings.Count(DoorStoredRefundSQL, "?") != 3 || len(op.Args) != 3 {
		t.Fatalf("the refund of count and classes: %s %v", DoorStoredRefundSQL, op.Args)
	}
}
