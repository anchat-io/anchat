package oramahost

import (
	"encoding/json"
	"fmt"
)

// The verdicts the gateway gives a caller's attestation.
const (
	// VerdictAdmitted: the caller's device attested, and the namespace's
	// policy admits that attestation now.
	VerdictAdmitted = "admitted"
	// VerdictAttestationRequired: the caller never attested, its re-attest
	// interval has passed, or its record predates what the policy now checks.
	// The device attests again.
	VerdictAttestationRequired = "attestation_required"
	// VerdictAppUpdateRequired: the attested build is below the policy's minimum.
	VerdictAppUpdateRequired = "app_update_required"
	// VerdictAttestationInvalid: the attestation fails a check of the policy,
	// named in Reason (signing_cert, package, app_id, boot_key, environment,
	// app_version_malformed).
	VerdictAttestationInvalid = "attestation_invalid"
	// VerdictNotConfigured: the namespace's attestation mode is off.
	VerdictNotConfigured = "not_configured"
	// VerdictUnavailable: the gateway could not read its copy of the policy
	// now; asked again, it may answer.
	VerdictUnavailable = "unavailable"
)

// AttestationVerdict is the gateway's own judgement of the caller's device
// attestation against the namespace's policy as it stands at this call, in
// every mode, monitor included — not merely that the caller's token once
// carried an attestation, which a key removed from the policy since, or an
// interval run out, no longer makes good.
type AttestationVerdict struct {
	// Mode is the namespace's attestation mode (off, monitor, enforce).
	Mode    string `json:"mode"`
	Verdict string `json:"verdict"`
	// Reason names the failed check of an attestation_invalid verdict.
	Reason  string `json:"reason"`
	Message string `json:"message"`
}

// GetCallerAttestationVerdict is the gateway's verdict on the caller's
// attestation. An answer that cannot be read, or a verdict this package does
// not know, is an error: a function that gives something only to an admitted
// caller must not read an answer it does not understand as one.
func GetCallerAttestationVerdict() (AttestationVerdict, error) {
	raw := readGuestBuffer(rawGetCallerAttestationVerdict())
	if raw == "" {
		return AttestationVerdict{}, fmt.Errorf("the host gave no attestation verdict")
	}
	var v AttestationVerdict
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		return AttestationVerdict{}, fmt.Errorf("the host's attestation verdict is not JSON: %w", err)
	}
	switch v.Verdict {
	case VerdictAdmitted, VerdictAttestationRequired, VerdictAppUpdateRequired,
		VerdictAttestationInvalid, VerdictNotConfigured, VerdictUnavailable:
		return v, nil
	}
	return AttestationVerdict{}, fmt.Errorf("the host's attestation verdict %q is not one this package knows", v.Verdict)
}
