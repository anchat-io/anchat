//go:build !wasip1

package oramahost

import "testing"

// A missing row and a failed read are two different facts.
func TestUserRow_missingAndFailedAreDifferentAnswers(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"present":1}]}`}
	if st, err := ReadUserRowState("u1"); err != nil || st != UserRowPresent {
		t.Fatalf("present; got %v %v", st, err)
	}

	ResetHost()
	Host.QueryResults = []string{`{"rows":[]}`}
	if st, err := ReadUserRowState("u1"); err != nil || st != UserRowMissing {
		t.Fatalf("missing, and an answer; got %v %v", st, err)
	}

	// MUTATION: a failed read reported as missing — a paying member's media
	// is reclaimed on a database hiccup.
	ResetHost()
	Host.QueryResults = []string{`{"error":"database is locked"}`}
	if st, err := ReadUserRowState("u1"); err == nil || st == UserRowMissing {
		t.Fatalf("a failed read is an error, never missing; got %v %v", st, err)
	}

	// An empty envelope (the host answered nothing) is a failure too.
	ResetHost()
	if st, err := ReadUserRowState("u1"); err == nil || st == UserRowMissing {
		t.Fatalf("no answer is not missing; got %v %v", st, err)
	}

	// An empty id asks nothing.
	if st, err := ReadUserRowState(""); err == nil || st != 0 {
		t.Fatalf("empty id is an error; got %v %v", st, err)
	}
}

// The state's zero value is neither answer.
func TestUserRow_theZeroValueIsNotMissing(t *testing.T) {
	var st UserRowState
	if st == UserRowMissing || st == UserRowPresent {
		t.Fatal("the zero value must be neither answer")
	}
}
