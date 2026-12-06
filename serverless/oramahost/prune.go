package oramahost

import (
	"fmt"
	"strconv"
)

// A RETENTION PRUNE IS BOUNDED BY ITS RUN, NOT BY ITS BACKLOG.
//
// The prunes used to be one statement each, with no bound: their cost was the
// backlog, not the window. Under the 60-second timeout every cron function
// runs with, a statement that cannot finish makes no progress, and is killed
// and tried again on the next tick, for ever, while the run's answer goes
// nowhere a person reads. Only prune-spaces was bounded.
//
// Now a prune takes its rows in batches: each batch ONE commit of a fixed size
// (PruneBatchRows, a bound value, never spliced in), and a run starts a batch
// only while one more fits before its end. A backlog after an outage is
// cleared over the next runs, a batch at a time, each committed and kept. Every
// pass of a run shares one end (StartPrune): a slow first pass leaves the
// others less time, never more than the run has.
//
// A pass stops for one of four reasons, and says which (PruneStop): it drained
// what was due, its run had no room for another batch, the run reached its cap
// on batches, or a statement failed. And it says so in the function's log the
// moment it ends (LogPass), so a run the timeout kills still leaves the lines
// of the passes it finished — `orama function logs <fn> --wasm-only`.

// PruneBatchRows is the rows one batch removes or rewrites. On the cross-region
// devnet a write commit costs a Raft round trip (~0.45 s floor, database.go)
// whatever its size, and SQLite removes 500 rows of these tables (a few
// indexes, small rows) in milliseconds: the round trip dominates. 500 a commit
// moves ~1000 rows a second while keeping every commit small enough that the
// host's per-batch limits (10 s) are never approached.
const PruneBatchRows = 500

// PruneMaxBatches caps a run's batches, all passes together — the bound that
// holds even if the clock does not move (TinyGo's wasm clock was frozen once; a stalled clock would never reach the end below). At the measured
// ~0.45-0.5 s a commit, 80 batches is the 40 s a run spends on batches: the
// cap and the end agree at the floor, so neither bound is the loose one. That
// is at most 40 000 rows a run.
const PruneMaxBatches = 80

// pruneTimeoutMs is the timeout every prune function runs under (their
// function.yaml, `timeout: 60`; prune_test holds every one of them to it).
const pruneTimeoutMs = 60 * 1000

// pruneReserveMs is what a run keeps back from its timeout for what follows
// its last step: the last pass's summary line and the answer.
const pruneReserveMs = 5 * 1000

// pruneBatchWorstMs is the longest one batch (its size read and its commit) is
// allowed to take when judging whether the next one fits: a commit of 500 rows
// takes well under a second; 15 s covers a leader election mid-run. So the
// last batch of a run starts at most 40 s in (60 − 5 − 15): the run's deadline
// for batches.
const pruneBatchWorstMs = 15 * 1000

// PruneTimeoutSeconds is pruneTimeoutMs for the function.yaml checks.
const PruneTimeoutSeconds = pruneTimeoutMs / 1000

// PruneStop is why a pass ended.
type PruneStop string

const (
	// PruneDrained: nothing the pass looks for is left.
	PruneDrained PruneStop = "drained"
	// PruneBudget: the run had no room for another step before its end.
	PruneBudget PruneStop = "budget"
	// PruneMaxBatchesStop: the run reached PruneMaxBatches.
	PruneMaxBatchesStop PruneStop = "max_batches"
	// PruneError: a statement failed; the pass's Err says which.
	PruneError PruneStop = "error"
)

// PruneRun is one invocation of a prune: its name, the moment by which its
// work must be over, and the batches it has spent.
type PruneRun struct {
	fn      string
	endMs   int64
	batches int
}

// StartPrune begins a run of the prune `fn` now. Every pass of the run shares
// its end.
func StartPrune(fn string) *PruneRun {
	return &PruneRun{fn: fn, endMs: NowMillis() + pruneTimeoutMs - pruneReserveMs}
}

// BatchFits reports whether another batch may start: the run has batches left
// and one ends before the run's end.
func (r *PruneRun) BatchFits() PruneStop {
	if r.batches >= PruneMaxBatches {
		return PruneMaxBatchesStop
	}
	if NowMillis()+pruneBatchWorstMs > r.endMs {
		return PruneBudget
	}
	return ""
}

// TakeBatch spends one of the run's batches — for a step that is no PrunePass
// batch (a page of a job that reads and writes on its own) but must count
// against the same cap.
func (r *PruneRun) TakeBatch() PruneStop {
	if stop := r.BatchFits(); stop != "" {
		return stop
	}
	r.batches++
	return ""
}

// StorageCallFits reports whether a storage-network call started now ends
// before the run's end, at its worst case (storageCallWorstCaseMs).
func (r *PruneRun) StorageCallFits() bool {
	return NowMillis()+storageCallWorstCaseMs <= r.endMs
}

