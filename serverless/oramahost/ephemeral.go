// Ephemeral WS-subscribe-tracked state.
//
// ABI per the platform's ephemeral-state contract (verified live on all 3
// test-namespace voters, 0.122.45-48) + docs/SERVERLESS.md "Ephemeral State
// (WS-subscribe-tracked)".
//
// Semantics:
//   - Set binds ownership to the CALLING WS client (server-trusted, same
//     source as GetWSClientID) — so it only works in functions invoked over
//     the client's persistent WS (the rpc-router path). On that client's
//     disconnect the gateway auto-publishes a synthetic clear for every
//     owned (topic,key) — zero cron lag — with a TTL sweeper as backstop.
//   - Set/Clear also publish synthetic events on the SAME topic the state
//     lives on, shaped as the _orama control frame (#321 pattern):
//       {"_orama":"ephemeral.set","topic":..,"key":..,"client_id":..,"payload":"<b64>"}
//       {"_orama":"ephemeral.clear","topic":..,"key":..,"client_id":..,"reason":"explicit|disconnect|expired"}
//   - List is read-only, needs NO WS client (HTTP-invoked snapshot fns
//     work), never surfaces entries at/past their deadline, sorted by key.
//
// Caps (gateway-enforced): 256 keys/client, 16 KiB payload, 30 min max TTL.
// ttlMs is int64 on the wire — NOT uint32 (#929 explicit trap warning).

package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"errors"
)

// EphemeralEntry is one live (key → payload) pair from EphemeralStateList.
type EphemeralEntry struct {
	Key string `json:"key"`
	// ClientID is the owning WS client (gateway-internal id) — useful only
	// for debugging; do not key application logic on it.
	ClientID string `json:"client_id"`
	// Payload is the decoded application payload (the envelope carries it
	// base64-encoded).
	Payload []byte `json:"-"`
	// ExpiresInMs is the RELATIVE remaining TTL (no clock sync needed).
	ExpiresInMs int64 `json:"expires_in_ms"`
}

// EphemeralStateSet stores/refreshes an ephemeral (topic,key) owned by the
// calling WS client. Returns false on failure: no WS client in the
// invocation context (NOT invoked over a client WS), empty topic/key,
// payload over 16 KiB, per-client key cap exceeded. Failure is a real
// error for callers on the WS path — surface it, don't swallow it.
func EphemeralStateSet(topic, key string, payload []byte, ttlMs int64) bool {
	return rawEphemeralStateSet(
		strPtr(topic), uint32(len(topic)),
		strPtr(key), uint32(len(key)),
		bytePtr(payload), uint32(len(payload)),
		ttlMs,
	) == 1
}

// EphemeralStateClear removes an ephemeral (topic,key). Idempotent —
// clearing a missing or non-owned key still returns true; false only on
// no-WS-client / empty topic or key.
func EphemeralStateClear(topic, key string) bool {
	return rawEphemeralStateClear(
		strPtr(topic), uint32(len(topic)),
		strPtr(key), uint32(len(key)),
	) == 1
}

// EphemeralStateList snapshots the live entries on a topic (reconnect
// catch-up read). Works without a WS client in context. Returns an error
// on host failure or a malformed envelope — never a silent empty list.
func EphemeralStateList(topic string) ([]EphemeralEntry, error) {
	packed := rawEphemeralStateList(strPtr(topic), uint32(len(topic)))
	if packed == 0 {
		return nil, errors.New("ephemeral_state_list failed (host returned 0)")
	}
	raw := readGuestBuffer(packed)
	var envelope struct {
		Entries []struct {
			Key         string `json:"key"`
			ClientID    string `json:"client_id"`
			Payload     string `json:"payload"`
			ExpiresInMs int64  `json:"expires_in_ms"`
		} `json:"entries"`
	}
	if err := json.Unmarshal([]byte(raw), &envelope); err != nil {
		return nil, errors.New("ephemeral_state_list: malformed envelope: " + err.Error())
	}
	entries := make([]EphemeralEntry, 0, len(envelope.Entries))
	for _, e := range envelope.Entries {
		payload, err := base64.StdEncoding.DecodeString(e.Payload)
		if err != nil {
			return nil, errors.New(
				"ephemeral_state_list: bad base64 payload for key " + e.Key + ": " + err.Error(),
			)
		}
		entries = append(entries, EphemeralEntry{
			Key:         e.Key,
			ClientID:    e.ClientID,
			Payload:     payload,
			ExpiresInMs: e.ExpiresInMs,
		})
	}
	return entries, nil
}
