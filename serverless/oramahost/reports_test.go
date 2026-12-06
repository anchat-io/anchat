//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The reporter's commitment is one value in Go and in the
// operator's script (scripts/report-seal-lib.cjs reporterCommit): the vector
// tests/specs/report-seal.test.ts holds the same.
func TestReporterCommit_vector(t *testing.T) {
	got := ReporterCommit(strings.Repeat("ab", 32), "carol")
	if got != reporterCommitVector {
		t.Fatalf("ReporterCommit vector: %s", got)
	}
	if ReporterCommit(strings.Repeat("ab", 32), "mallory") == got {
		t.Fatal("another account, another commitment")
	}
	if !IsReporterNonce(strings.Repeat("ab", 32)) || IsReporterNonce("AB") {
		t.Fatal("a nonce is 64 lower-case hex")
	}
}

// The budget's tag names no account in the clear and is the same for one account.
func TestReportBudgetTag_isAKeyedTag(t *testing.T) {
	key := []byte(strings.Repeat("k", 32))
	a, b := ReportBudgetTag(key, "carol"), ReportBudgetTag(key, "carol")
	if a != b || len(a) != 32 || strings.Contains(a, "carol") || ReportBudgetTag(key, "mallory") == a {
		t.Fatalf("a keyed tag: %s", a)
	}
	if ReportBudgetFirstKept(48*3600*1000) != 25 {
		t.Fatal("the day is the 24 hours ending with the current one")
	}
}

const reporterCommitVector = "7d689f7b46ba9924125d45fb2577d005a0c82532e719201877b8f0d8411332d4"
