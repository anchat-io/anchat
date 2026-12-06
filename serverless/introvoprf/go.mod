module anchat/serverless/introvoprf

go 1.27

require github.com/gtank/ristretto255 v0.2.0

// edwards25519 is raised past the v1.1.0 that gtank/ristretto255 v0.2.0 asks for:
// every release before v1.1.1 has GO-2026-4503 / GHSA-fw7p-63qq-7hpr (a wrong
// MultiScalarMult result when the receiver is not the identity). v1.2.0
// (2026-02-17) is the current release; MVS alone would pick v1.1.0.
// It is also imported directly (glog.go: the canonical, prime-order
// check of a group log's token keys).
require filippo.io/edwards25519 v1.2.0
