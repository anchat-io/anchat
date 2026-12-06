// app-min-build — the oldest build the namespace admits, per platform: `app_min_builds` (migration 0139), read by the
// rpc-router on every socket (`buildRefused`).
//
// internal: true — an admin caller only (`pnpm min-build:<env>`, which sets
// the gateway's attestation policy to the same numbers). Without `set` it
// answers what is held; with it, both platforms are written in one commit,
// and the answer is what was written.
package main

import oh "anchat/serverless/oramahost"

// maxBuild bounds a minimum to a number a build can carry (versionCode is at
// most 2100000000 on Android).
const maxBuild = 2100000000

type request struct {
	Set *struct {
		Ios     *int64 `json:"ios"`
		Android *int64 `json:"android"`
	} `json:"set"`
}

type row struct {
	Platform  string `json:"platform"`
	MinBuild  int64  `json:"min_build"`
	UpdatedAt string `json:"updated_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.Set != nil {
		if req.Set.Ios == nil || req.Set.Android == nil {
			oh.AckError("VALIDATION_FAILED", "set names both ios and android", false)
			return
		}
		for _, n := range []int64{*req.Set.Ios, *req.Set.Android} {
			if n < 0 || n > maxBuild {
				oh.AckError("VALIDATION_FAILED", "a minimum is a whole number from 0 to 2100000000", false)
				return
			}
		}
		now := oh.NowIso()
		// An upsert: a table that lost a row (NAMESPACE_MISCONFIGURED at the
		// router) is repaired by setting it, the one recovery the router names.
		const upsert = `INSERT INTO app_min_builds (platform, min_build, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(platform) DO UPDATE SET min_build = excluded.min_build, updated_at = excluded.updated_at`
		ops := []oh.DBOp{
			oh.Exec(upsert, "ios", *req.Set.Ios, now),
			oh.Exec(upsert, "android", *req.Set.Android, now),
		}
		result, err := oh.DBTransaction(ops)
		if err != nil {
			oh.AckDBError("failed to set the minimum builds", err)
			return
		}
		// An upsert writes its row: one that wrote nothing is a table that is
		// not what 0139 made, and the read below would not show this set.
		for _, r := range result.Results {
			if r.RowsAffected != 1 {
				oh.AckError("SERVER_ERROR", "app_min_builds did not take the minimum for a platform", false)
				return
			}
		}
	}
	var rows []row
	if err := oh.DBQueryV2(`SELECT platform, min_build, updated_at FROM app_min_builds ORDER BY platform`, nil, &rows); err != nil {
		oh.AckDBError("failed to read the minimum builds", err)
		return
	}
	held := map[string]interface{}{}
	for _, r := range rows {
		held[r.Platform] = map[string]interface{}{"min_build": r.MinBuild, "updated_at": r.UpdatedAt}
	}
	oh.AckOk(map[string]interface{}{"minimums": held})
}
