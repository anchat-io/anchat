//go:build !wasip1

package oramahost

import (
	"fmt"
	"strings"
)

// HoldsCond reports whether a statement of the commit `ops` carries the
// condition `c` — its SQL, and its args in order, bound together — the way a
// function test tells that its guard judges what `c` judges (a membership or an admin role judged in the commit, not only before it).
func HoldsCond(ops []TxOp, c Cond) bool {
	for _, op := range ops {
		if !strings.Contains(op.SQL, c.SQL) {
			continue
		}
		if argsRun(op.Args, c.Args) {
			return true
		}
	}
	return false
}

// argsRun: `want` occurs in `args` as a contiguous run (compared as printed,
// since the host's args come back decoded from JSON).
func argsRun(args, want []interface{}) bool {
	if len(want) == 0 {
		return true
	}
	for i := 0; i+len(want) <= len(args); i++ {
		match := true
		for j, w := range want {
			if fmt.Sprint(args[i+j]) != fmt.Sprint(w) {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}
