//go:build !wasip1

// The buffers the host allocates through orama_alloc are let go
// when the export that used them returns, and nothing the socket keeps across
// exports is the bytes of one.
package main

import (
	"encoding/json"
	"testing"

	oh "anchat/serverless/oramahost"
)

// hostBuffer is what the host does before an export: allocate through
// orama_alloc and write the input there. The test holds the slice, as the
// host's memory view would, to write it again after the export.
func hostBuffer(t *testing.T, input string) []byte {
	t.Helper()
	oramaAlloc(uint32(len(input)))
	buf := retainedAllocs[len(retainedAllocs)-1]
	copy(buf, input)
	return buf
}

func allReleased(t *testing.T, export string) {
	t.Helper()
	if len(retainedAllocs) != 0 {
		t.Fatalf("%s returned holding %d buffers", export, len(retainedAllocs))
	}
	// The backing array keeps no pointer either: a truncated slice whose old
	// slots still point at the buffers would keep them alive all the same.
	for _, b := range retainedAllocs[:cap(retainedAllocs)] {
		if b != nil {
			t.Fatalf("%s left a released buffer reachable", export)
		}
	}
}

func TestReleaseAllocs_everyExportLetsGoOfTheHostsBuffers(t *testing.T) {
	oh.ResetHost()
	// MUTATION: the release dropped from any one export — every frame and
	// every host call's answer is kept for the socket's life, and a long-lived
	// socket reaches the memory ceiling and dies.
	for name, export := range map[string]func(){
		"ws_open":  func() { wsOpen(0, 0) },
		"ws_frame": func() { wsFrame(0, 0) },
		"ws_close": func() { wsClose(0, 0) },
	} {
		for i := 0; i < 5; i++ {
			oramaAlloc(64)
		}
		export()
		allReleased(t, name)
	}
}

func TestReleaseAllocs_releaseKeepsNoPointerInTheBackingArray(t *testing.T) {
	retainedAllocs = nil
	for i := 0; i < 3; i++ {
		oramaAlloc(8)
	}
	// MUTATION: `retainedAllocs = retainedAllocs[:0]` alone — the old slots
	// still point at every buffer until overwritten.
	releaseAllocs()
	allReleased(t, "releaseAllocs")
}

func TestReleaseAllocs_whatTheSocketKeepsIsACopyOfTheHostsBytes(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[{"user_id":"user-7"}]`, `{"rows":[{"platform":"ios","min_build":1},{"platform":"android","min_build":1}]}`}
	buf := hostBuffer(t, `{"client_id":"client-1","wallet":"wallet-1","namespace":"anchat-x1"}`)
	if openPayload(buf) != 0 {
		t.Fatal("the socket opens")
	}
	releaseAllocs()
	// The memory the buffer held is the module's again: anything written there
	// later must not change what the socket keeps.
	for i := range buf {
		buf[i] = 'X'
	}
	// MUTATION: a per-socket value kept as the input's bytes (an unsafe.String
	// over the payload in place of the decoded copy) — the socket's identity
	// changes with whatever the memory holds next.
	if clientID != "client-1" || namespace != "anchat-x1" || wallet != "wallet-1" || callerUserID != "user-7" {
		t.Fatalf("the socket's values are copies: client %q namespace %q wallet %q user %q",
			clientID, namespace, wallet, callerUserID)
	}

	frame := hostBuffer(t, `{"kind":"rpc","id":"r1","op":"x","device_id":"dev-gone"}`)
	removedDevice = ""
	var in inboundFrame
	if err := json.Unmarshal(frame, &in); err != nil {
		t.Fatal(err)
	}
	removedDevice = in.DeviceID
	releaseAllocs()
	for i := range frame {
		frame[i] = 'X'
	}
	if removedDevice != "dev-gone" {
		t.Fatalf("a frame's decoded field is a copy: %q", removedDevice)
	}
}
