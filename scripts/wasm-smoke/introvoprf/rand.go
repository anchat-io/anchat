package main

import "crypto/rand"

// randReader hands the guest's random_get the host's CSPRNG, as the engine's
// WASI does; wazero's default source is deterministic, which would let a proof
// reuse its randomness unseen.
type randReader struct{}

func (randReader) Read(p []byte) (int, error) { return rand.Read(p) }