// PrunePass is one pass of a prune: the statements of one batch, run in ONE
// commit, in order, each bound to Args and then the batch size (PruneBatchRows)
// as its last value — so each statement must select its rows itself, with
// `LIMIT ?` last (`DELETE … WHERE rowid IN (SELECT rowid … LIMIT ?)`).
type PrunePass struct {
	// Name names the pass in its summary line and in the answer.
	Name string
	// Batch is the batch's statements, at most MaxBatchOps.
	Batch []string
	// Counted is the statement of Batch whose rows_affected is the pass's rows.
	// A batch that counts fewer than PruneBatchRows drained the pass.
	Counted int
	// Bytes, when set, is read before each batch with the same values: one
	// row, `bytes`, the size of the rows the batch is about to remove. A read
	// that fails is said and the prune goes on; the total is then a floor.
	Bytes string
	Args  []interface{}
}

// PruneResult is what a pass did.
type PruneResult struct {
	Name    string
	Rows    int64
	Batches int
	Stop    PruneStop
	Err     error
	// Measured: the pass reads its rows' size (PrunePass.Bytes).
	Measured bool
	// Bytes is the size of the rows removed, summed over the batches whose
	// size was read; BytesComplete is false when any batch's was not.
	Bytes         int64
	BytesComplete bool
}

// Pass runs `p` until it drains, the run has no room for another batch, or a
// statement fails, and writes its summary line (LogPass) before it returns.
func (r *PruneRun) Pass(p PrunePass) PruneResult {
	res := PruneResult{Name: p.Name, Measured: p.Bytes != "", BytesComplete: true}
	args := append(append([]interface{}{}, p.Args...), PruneBatchRows)
	ops := make([]DBOp, 0, len(p.Batch))
	for _, sql := range p.Batch {
		ops = append(ops, Exec(sql, args...))
	}
	for {
		if stop := r.TakeBatch(); stop != "" {
			res.Stop = stop
			break
		}
		var size int64
		sized := false
		if p.Bytes != "" {
			var rows []struct {
				Bytes int64 `json:"bytes"`
			}
			if err := DBQueryV2(p.Bytes, args, &rows); err != nil || len(rows) != 1 {
				// The prune is the job; the measure is its report. A failed
				// measure costs the total its completeness, never the batch.
				LogError(fmt.Sprintf("%s pass=%s: the size of a batch could not be read (the total is a floor): %v",
					r.fn, p.Name, err))
				res.BytesComplete = false
			} else {
				size, sized = rows[0].Bytes, true
			}
		}
		out, err := DBTransaction(ops)
		if err != nil {
			res.Stop, res.Err = PruneError, err
			break
		}
		if len(out.Results) != len(ops) {
			res.Stop, res.Err = PruneError, fmt.Errorf("the commit answered %d of %d statements", len(out.Results), len(ops))
			break
		}
		n := out.At(p.Counted).RowsAffected
		res.Rows += n
		res.Batches++
		if sized {
			res.Bytes += size
		}
		if n < PruneBatchRows {
			res.Stop = PruneDrained
			break
		}
	}
	r.LogPass(res)
	return res
}

// LogPass writes the pass's summary line: rows, batches, why it stopped, and
// for a measured pass the bytes — `bytes>=N incomplete` when a batch's size
// could not be read, never a floor printed as a total. An error is logged at
// error level, with what failed.
func (r *PruneRun) LogPass(res PruneResult) {
	line := r.fn + " pass=" + res.Name +
		" rows=" + strconv.FormatInt(res.Rows, 10) +
		" batches=" + strconv.Itoa(res.Batches) +
		" stopped_by=" + string(res.Stop)
	if res.Measured {
		if res.BytesComplete {
			line += " bytes=" + strconv.FormatInt(res.Bytes, 10)
		} else {
			line += " bytes>=" + strconv.FormatInt(res.Bytes, 10) + " incomplete"
		}
	}
	if res.Err != nil {
		LogError(line + " error=" + strconv.Quote(res.Err.Error()))
		return
	}
	LogInfo(line)
}

// Answer is the pass in a run's answer. `bytes` is null for a pass that does
// not measure, and `bytes_complete` false when the figure is a floor.
func (res PruneResult) Answer() map[string]interface{} {
	out := map[string]interface{}{
		"rows":       res.Rows,
		"batches":    res.Batches,
		"stopped_by": string(res.Stop),
	}
	if res.Measured {
		out["bytes"] = res.Bytes
		out["bytes_complete"] = res.BytesComplete
	} else {
		out["bytes"] = nil
	}
	if res.Err != nil {
		out["error"] = res.Err.Error()
	}
	return out
}

// AckPrune answers a prune run: each pass under its name. A run with a pass
// that failed is answered with the first failure — never ok with a count that
// stopped short — after every pass had its turn and its line.
func AckPrune(fn string, results ...PruneResult) {
	passes := map[string]interface{}{}
	for _, res := range results {
		passes[res.Name] = res.Answer()
	}
	for _, res := range results {
		if res.Err != nil {
			AckDBError(fn+": pass "+res.Name+" failed", res.Err)
			return
		}
	}
	AckOk(map[string]interface{}{"passes": passes})
}
