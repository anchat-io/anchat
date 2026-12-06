package oramahost

// A BLOCK IS THE STATE OF A PAIR, DECIDED LIKE A MUTE.
//
// A block used to be an instance named by an id its device generated, and its
// end a tombstone kept for ever (tickets 3173, 3179; migration 0097): the table
// grew with every block/unblock CYCLE, and could not be pruned, because a block
// op that cannot be sent is parked and sent again at every boot — there is no
// age after which a late block can no longer arrive.
//
// Now the block is ONE row per (owner, target) in group_blocks, and a change to it is judged by what its device knew
// (decisions.go): a block or an unblock carries `base_seq`, how far
// its device had read the owner's blocks topic when the user decided, and is
// refused CONFLICT `stale_write` when another decider changed the pair above it.
// The same decider is never held against itself: its outbox sends a pair's
// changes in the order they were made (outboxOrder.ts). So a late block of a
// pair another device unblocked since stays unblocked, whatever the age of the
// op, and the memory of it is one decision row per pair — bounded by pairs, not
// cycles. A person cannot grow it fast either: a block budget (blockbudget.go).
//
// Every guard is inside the write it guards, in one commit with the owner's
// blocks-topic seq allocated first; what to announce is told by that commit
// (`Applied`, and for an unblock whether a block stood), never by a read before
// it. The change is a client write (blockwrite.go): its record answers every
// later send of the same request as its commit answered it.

// BlockKind is what a block stops: a group. A PERSON's block left the server:
// it is the blocker's own account record, and what it closes is the
// doors that blocker handed, so no server row names the pair. A
// person's CALLS block left it the same way: the account record
// `call-block`, and a flag on each door handed to that person (`rings`,
// door-ring-flags).
type BlockKind string

const (
	BlockGroup BlockKind = "GROUP"
)

type blockTable struct{ name, owner, target string }

// blockDecisionKind names the value a kind's change decides, in state_decisions:
// the block and the unblock of a pair are the two halves of one value.
var blockDecisionKinds = map[BlockKind]string{
	BlockGroup: "block-group",
}

var blockTables = map[BlockKind]blockTable{
	BlockGroup: {"group_blocks", "user_id", "conversation_id"},
}

// BlocksTopic is the owner's topic every change to their blocks stands on.
func BlocksTopic(owner string) string { return "user/" + owner + "/blocks" }

// BlockValue names one pair's block: its kind, whose it is and what it stops
// (a conversation id for a group), and when the change was made on its device.
type BlockValue struct {
	Kind   BlockKind
	Owner  string
	Target string
	At     string
}

// BlockNotice is an event announced only when the change applied in this
// commit, on one of the OWNER's topics. (A copy for the person blocked, told
// only of a block that stood and carrying no seq, existed for the person's
// block; it left the server with it.)
type BlockNotice struct {
	Topic string
	Type  string
	Data  map[string]interface{}
}
