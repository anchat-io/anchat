package oramahost

import (
	"encoding/json"
	"fmt"
)

// A PUSH TO EVERY MEMBER OF A LARGE GROUP, WITHIN THE TIME AN INVOCATION HAS
// (a public group holds up to 1024 members).
//
// The host has no batch push: push_send_topic is one synchronous call per
// device, each an HTTP round trip from the gateway to the provider (Orama
// core/pkg/serverless/hostfunctions/push_topic.go). A handler that walked 1023
// recipients one by one — a call per device each, and two database writes for
// the claims — needed minutes, and its invocation has 30 s: everyone past the
// first hundred or so got nothing.
//
// So the work is split, through the host's own concurrency:
//
//   - The invocation the trigger started keeps the first FanoutShardSize
//     recipients and hands every other shard of FanoutShardSize to a new
//     invocation of the same function (function_invoke_async: runs in the
//     engine's pool, returns at once). 1024 recipients are 16 invocations side
//     by side, not one in a row.
//   - Each invocation works in chunks of FanoutChunk: ONE transaction claims
//     the chunk (a statement a recipient, its rows_affected the claim's winner —
//     the at-least-once dedup keyed on the message, unchanged), ONE
//     transaction claims the sounds of the ones it won, ONE statement reads the
//     devices of the ones it won (AccountPushDevicesSQL) and, for a
//     wake about an event, ONE their own positions of it (FeedPositionsSQL), then the sends — one per device — then ONE transaction
//     gives back the claims
//     whose send failed at transport.
//   - No recipient's send starts later than FanoutStartBudgetMs into the
//     invocation. What is left when that passes — the rest of a chunk, its
//     claims given back in the chunk's release, and everything after it — is
//     handed to a continuation (the same function, async), with the sounds
//     already claimed for it. So an invocation is bounded whatever a
//     provider's latency: one recipient's legs at most run past the budget.
//
// A shard is re-judged by its worker against the rows (the function reads its
// job again and keeps only the recipients it would still choose): nothing in a
// shard is believed beyond who the coordinator chose, and someone who left in
// between is not pushed. A refused dispatch (the gateway's in-flight cap,
// backpressure) is said by name and its recipients are worked here, as the host
// asks of a refused async invoke.
const (
	// FanoutShardSize: recipients one invocation is handed.
	FanoutShardSize = 64
	// FanoutChunk: recipients claimed in one transaction (a statement each,
	// well under MaxBatchOps), then sent.
	FanoutChunk = 16
	// FanoutStartBudgetMs: no send starts later than this into the
	// invocation. The timeout of every function that fans out is
	// FanoutTimeoutSeconds (their tests hold the yaml to it): the last send
	// started has 15 s for its devices (one push_send_topic each, three calls
	// as the three legs of an account once had for an account of three
	// devices) and the chunk's release.
	FanoutStartBudgetMs = 15_000
	// FanoutTimeoutSeconds: the function.yaml timeout of a fanning-out handler.
	FanoutTimeoutSeconds = 30
)

// fanoutShardKey names a shard's payload: an invocation whose input is
// `{"push_fanout_shard": {...}}` is a worker, never a trigger's delivery.
const fanoutShardKey = "push_fanout_shard"

// FanoutShard is what a worker invocation is handed: the function's own job
// (ids, written and read by the function), the recipients it pushes, and those
// of them whose sound the invocation that handed them on already claimed (a
// continuation's): they are audible without claiming it again, which would
// find the window just taken and make them quiet.
type FanoutShard struct {
	Job        json.RawMessage `json:"job"`
	Recipients []string        `json:"recipients"`
	Audible    []string        `json:"audible,omitempty"`
}

// ReadFanoutShard is the shard an invocation was handed, if it was one. ok is
// false for any other input (a trigger's delivery); a shard key whose value is
// not a shard is refused (refused true), never read as a delivery.
func ReadFanoutShard(input []byte) (shard FanoutShard, ok bool, refused bool) {
	var outer map[string]json.RawMessage
	if json.Unmarshal(input, &outer) != nil {
		return FanoutShard{}, false, false
	}
	raw, has := outer[fanoutShardKey]
	if !has {
		return FanoutShard{}, false, false
	}
	if err := json.Unmarshal(raw, &shard); err != nil || len(shard.Job) == 0 || len(shard.Recipients) == 0 {
		return FanoutShard{}, false, true
	}
	return shard, true, false
}

// FanoutSent is what one recipient's send came to.
type FanoutSent int

