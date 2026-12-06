//go:build !wasip1

package oramahost

import (
	"regexp"
	"strings"
)

// recordsRowSeqFromSelect is recordsRowSeq for an INSERT whose rows come from a
// SELECT (a guarded or set-based insert: `INSERT INTO t (a, server_seq) SELECT
// ..., <RowSeqSQL> FROM … WHERE …`): the select list's entry in server_seq's
// own column position is RowSeqSQL.
func recordsRowSeqFromSelect(sql string) bool {
	s := strings.TrimSpace(sql)
	if !strings.HasPrefix(s, "INSERT") {
		return false
	}
	open := strings.Index(s, "(")
	if open < 0 {
		return false
	}
	depth, closeAt := 0, -1
	for i := open; i < len(s) && closeAt < 0; i++ {
		switch s[i] {
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				closeAt = i
			}
		}
	}
	if closeAt < 0 {
		return false
	}
	cols := topLevelSplit(s[open+1 : closeAt])
	rest := strings.TrimSpace(s[closeAt+1:])
	if !strings.HasPrefix(rest, "SELECT") {
		return false
	}
	rest = rest[len("SELECT"):]
	end := len(rest)
	depth = 0
	for i := 0; i < len(rest); i++ {
		switch rest[i] {
		case '(':
			depth++
		case ')':
			depth--
		}
		if depth == 0 && selectListEnd.MatchString(rest[i:]) {
			end = i
			break
		}
	}
	vals := topLevelSplit(rest[:end])
	for i, c := range cols {
		if strings.TrimSpace(c) == "server_seq" {
			return i < len(vals) && strings.TrimSpace(vals[i]) == RowSeqSQL()
		}
	}
	return false
}

var selectListEnd = regexp.MustCompile(`^\s(FROM|WHERE)\s`)
