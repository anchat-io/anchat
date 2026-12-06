package oramahost

// A BLOCK CHANGE IS A CLIENT WRITE, JUDGED BY WHAT ITS DEVICE KNEW.
//
// The rules stand as blocks.go states them. The commit builds its answer from
// the rows it wrote, stores it in the write's record, and every later send of
// the request is answered the same. Its home is the owner's blocks topic: the
// seq allocated first, only where the guard holds, is the change's.
//
// The guard is the decision's (decisions.go), built where the function commits
// (so the server SQL lint reads it): `d.Guard()` for an unblock, `d.Within(alive)`
// for a block — refused CONFLICT `stale_write` when another decider changed the
// pair above its base_seq. A block of a pair whose target is gone (a vanished
// user, a deleted group) is refused NOT_FOUND `block_target_gone` first, a fact
// of its own (`d.RefusalOr`), so the seq is not allocated for a change that
// announces nothing.

// Decide opens the decision of `caller`'s change to the pair `b` with the
// request's `base`. false: it has answered (no base_seq, no device session).
func (b BlockValue) Decide(caller string, base *uint64) (Decision, bool) {
	return Decide(caller, BlocksTopic(b.Owner), blockDecisionKinds[b.Kind], b.Target, nil, base)
}

// AliveCond holds when what the block names still exists: a block's guard, a
// block of a gone target being refused by name before it is judged stale.
func (b BlockValue) AliveCond() Cond {
	return Cond{SQL: targetAliveSQL(b.Kind), Args: []interface{}{b.Target}}
}

// BlockChange is the part of a ClientWrite whose home is BlocksTopic(b.Owner)
// that sets (end=false) or clears (end=true) the pair's block, with its notices
// — each written only when the change applied, its topic's seq allocated only
// then (the blocks topic's is the write's own) — and each notice's topic woken
// after the commit with `ids`. Its decision is recorded with it. Commit it with the
// decision's guard and refusal, and BlockAnswer.
func BlockChange(w ClientWrite, d Decision, b BlockValue, end bool, notices []BlockNotice, ids map[string]string) Write {
	blocksTopic := BlocksTopic(b.Owner)
	applied := w.Applied()
	var change []DBOp
	if end {
		change = endBlockOps(b, applied)
	} else {
		change = []DBOp{activateBlockOp(b, blocksTopic, applied)}
	}
	change = append(change, d.Record(w))
	var owe []DBOp
	for _, n := range notices {
		written := applied
		if n.Topic != blocksTopic {
			change = append(change, seqAllocWhereOps(n.Topic, written)...)
		}
		change = append(change, blockNoticeOp(n, blocksTopic, written))
		owe = append(owe, w.OweToSelected(blocksTopic, Copy{Kind: CopyWake, EventType: n.Type, IDs: ids},
			Cond{`SELECT ? AS topic WHERE ` + written.SQL, append([]interface{}{n.Topic}, written.Args...)})...)
	}
	return Write{Change: change, Owe: owe}
}

// BlockAnswer is the answer of a change that applied, built at the end of its
// commit: where the pair stands now — `active` or `ended` — and the seq of the
// change on the owner's blocks topic. `extra` is a json_object merged into it —
// `json_object()` for none, block-group's membership for its own; its args are
// extraArgs.
func BlockAnswer(b BlockValue, end bool, extra string, extraArgs ...interface{}) Answer {
	state := "active"
	if end {
		state = "ended"
	}
	args := append([]interface{}{BlocksTopic(b.Owner)}, extraArgs...)
	return AnswerFrom(`json_object('result', json_patch(json_object('state', '`+state+`',
	          'server_seq', `+SeqRefSQL()+`), `+extra+`))`, args...)
}
