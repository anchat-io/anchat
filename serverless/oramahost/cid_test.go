//go:build !wasip1

package oramahost

import (
	"errors"
	"strings"
	"testing"
)

func TestValidCID_onlyAContentIDsShape(t *testing.T) {
	for _, ok := range []string{
		"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ",
		"bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
		"f01701220c3c4733ec8affd06cf9e9ff50ffc6bcd2ec85a6170004bb709669c31de94391a",
	} {
		if !ValidCID(ok) {
			t.Errorf("a content id refused: %s", ok)
		}
	}
	// MUTATION: any string taken — `x?immediate=true` reshapes the unpin's
	// URL, a path reaches another route, and a value no one pinned is sent
	// to the storage network.
	for _, bad := range []string{
		"", "x?immediate=true", "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwpt?",
		"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ/../x", "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwpt0",
		"https://example.com/a.png", "bafy/../../v1/storage", "BAFYBEIGDYRZT5SFP7UDM7HU76UH7Y26NF3EFUYLQABF3OCLGTQY55FBZDI",
		"b" + string(make([]byte, 200)),
	} {
		if ValidCID(bad) {
			t.Errorf("not a content id, accepted: %q", bad)
		}
	}
}

func unpinAnswered(t *testing.T, raw string) error {
	t.Helper()
	ResetHost()
	ObjectDeleteAnswers(testCID, raw)
	return UnpinCID(testCID, false)
}

const testCID = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"

func TestUnpinCID_aCidThisNamespaceDoesNotHoldIsNothingToRelease(t *testing.T) {
	// MUTATION: the refusal taken for a failure — a cid a client wrote into
	// an avatar owes a job that fails forever.
	if err := unpinAnswered(t, `{"error":"this namespace does not hold that object","code":"FORBIDDEN"}`); err != nil {
		t.Fatalf("nothing of ours to release; got %v", err)
	}
	// MUTATION: every FORBIDDEN read as not ours — a missing grant ends the job, the pin held.
	if err := unpinAnswered(t, `{"error":"needs storage:write (grant it with orama app grants)","code":"FORBIDDEN"}`); err == nil {
		t.Fatal("any other refusal is a failure, retried")
	}
	for _, raw := range []string{`{"error":"down","code":"SERVICE_UNAVAILABLE"}`, `{"ok":false}`, `nope`, ``} {
		if err := unpinAnswered(t, raw); err == nil {
			t.Fatalf("%q: a failure, retried", raw)
		}
	}
}

// A release that worked is said: a replaced avatar's unpin was the one release that left no line,
// so its logs could not tell "released" from "never ran". Through the host, never HTTP.
func TestUnpinCID_aReleaseIsSaidAndGoesThroughTheHost(t *testing.T) {
	// MUTATION: no line on success — silence.
	if err := unpinAnswered(t, `{"ok":true}`); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(Host.Logs, "\n"); !strings.Contains(got, "unpin scheduled cid="+testCID+" released immediate=false") {
		t.Fatalf("a released avatar is said; logs %v", Host.Logs)
	}
	// MUTATION: the HTTP route back — a key and a session the functions do not have.
	if len(ObjectDeleteCalls) != 1 || ObjectDeleteCalls[0] != testCID || len(Host.HTTPCalls) != 0 {
		t.Fatalf("one host call, no HTTP; got %v / %v", ObjectDeleteCalls, Host.HTTPCalls)
	}
}

func TestUnpinCID_theInvocationsCapIsAStopNotAFailure(t *testing.T) {
	// MUTATION: the cap read as an ordinary failure.
	if err := unpinAnswered(t, `{"error":"an invocation may delete at most 128 objects","code":"RATE_LIMITED"}`); !errors.Is(err, ErrStorageCallsSpent) {
		t.Fatalf("the cap is said by name; got %v", err)
	}
}