const (
	// FanoutPushed: a device took it.
	FanoutPushed FanoutSent = iota
	// FanoutNotDelivered: nothing took it and nothing will on a retry (no
	// device, a wake not built): the claim stays.
	FanoutNotDelivered
	// FanoutTransportFailed: the transport failed; the claim is given back so a
	// redelivery can try again.
	FanoutTransportFailed
)

// FanoutJob is one handler's push to many: how it claims, sends and gives back,
// per recipient, and the job a worker rebuilds itself from.
type FanoutJob struct {
	// Function is the handler's own name: its shards and continuations run it.
	Function string
	// Job is what a worker needs to read the work again (the wake's ids).
	Job json.RawMessage
	// Claim: INSERT … ON CONFLICT DO NOTHING; rows_affected 1 = this run sends.
	Claim func(uid string) DBOp
	// Release gives a claim back.
	Release func(uid string) DBOp
	// Sound, when set: the conditional upsert whose rows_affected 1 makes the
	// push audible. Taken only for the recipients this run won.
	Sound func(uid string) DBOp
	// Position, when set, is the event the wake is about as each recipient's own
	// topic holds it (feedposition.go): read for the chunk in one
	// statement beside its devices, and handed to Send (0: none in the window,
	// the wake goes without one).
	Position *FeedRef
	// Send sends one recipient's wake to its devices (read for the chunk in one
	// statement: AccountPushDevicesSQL; none is FanoutNotDelivered without a
	// call), with SendDeviceWakes, at the recipient's own position `pos` (0 for
	// none). No badge goes with it: the server cannot count an account's unread
	// (pushwake.go, WakeOpts).
	Send func(uid string, devices []PushDevice, audible bool, pos int64) FanoutSent
}

// FanoutTally is what one invocation did.
type FanoutTally struct {
	Recipients int `json:"recipients"`
	Pushed     int `json:"pushed"`
	Failed     int `json:"failed"`
	// Taken: claimed by another delivery of the same wake, which sends them.
	Taken int `json:"taken"`
	// Shards handed to other invocations; Continued: recipients handed on
	// when the budget ran out.
	Shards    int `json:"shards"`
	Continued int `json:"continued"`
}

// RunFanout pushes `recipients` for `job`, the invocation having started at
// `startMs`: the shards past the first handed to other invocations, the rest
// worked here in chunks while the budget lasts, then handed on. `audible` are
// recipients whose sound was already claimed for this push (FanoutShard.Audible).
func RunFanout(job FanoutJob, recipients []string, audible []string, startMs int64) FanoutTally {
	tally := FanoutTally{Recipients: len(recipients)}
	owned := make(map[string]bool, len(audible))
	for _, uid := range audible {
		owned[uid] = true
	}
	own := recipients
	if len(recipients) > FanoutShardSize {
		own = append([]string(nil), recipients[:FanoutShardSize]...)
		for at := FanoutShardSize; at < len(recipients); at += FanoutShardSize {
			end := at + FanoutShardSize
			if end > len(recipients) {
				end = len(recipients)
			}
			shard := recipients[at:end]
			if handOn(job, shard, ownedAmong(owned, shard)) {
				tally.Shards++
				continue
			}
			LogError(fmt.Sprintf("%s: push_fanout.shard_refused recipients=%d — the host's in-flight cap; worked here",
				job.Function, len(shard)))
			own = append(own, shard...)
		}
	}
	over := func() bool { return NowMillis()-startMs >= FanoutStartBudgetMs }
	for at := 0; at < len(own); {
		end := at + FanoutChunk
		if end > len(own) {
			end = len(own)
		}
		var rest []string
		if !over() {
			sent := pushChunk(job, own[at:end], owned, over, &tally)
			at += sent
			if at < end {
				// The budget ran out inside the chunk: its unsent recipients
				// were given back, and go on with everything after them.
				rest = own[at:]
			} else {
				at = end
				continue
			}
		} else {
			rest = own[at:]
		}
		if handOn(job, rest, ownedAmong(owned, rest)) {
			tally.Continued = len(rest)
			LogInfo(fmt.Sprintf("%s: push_fanout.continued recipients=%d", job.Function, len(rest)))
			return tally
		}
		LogError(fmt.Sprintf("%s: push_fanout.continuation_refused recipients=%d — worked past the budget",
			job.Function, len(rest)))
		over = func() bool { return false }
	}
	return tally
}

func ownedAmong(owned map[string]bool, uids []string) []string {
	var out []string
	for _, uid := range uids {
		if owned[uid] {
			out = append(out, uid)
		}
	}
	return out
}

