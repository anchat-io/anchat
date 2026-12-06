//go:build !wasip1

package oramahost

import (
	"encoding/json"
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

func unpinAnswered(t *testing.T, status int, body string) error {
	t.Helper()
	ResetHost()
	cachedStorageJwt = ""
	Host.Secrets["STORAGE_GATEWAY_URL"] = "https://ns.example"
	Host.Secrets["STORAGE_NS_API_KEY"] = "k"
	token, _ := json.Marshal(map[string]interface{}{"status": 200, "body": `{"access_token":"jwt"}`})
	answer, _ := json.Marshal(map[string]interface{}{"status": status, "body": body})
	Host.HTTPResults = []string{string(token), string(answer)}
	return UnpinCID("QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", false)
}

func TestUnpinCID_aCidThisNamespaceNeverPinnedIsNothingToRelease(t *testing.T) {
	// MUTATION: the refusal taken for a failure — a cid a client wrote into
	// an avatar owes a job that fails forever.
	if err := unpinAnswered(t, 403, `{"error":"access denied: CID not owned by namespace"}`); err != nil {
		t.Fatalf("nothing of ours to release; got %v", err)
	}
	if err := unpinAnswered(t, 403, `{"error":"forbidden"}`); err == nil {
		t.Fatal("any other refusal is a failure, retried")
	}
}

// A release that worked is said, whichever its timing: a replaced
// avatar's unpin is not immediate, and was the one release that left no line,
// so a device test could not tell "released" from "never ran".
func TestUnpinCID_aScheduledReleaseIsSaidWithItsStatus(t *testing.T) {
	// MUTATION: no line for a non-immediate unpin — silence on success.
	if err := unpinAnswered(t, 200, `{}`); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(Host.Logs, "\n"); !strings.Contains(got, "unpin scheduled cid=QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ status=200") {
		t.Fatalf("a released avatar is said; logs %v", Host.Logs)
	}
	// MUTATION: the status left out — a pin dropped and a pin already gone read alike.
	if err := unpinAnswered(t, 404, `{}`); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(Host.Logs, "\n"); !strings.Contains(got, "status=404") {
		t.Fatalf("a pin already gone is said apart from one dropped; logs %v", Host.Logs)
	}
}
