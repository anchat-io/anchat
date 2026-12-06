// store-refresh — handler for the `store.refresh` op.
//
// The app asks the server to read the caller's App Store and Google Play lines
// from Apple and Google again (on foreground, at most every 10 minutes, and
// after "Restore purchases"). Each line held is pulled by its store id and
// written through oramahost/storeline.go's CommitStoreLine; what changed
// reaches the devices as `subscription.updated`.
//
// Bounded by a fact, not a counter: a line verified less than a minute ago is
// not pulled again (its last_verified_at), so an app that asks in a loop costs
// the stores one pull a minute per line. A store Play no longer knows (a token
// Play dropped, 60 days after its end) is said in the log and left as held: it
// ended long ago.
package main

import (
	"errors"

	oh "anchat/serverless/oramahost"
)

const (
	freshMs  = int64(60 * 1000)
	maxLines = 20
)

func main() {
	var req struct{}
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	var held []struct {
		Source         string `json:"source"`
		StoreID        string `json:"store_id"`
		LastVerifiedAt int64  `json:"last_verified_at"`
	}
	if !oh.DBQueryInto(`SELECT source, store_id, COALESCE(last_verified_at, 0) AS last_verified_at
		 FROM subscriptions WHERE user_id = ? AND source IN ('APPLE', 'GOOGLE')
		 ORDER BY last_verified_at LIMIT ?`,
		[]interface{}{caller, maxLines}, &held) {
		oh.AckError("STORAGE_ERROR", "could not read the account's store lines", true)
		return
	}
	now := oh.NowMillis()
	var apple *oh.AppleConfig
	var google *oh.GoogleConfig
	pulled, changed := 0, 0
	for _, h := range held {
		if now-h.LastVerifiedAt < freshMs {
			continue
		}
		var lines []oh.StoreLine
		store := oh.StoreOfSource(h.Source)
		switch h.Source {
		case oh.SourceApple:
			if apple == nil {
				cfg, configured := oh.AppleConfigured()
				if !configured {
					oh.AckReason("NAMESPACE_MISCONFIGURED", "store_apple_unconfigured", true, nil)
					return
				}
				apple = &cfg
			}
			found, err := oh.AppleLines(*apple, h.StoreID)
			if err != nil && !errors.Is(err, oh.ErrStoreNotFound) {
				oh.AckStoreError(store, err)
				return
			}
			lines = found
		case oh.SourceGoogle:
			if google == nil {
				cfg, configured, err := oh.GoogleConfigured()
				if err != nil {
					oh.LogError("store-refresh: " + err.Error())
				}
				if !configured {
					oh.AckReason("NAMESPACE_MISCONFIGURED", "store_google_unconfigured", true, nil)
					return
				}
				google = &cfg
			}
			l, err := oh.GoogleLineOf(*google, h.StoreID)
			if err != nil && !errors.Is(err, oh.ErrStoreNotFound) {
				oh.AckStoreError(store, err)
				return
			}
			if err == nil {
				lines = []oh.StoreLine{l}
			}
		}
		if len(lines) == 0 {
			oh.LogInfo("store-refresh: the store no longer knows line " + oh.RedactID(h.StoreID) + "; left as held")
			continue
		}
		pulled++
		for _, l := range lines {
			c, err := oh.CommitStoreLine(caller, l, google)
			if err != nil {
				oh.AckStoreError(store, err)
				return
			}
			if c.Applied && c.Changed {
				changed++
			}
		}
	}
	oh.AckOk(map[string]interface{}{"lines": len(held), "pulled": pulled, "changed": changed})
}
