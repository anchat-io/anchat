// subscription-trial-offer — the trial an account that never had a
// subscription is offered: `trial_offer` (migration 0144),
// read by subscription-trial-claim on every claim.
//
// internal: true — an admin caller only (`pnpm trial:<env>`). Without `set` it
// answers what is held; with it, the whole offer is written in one statement,
// and the answer is what was written. Changing it holds for the next claim:
// trials already granted keep what they were given. `one_per_device` (0154) is
// part of the offer: whether a device that was given a trial can be given
// another, for another account.
//
// `forget_devices: true` empties `trial_devices`: every phone given a
// trial can be given one again. The table holds a salted mark and a time and no
// account, and its rows are NEVER expired by the namespace: one welcome trial
// per device is the rule, and an expiry would hand a new trial to a phone whose
// owner vanished and signed up again, which is the thing the table is for. A
// mark stops mattering by itself when the phone does (a factory reset or a new
// Android user profile makes a new id, so the old row is never asked for
// again), and a row is a mark and a time, about a hundred bytes. So the only
// reason to empty it is an admin's: a development namespace re-tested from
// scratch, or a mistake. Alone in the request (a set and a forget in one call
// is two decisions), and the answer says how many marks went.
package main

import oh "anchat/serverless/oramahost"

type request struct {
	ForgetDevices bool `json:"forget_devices"`
	Set           *struct {
		Enabled      *bool  `json:"enabled"`
		Tier         string `json:"tier"`
		Days         *int   `json:"days"`
		OnePerDevice *bool  `json:"one_per_device"`
	} `json:"set"`
}

type row struct {
	Enabled      int    `json:"enabled"`
	Tier         string `json:"tier"`
	Days         int    `json:"days"`
	OnePerDevice int    `json:"one_per_device"`
	UpdatedAt    string `json:"updated_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.ForgetDevices && req.Set != nil {
		oh.AckError("VALIDATION_FAILED", "forget_devices is asked alone, not with a set", false)
		return
	}
	forgotten := int64(0)
	if req.ForgetDevices {
		n, err := oh.DBExecuteV2(`DELETE FROM trial_devices`, nil)
		if err != nil {
			oh.AckDBError("failed to forget the trial devices", err)
			return
		}
		forgotten = n
	}
	if req.Set != nil {
		s := req.Set
		if s.Enabled == nil || s.Days == nil || s.OnePerDevice == nil || (s.Tier != "PREMIUM" && s.Tier != "VIP") {
			oh.AckError("VALIDATION_FAILED", "set names enabled, tier (PREMIUM or VIP), days and one_per_device", false)
			return
		}
		if *s.Days < 1 || *s.Days > 90 {
			oh.AckError("VALIDATION_FAILED", "days is a whole number from 1 to 90", false)
			return
		}
		enabled := 0
		if *s.Enabled {
			enabled = 1
		}
		// An upsert: a table that lost its row (NAMESPACE_MISCONFIGURED at the
		// claim) is repaired by setting it, the one recovery the claim names.
		onePerDevice := 0
		if *s.OnePerDevice {
			onePerDevice = 1
		}
		n, err := oh.DBExecuteV2(
			`INSERT INTO trial_offer (id, enabled, tier, days, one_per_device, updated_at) VALUES (1, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, tier = excluded.tier,
			   days = excluded.days, one_per_device = excluded.one_per_device, updated_at = excluded.updated_at`,
			[]interface{}{enabled, s.Tier, *s.Days, onePerDevice, oh.NowIso()},
		)
		if err != nil {
			oh.AckDBError("failed to set the trial offer", err)
			return
		}
		// An upsert writes its row: one that wrote nothing is a table that is
		// not what 0144 made, and the read below would not show this set.
		if n != 1 {
			oh.AckError("SERVER_ERROR", "trial_offer did not take the offer", false)
			return
		}
	}
	var rows []row
	if err := oh.DBQueryV2(`SELECT enabled, tier, days, one_per_device, updated_at FROM trial_offer WHERE id = 1`, nil, &rows); err != nil {
		oh.AckDBError("failed to read the trial offer", err)
		return
	}
	if len(rows) == 0 {
		oh.AckError("NAMESPACE_MISCONFIGURED", "the namespace holds no trial offer", false)
		return
	}
	var marked []struct {
		N int `json:"n"`
	}
	if err := oh.DBQueryV2(`SELECT COUNT(*) AS n FROM trial_devices`, nil, &marked); err != nil {
		oh.AckDBError("failed to count the trial devices", err)
		return
	}
	if len(marked) != 1 {
		oh.AckError("SERVER_ERROR", "trial_devices did not answer a count", false)
		return
	}
	r := rows[0]
	oh.AckOk(map[string]interface{}{
		"offer": map[string]interface{}{
			"enabled": r.Enabled == 1, "tier": r.Tier, "days": r.Days,
			"one_per_device": r.OnePerDevice == 1, "updated_at": r.UpdatedAt,
		},
		// Marks held after this call, and how many this call removed (0 when it
		// was not asked to remove any: said as a number, not left out).
		"devices_marked":    marked[0].N,
		"devices_forgotten": forgotten,
	})
}
