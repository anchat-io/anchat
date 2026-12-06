// subscription-trial-claim — handler for the `subscription.trial-claim` op.
//
// An account that never had a subscription is given the namespace's trial
// offer (`trial_offer`, 0144: whether it is on, which tier, how many days),
// once. Only a session whose attestation the gateway admits now as the genuine
// app may claim it: a script
// that proves a wallet gets nothing, which is why user.finalize no longer
// grants it. The trial is an
// ordinary `subscriptions` row (`source = 'TRIAL'`, id `sub_trial_<user>`,
// no grace after it ends), written with its `subscription.created` event in
// one client write (keyed on that id: a second
// claim of the account — another device, a retry — is answered the first's
// answer, deduped), so it reaches the account's devices as a payment does.
//
// Every answer but a grant is named: TRIAL_NEEDS_ATTESTATION (the gateway's
// verdict is attestation_required — the app attests and asks again),
// TRIAL_NOT_ADMITTED (an attestation the policy does not admit, or a build below
// its minimum: details name the verdict and its reason), SERVICE_UNAVAILABLE
// (the gateway could not judge now), TRIAL_OFF, TRIAL_NOT_OFFERED (the account
// has had a subscription), TRIAL_DEVICE_USED (this device was given a trial
// already, for this or another account), NAMESPACE_MISCONFIGURED (no offer
// row, or the namespace's attestation is off). A claim of a trial already
// granted answers it, `deduped`.
//
// ONE TRIAL PER DEVICE (migration 0154) when the offer says so
// (`one_per_device`; off on the development namespace, where one phone makes
// accounts to test with). The gateway's attestation names no device that two
// accounts share: the device key it binds is made per account on the install,
// and no ID attestation exists for a third-party app. So the device is the
// app's own mark (`device_mark`, trialDeviceMark.ts: a salted hash of the
// platform's device-scoped id), stated by the app and trusted because only a
// session the gateway admits as the genuine, unmodified app gets this far. It
// is claimed in the grant's own commit (`trial_devices`, primary key): two
// accounts claiming from one phone at once cannot both land it. A refusal for
// the device is NOT recorded under the account's key: the account is not
// refused for good, only from this phone — it may claim from another.
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

type request struct {
	// DeviceMark: 64 lowercase hex, the app's mark of this phone. Read when the
	// offer is one per device, ignored otherwise.
	DeviceMark string `json:"device_mark"`
}

type offer struct {
	Enabled      int    `json:"enabled"`
	Tier         string `json:"tier"`
	Days         int    `json:"days"`
	OnePerDevice int    `json:"one_per_device"`
}

