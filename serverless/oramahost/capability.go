package oramahost

import (
	"encoding/json"
	"strings"
)

// CAPABILITIES: THE DOORS OF THE DELIVERY PLANE.
//
// A capability is a token one of the namespace's devices mints through a
// function, that opens THAT function's WebSocket without a credential. AnChat
// uses it for one thing: a door into a mailbox. The recipient's router mints
// one per door (resource "d1.<door_id>"), the recipient hands the token to a
// correspondent, and the correspondent opens the router's socket with it and
// can then do exactly one thing there — `mailbox.deposit` (rpc-router).
//
// Two facts the gateway fixes and this code must not fight
// (hostfunctions/capability.go, Orama 0.3.13):
//
//   - a capability opens the function that MINTED it (`cur.FunctionName`), so
//     a door is minted by rpc-router itself, never by a handler behind it;
//   - only a session bound to a device can mint (the capability dies with the
//     device that issued it), so a capability socket — which has no session —
//     can mint nothing. There is no refresh on a door socket: doors are
//     renewed by the recipient handing over new ones.
//
// `capability_revoke` is not imported: a door is closed in our own table
// (`mailbox_doors.revoked_min`), because the namespace may hold at most 1,000
// revocations and a door is cheap.

// DoorResourcePrefix is what a door's capability names before its id.
const DoorResourcePrefix = "d1."

// DoorTTLSeconds is a door's life: the longest Orama mints (7 days).
const DoorTTLSeconds = 604800

// QRDoorTTLSeconds is a QR door's life: a friend QR is a
// one-shot door, valid ten minutes, revoked by its device on first use. The
// showing phone puts a new code on screen while the old one still has half its
// life, so a code read off a screen always has minutes to reach the server.
const QRDoorTTLSeconds = 600

// CapabilityGrant is what a capability grants the socket opened with it, as
// get_caller_capability states it (core serverless CapabilityGrant). ExpiresAt
// is unix seconds.
type CapabilityGrant struct {
	CapID        string `json:"cap_id"`
	Resource     string `json:"resource"`
	IssuerDevice string `json:"issuer_device"`
	ExpiresAt    int64  `json:"expires_at"`
}

// MintedCapability is what capability_mint answers: the token, shown once,
// and its grant.
type MintedCapability struct {
	Token string `json:"token"`
	CapabilityGrant
}

// CallerCapability is the grant of the capability the caller's socket was
// opened with. false: the socket was opened on a credential.
//
// A capability socket whose grant does not read (not JSON, or no id or
// resource) is still a capability socket — it is answered true with an empty
// grant, never false: "opened on a credential" and "opened on a grant this
// code cannot read" are two facts, and the second must never be served as the
// first. The router refuses such a socket at ws_open.
func CallerCapability() (CapabilityGrant, bool) {
	raw := readGuestBuffer(rawGetCallerCapability())
	if raw == "" {
		return CapabilityGrant{}, false
	}
	var g CapabilityGrant
	if err := json.Unmarshal([]byte(raw), &g); err != nil || g.CapID == "" || g.Resource == "" {
		return CapabilityGrant{}, true
	}
	return g, true
}

// CapabilityMint mints a capability for the calling function's WebSocket,
// naming `resource`, for `ttlSeconds`. false: the gateway refused — the
// cause is in the gateway's log (an unattested device where attestation is
// enforced, a session bound to no device, a lifetime out of range), never in
// the function's.
func CapabilityMint(resource string, ttlSeconds int64) (MintedCapability, bool) {
	raw := readGuestBuffer(rawCapabilityMint(strPtr(resource), uint32(len(resource)), ttlSeconds))
	if raw == "" {
		return MintedCapability{}, false
	}
	var m MintedCapability
	if err := json.Unmarshal([]byte(raw), &m); err != nil || m.Token == "" || m.CapID == "" || m.Resource != resource {
		return MintedCapability{}, false
	}
	return m, true
}

// DoorIDOfResource is the door a capability's resource names, "" when it
// names no door of this format.
func DoorIDOfResource(resource string) string {
	if !strings.HasPrefix(resource, DoorResourcePrefix) {
		return ""
	}
	id := strings.TrimPrefix(resource, DoorResourcePrefix)
	if !IsHex32(id) {
		return ""
	}
	return id
}

// CapabilityMintConcealed is CapabilityMint for a capability whose grant names
// no issuing device (capability_mint_concealed): the socket's
// function cannot tell which device it was minted for. Since Orama 0.4.6 the
// token is bound to no device either: removing the device does NOT
// close its sockets, and a concealed cap lives until it expires (the call and TURN caps' life is their residual).
// AnChat mints its call caps this way (groupcalls.go), and its TURN caps
// (turncap.go).
func CapabilityMintConcealed(resource string, ttlSeconds int64) (MintedCapability, bool) {
	raw := readGuestBuffer(rawCapabilityMintConcealed(strPtr(resource), uint32(len(resource)), ttlSeconds))
	if raw == "" {
		return MintedCapability{}, false
	}
	var m MintedCapability
	if err := json.Unmarshal([]byte(raw), &m); err != nil || m.Token == "" || m.CapID == "" ||
		m.Resource != resource || m.IssuerDevice != "" {
		return MintedCapability{}, false
	}
	return m, true
}
