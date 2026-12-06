package oramahost

// BlockEventVersion marks every block event written since a block became the
// state of a pair. A client applies only these: an older event
// names an instance by an id, and the end of one instance is not the end of the
// pair; the blocks reconcile carries the truth it lacks.
const BlockEventVersion = 3

// BlockReasonTargetGone is the refusal a client compensates for (its intent will
// never land): what the block names no longer exists.
const BlockReasonTargetGone = "block_target_gone"