// validMark: the mark is a SHA-256, so 64 lowercase hex digits. Anything else
// is the app's bug, never a device.
func validMark(m string) bool {
	if len(m) != 64 {
		return false
	}
	for i := 0; i < len(m); i++ {
		c := m[i]
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// One trial per account: the account's trial id is the request key.
	subID := "sub_trial_" + caller
	// The request digested is empty on purpose: the mark is the phone's, so the
	// account's second device sends another one, and must be answered the
	// first's answer (deduped), not CONFLICT.
	w, done := oh.BeginWrite("subscription.trial-claim", caller, subID, struct{}{})
	if done {
		return
	}
	// The gateway's verdict under the policy as it is now,
	// not that the token once carried an attestation: a signing key removed
	// from the policy, an interval run out or a build below the minimum no
	// longer admit it. After the record: a claim that already landed is
	// answered as it was, whatever this session's verdict is now.
	verdict, err := oh.GetCallerAttestationVerdict()
	if err != nil {
		oh.LogError("subscription-trial-claim: " + err.Error())
		oh.AckError("SERVER_ERROR", "the gateway's attestation verdict could not be read", false)
		return
	}
	switch verdict.Verdict {
	case oh.VerdictAdmitted:
	case oh.VerdictAttestationRequired:
		oh.AckError("TRIAL_NEEDS_ATTESTATION", "a trial is given to the genuine app only: attest, then ask again", false)
		return
	case oh.VerdictUnavailable:
		oh.AckError("SERVICE_UNAVAILABLE", "the gateway could not judge the attestation now", true)
		return
	case oh.VerdictNotConfigured:
		// Nothing can tell the genuine app from a script here: the operator's
		// to fix, never a trial given unjudged.
		oh.LogError("subscription-trial-claim: the namespace's attestation is off")
		oh.AckError("NAMESPACE_MISCONFIGURED", "the namespace attests nothing: a trial cannot be given", false)
		return
	default:
		// app_update_required or attestation_invalid: attesting again on this
		// build, on this device, answers the same.
		oh.AckErrorWithDetails("TRIAL_NOT_ADMITTED", "this device's attestation is not admitted: "+verdict.Message, false,
			map[string]interface{}{"verdict": verdict.Verdict, "reason": verdict.Reason})
		return
	}

	var offers []offer
	if !oh.DBQueryInto(`SELECT enabled, tier, days, one_per_device FROM trial_offer WHERE id = 1`, nil, &offers) {
		oh.AckError("STORAGE_ERROR", "could not read the trial offer", true)
		return
	}
	if len(offers) == 0 {
		oh.AckError("NAMESPACE_MISCONFIGURED", "the namespace holds no trial offer", false)
		return
	}
	o := offers[0]
	if o.Enabled != 1 {
		oh.AckError("TRIAL_OFF", "no trial is offered now", false)
		return
	}
	perDevice := 0
	if o.OnePerDevice == 1 {
		perDevice = 1
		if !validMark(req.DeviceMark) {
			// The app always sends it: its absence is a bug there, not an
			// outcome, and never a device to give a trial to.
			oh.AckError("VALIDATION_FAILED", "this namespace gives one trial per device: the request must name its device", false)
			return
		}
		// The named refusal in the common case, before anything is recorded: the
		// account stays free to claim from another phone. The commit below
		// holds the same fact against a race.
		var used []struct {
			N int `json:"n"`
		}
		if !oh.DBQueryInto(`SELECT 1 AS n FROM trial_devices WHERE device_mark = ?`, []interface{}{req.DeviceMark}, &used) {
			oh.AckError("STORAGE_ERROR", "could not read the devices given a trial", true)
			return
		}
		if len(used) > 0 {
			oh.AckError("TRIAL_DEVICE_USED", "this device has been given a trial already", false)
			return
		}
	}

	var expRows []struct {
		E string `json:"e"`
	}
	if !oh.DBQueryInto(`SELECT datetime('now', ?) AS e`, []interface{}{fmt.Sprintf("+%d days", o.Days)}, &expRows) ||
		len(expRows) != 1 || expRows[0].E == "" {
		oh.AckError("STORAGE_ERROR", "could not compute when the trial ends", true)
		return
	}
	expiresAt := expRows[0].E
	now := oh.NowIso()
	home := "user/" + caller + "/account"
	applied := w.Applied()
	w.Commit(oh.Write{
		Home: home,
		// Only an account that never had a subscription: a payment, an admin
		// grant or a lapsed trial keeps its account out — read in the commit,
		// so one landing after the claim began still does.
		Guard: oh.Cond{
			SQL:  `NOT EXISTS (SELECT 1 FROM subscriptions WHERE user_id = ?)`,
			Args: []interface{}{caller},
		},
		Change: []oh.DBOp{
			// First, so its constraint is the first the commit can break (Taken
			// below): the device's mark, claimed with the grant or not at all.
			// Not written at all when the offer is not one per device.
			oh.Exec(
				`INSERT INTO trial_devices (device_mark, claimed_at)
				 SELECT ?, ?
				 WHERE `+applied.SQL+` AND ? = 1`,
				append(append([]interface{}{req.DeviceMark, now}, applied.Args...), perDevice)...,
			),
			oh.Exec(
				// A trial has no grace: access ends with it.
				`INSERT INTO subscriptions
				    (subscription_id, user_id, tier, source, starts_at, expires_at, access_until, created_at, updated_at)
				 SELECT ?, ?, ?, 'TRIAL', ?, ?, ?, ?, ?
				 WHERE `+applied.SQL,
				append([]interface{}{subID, caller, o.Tier, now, expiresAt, expiresAt, now, now}, applied.Args...)...,
			),
		},
		// The mark was claimed between the read above and this commit, by
		// another account on this phone: nothing of the write landed, its
		// record neither (the account may claim elsewhere).
		Taken: func(change int) bool {
			if change != 0 {
				return false
			}
			oh.AckError("TRIAL_DEVICE_USED", "this device has been given a trial already", false)
			return true
		},
		// The line as the commit wrote it, in the one shape every line's event
		// has (oh.SubscriptionEventJSON).
		Event: w.EventFrom(home, "subscription.created", oh.SubscriptionEventJSON,
			`FROM subscriptions s WHERE s.subscription_id = ?`, []interface{}{subID},
			map[string]string{"subscription_id": subID, "user_id": caller, "tier": o.Tier, "source": "TRIAL"},
			oh.StampServerSeq),
		// The accounts related to this one cached its tier.
		Owe: w.OweTierChanged(home, caller),
	}, oh.Done(map[string]interface{}{
		"subscription": map[string]interface{}{
			"subscription_id": subID, "tier": o.Tier, "source": "TRIAL",
			"starts_at": now, "expires_at": expiresAt,
		},
		"days": o.Days,
	}), oh.Refused("TRIAL_NOT_OFFERED", "a trial is offered only to an account that never had a subscription"))
	oh.LogInfo(fmt.Sprintf("subscription-trial-claim: %s for %d days asked, attestation %s (%s), one per device %d", o.Tier, o.Days, verdict.Verdict, verdict.Mode, perDevice))
}
