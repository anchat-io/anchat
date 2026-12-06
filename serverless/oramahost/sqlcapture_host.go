//go:build !wasip1

package oramahost

// Every statement a function hands the host during `go test`, with the call
// stack it was handed from, written out for the server SQL lint
// (`pnpm db:lint:server`).
//
// The function tests script the host's answers, so their SQL never meets a
// schema: a read of `type` from `conversations`, whose column is
// `conversation_type`, passed every test and would have failed every signed
// admission on the real database. The lint reads
// every statement from the code (scripts/serversql) and prepares it against
// the server schema; what the tests hand the host is prepared too, a second
// net, exactly as the function built it.
//
// The stack ties each capture to the call site it was handed from: one handed
// over at a site the type checker did not list means its list is incomplete,
// and fails the lint.
//
// Off unless ORAMA_SQL_CAPTURE_DIR is set. One file per test process, named
// after the module it ran in, so parallel modules never share a file.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
)

var (
	captureOnce sync.Once
	captureFile *os.File
	captureMu   sync.Mutex
)

func captureOut() *os.File {
	captureOnce.Do(func() {
		dir := os.Getenv("ORAMA_SQL_CAPTURE_DIR")
		if dir == "" {
			return
		}
		module := "unknown"
		if wd, err := os.Getwd(); err == nil {
			module = filepath.Base(wd)
		}
		name := filepath.Join(dir, fmt.Sprintf("%s-%d.jsonl", module, os.Getpid()))
		f, err := os.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			// Asked for and not possible: the lint would read an empty capture as
			// "nothing to check". Say so and stop.
			panic(fmt.Sprintf("sql capture: %v", err))
		}
		captureFile = f
	})
	return captureFile
}

// noteSQL records one statement and the serverless frames it was handed from.
func noteSQL(sql string) { record(sql, false) }

// record writes one statement. `batch` marks a batch or transaction payload
// recorded again as it reaches the host: its statements were each recorded
// already where they were built (Exec, Query), so the lint checks them but
// does not ask the payload's frames to name a site.
func record(sql string, batch bool) {
	f := captureOut()
	if f == nil {
		return
	}
	pcs := make([]uintptr, 48)
	n := runtime.Callers(3, pcs)
	frames := runtime.CallersFrames(pcs[:n])
	var where []string
	for {
		fr, more := frames.Next()
		if i := strings.LastIndex(fr.File, "/serverless/"); i >= 0 {
			where = append(where, fr.File[i+1:]+":"+strconv.Itoa(fr.Line))
		}
		if !more {
			break
		}
	}
	line, err := json.Marshal(struct {
		SQL    string   `json:"sql"`
		Frames []string `json:"frames"`
		Batch  bool     `json:"batch,omitempty"`
	}{sql, where, batch})
	if err != nil {
		panic(fmt.Sprintf("sql capture: %v", err))
	}
	captureMu.Lock()
	defer captureMu.Unlock()
	if _, err := f.Write(append(line, '\n')); err != nil {
		panic(fmt.Sprintf("sql capture: %v", err))
	}
}

// captureOps records every statement of a batch, transaction or
// exec-and-publish payload (`{"ops":[{"sql":…,"args":…}]}`).
func captureOps(raw string) {
	if captureOut() == nil {
		return
	}
	var batch struct {
		Ops []struct {
			SQL string `json:"sql"`
		} `json:"ops"`
	}
	if err := json.Unmarshal([]byte(raw), &batch); err != nil {
		panic(fmt.Sprintf("sql capture: undecodable ops payload: %v", err))
	}
	for _, op := range batch.Ops {
		record(op.SQL, true)
	}
}