// handOn runs `recipients` of `job` in another invocation of the function.
func handOn(job FanoutJob, recipients, audible []string) bool {
	payload, err := json.Marshal(map[string]FanoutShard{fanoutShardKey: {Job: job.Job, Recipients: recipients, Audible: audible}})
	if err != nil {
		LogError(job.Function + ": push_fanout.shard_unwritable: " + err.Error())
		return false
	}
	return FunctionInvokeAsync(job.Function, payload)
}

// pushChunk claims, sends and gives back one chunk — three transactions at
// most, whatever its size — and answers how many of its recipients it is done
// with. When `over` says the budget ran out before a send, the claims not yet
// sent are given back (in the release's transaction) and their sound recorded
// in `owned`, and the answer stops there: the caller hands them on.
func pushChunk(job FanoutJob, chunk []string, owned map[string]bool, over func() bool, tally *FanoutTally) int {
	claims := make([]DBOp, len(chunk))
	for i, uid := range chunk {
		claims[i] = job.Claim(uid)
	}
	claimed, err := DBTransaction(claims)
	if err != nil {
		// The dedup cannot be held: nothing is sent rather than twice. The
		// message itself still lands through sync.
		LogError(fmt.Sprintf("%s: push_fanout.claim_failed recipients=%d err=%q — skipped",
			job.Function, len(chunk), err.Error()))
		tally.Failed += len(chunk)
		return len(chunk)
	}
	var won []string
	for i, uid := range chunk {
		if claimed.At(i).RowsAffected == 1 {
			won = append(won, uid)
		} else {
			tally.Taken++
		}
	}
	if len(won) == 0 {
		return len(chunk)
	}
	audible := make(map[string]bool, len(won))
	var toClaim []string
	for _, uid := range won {
		if owned[uid] {
			audible[uid] = true
		} else {
			toClaim = append(toClaim, uid)
		}
	}
	if job.Sound != nil && len(toClaim) > 0 {
		sounds := make([]DBOp, len(toClaim))
		for i, uid := range toClaim {
			sounds[i] = job.Sound(uid)
		}
		if res, err := DBTransaction(sounds); err != nil {
			// An extra sound is better than a swallowed notification.
			LogError(job.Function + ": push_fanout.sound_claim_failed, audible: " + err.Error())
			for _, uid := range toClaim {
				audible[uid] = true
			}
		} else {
			for i, uid := range toClaim {
				audible[uid] = res.At(i).RowsAffected == 1
			}
		}
	}
	wonSet := make(map[string]bool, len(won))
	for _, uid := range won {
		wonSet[uid] = true
	}
	// The devices of every recipient won, in one statement. A read that failed
	// sends nothing: the claims are given back, as for a transport failure, so a
	// redelivery can try again.
	devices, err := AccountPushDevices(won, "")
	read := "devices"
	var positions map[string]int64
	if err == nil && job.Position != nil {
		// Each recipient's own position of the event, in one statement: a read
		// that failed is a chunk not sent, as a devices read that failed is —
		// never a wake sent without the position it was owed.
		read = "positions"
		positions, err = FeedPositions(*job.Position, won)
	}
	if err != nil {
		LogError(fmt.Sprintf("%s: push_fanout.%s_read_failed recipients=%d err=%q — claims given back",
			job.Function, read, len(won), err.Error()))
		release := make([]DBOp, 0, len(won))
		for _, uid := range won {
			release = append(release, job.Release(uid))
		}
		tally.Failed += len(won)
		if _, err := DBTransaction(release); err != nil {
			LogError(fmt.Sprintf("%s: push_fanout.release_failed recipients=%d err=%q",
				job.Function, len(release), err.Error()))
		}
		return len(chunk)
	}
	var release []DBOp
	done := len(chunk)
	for i, uid := range chunk {
		if !wonSet[uid] {
			continue
		}
		if over() {
			// Not sent here: given back, to be claimed again by the
			// continuation, its sound kept for it.
			done = i
			for _, rest := range chunk[i:] {
				if wonSet[rest] {
					release = append(release, job.Release(rest))
					if audible[rest] {
						owned[rest] = true
					}
				}
			}
			break
		}
		sent := FanoutNotDelivered
		if ds := devices[uid]; len(ds) > 0 {
			sent = job.Send(uid, ds, audible[uid], positions[uid])
		}
		switch sent {
		case FanoutPushed:
			tally.Pushed++
		case FanoutTransportFailed:
			tally.Failed++
			release = append(release, job.Release(uid))
		default:
			tally.Failed++
		}
	}
	if len(release) > 0 {
		if _, err := DBTransaction(release); err != nil {
			LogError(fmt.Sprintf("%s: push_fanout.release_failed recipients=%d err=%q",
				job.Function, len(release), err.Error()))
		}
	}
	return done
}
