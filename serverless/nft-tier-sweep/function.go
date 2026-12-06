// nft-tier-sweep — cron re-read of every NFT tier grant.
//
// The tier an NFT grants was re-checked only when the account's own client asked
// (`nft.reconcile`): a sold NFT, or a collection the owner removed from the
// secret NFT_TIER_COLLECTIONS, kept its tier for as long as the client did not
// ask — and a modified client never asks. Two halves close it
// (oramahost/nftgrant.go): a stored grant counts only 8 days from the chain read
// that proved it (oh.NftTierAt), and this sweep reads the chain again for every
// account that holds a grant, through the read and the write nft-reconcile uses
// (oh.ScanNftTier, oh.CommitNftGrant): a grant still held is written again with
// its new proof time, a grant no longer held (an NFT sold, a collection no
// longer listed, an empty list) is removed and announced as a tier change, and a
// read that cannot be judged (Helius down, a collection unreadable) writes
// nothing — the old grant keeps its old proof time and runs out by itself, never
// extended.
//
// WHICH ACCOUNTS, AND THE CONTINUATION. Every hour (serverless/triggers.json) the
// run takes the holders whose proof is older than staleMs (20 h), oldest proof
// first — a grant about to run out comes before one read yesterday, and a grant
// written before the proof time existed (none recorded) comes first of all. A
// re-read moves the account to the back (its proof is now), so the next run
// continues where this one stopped without a cursor of its own; an account this
// run could not judge is passed by its keyset and tried again next hour. Each
// holder is therefore read about once a day, and a collection removed from the
// secret stops granting within a day.
//
// BOUNDED. Helius is asked one call at a time, at most maxCallsPerRun calls a
// run (≈ 60 an hour, at most 1 440 a day: a few a second at the worst, one at a
// time), and an account is begun only while its calls fit that budget and the
// run's time (lastStartMs). Each changed account is one commit.
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

// staleMs: a holder whose proof is younger than this is not read again this run.
// 20 h under an hourly cron reads each holder about once a day; the grant's own
// bound (oh.NftVerifiedForMs, 8 days) leaves a week of failed reads before a
// holder loses anything.
const staleMs = 20 * 60 * 60 * 1000

// pageSize is how many holders one read returns.
const pageSize = 20

// maxCallsPerRun bounds the run's Helius calls (the namespace's shared key; the
// client's reconcile spends from it too).
const maxCallsPerRun = 60

// lastStartMs: no account is begun later than this into the run. The function
// runs under `timeout: 60`; an account is at most two Helius calls and a commit.
const lastStartMs = 40 * 1000

// holdersSQL: the accounts whose preferences hold an NFT grant proved at or
// before `?` (the stale mark), after the keyset (proof time, user id), oldest
// proof first; a grant with no proof time reads as 0. A blob that is not JSON
// holds no grant (json_extract would fail the whole read on it). Args: the stale
// mark, the keyset's proof time twice, its user id, the page size.
const holdersSQL = `SELECT user_id, preferences, verified_at FROM (
		   SELECT user_id, preferences,
		          CASE WHEN json_valid(preferences) THEN json_extract(preferences, '$.nft_collection_type') END AS code,
		          CASE WHEN json_valid(preferences) THEN COALESCE(json_extract(preferences, '$.nft_verified_at'), 0) END AS verified_at
		     FROM users WHERE preferences IS NOT NULL)
		 WHERE code IN ('100', '700') AND verified_at <= ?
		   AND (verified_at > ? OR (verified_at = ? AND user_id > ?))
		 ORDER BY verified_at, user_id
		 LIMIT ?`

type holder struct {
	UserID      string `json:"user_id"`
	Preferences string `json:"preferences"`
	VerifiedAt  int64  `json:"verified_at"`
}

// sweep is one run: its bounds and what it did.
type sweep struct {
	startMs     int64
	heliusURL   string
	collections []oh.NftTierCollection
	callsLeft   int
	// costMax is the most calls one account can cost: one per distinct tier the
	// list grants (ScanNftTier asks each tier's collections until one is held).
	costMax int

	read, refreshed, changed, unknown, noWallet int
	calls                                       int
	stop                                        string
}

// The reasons a run ended.
const (
	stopDrained = "drained"
	stopCalls   = "calls"
	stopTime    = "time"
)

func main() {
	collections, reason := oh.NftTierCollections()
	if reason != "" {
		oh.AckNftTierCollectionsRefusal(reason)
		return
	}
	s := &sweep{
		startMs:     oh.NowMillis(),
		collections: collections,
		callsLeft:   maxCallsPerRun,
		costMax:     distinctTiers(collections),
	}
	if len(collections) > 0 {
		key, missing := oh.HeliusAPIKey()
		if missing != "" {
			oh.AckMisconfigured(missing)
			return
		}
		s.heliusURL = oh.HeliusURL(key)
	}

	if err := s.run(); err != nil {
		oh.LogError("nft-tier-sweep: " + err.Error())
		oh.AckDBError("nft-tier-sweep stopped", err)
		return
	}
	oh.LogInfo(fmt.Sprintf("nft-tier-sweep: stop=%s read=%d refreshed=%d changed=%d unknown=%d no_wallet=%d calls=%d",
		s.stop, s.read, s.refreshed, s.changed, s.unknown, s.noWallet, s.calls))
	oh.AckOk(map[string]interface{}{
		"stop":      s.stop,
		"read":      s.read,
		"refreshed": s.refreshed,
		"changed":   s.changed,
		"unknown":   s.unknown,
		"no_wallet": s.noWallet,
		"calls":     s.calls,
	})
}

// run reads the holders a page at a time and judges each. A failed database
// read or commit stops the run (returned); everything else is counted.
func (s *sweep) run() error {
	staleMark := s.startMs - staleMs
	afterAt, afterID := int64(-1), ""
	for {
		var page []holder
		if err := oh.DBQueryV2(holdersSQL,
			[]interface{}{staleMark, afterAt, afterAt, afterID, pageSize}, &page); err != nil {
			return fmt.Errorf("could not read the holders: %w", err)
		}
		for _, h := range page {
			if stop := s.room(); stop != "" {
				s.stop = stop
				return nil
			}
			if err := s.judge(h); err != nil {
				return err
			}
			afterAt, afterID = h.VerifiedAt, h.UserID
		}
		if len(page) < pageSize {
			s.stop = stopDrained
			return nil
		}
	}
}

// room says why another account may not be begun, "" when it may.
func (s *sweep) room() string {
	if s.callsLeft < s.costMax {
		return stopCalls
	}
	if oh.NowMillis()-s.startMs > lastStartMs {
		return stopTime
	}
	return ""
}

// judge reads one holder's sign-in wallet on the chain and writes what it
// proved. An account it cannot judge is left as it is (its grant runs out by
// itself) and said.
func (s *sweep) judge(h holder) error {
	s.read++
	verifiedAt := oh.NowMillis() // before the read: a grant is never dated later than the chain said
	next := ""
	if len(s.collections) > 0 {
		wallet, why, err := oh.SignInWallet(h.UserID)
		if err != nil {
			return fmt.Errorf("could not read the sign-in wallet of %s: %w", h.UserID, err)
		}
		if why != "" {
			s.noWallet++
			oh.LogError("nft-tier-sweep: " + why + " user=" + h.UserID + " (grant left to run out)")
			return nil
		}
		scan := oh.ScanNftTier(s.heliusURL, wallet, s.collections)
		s.calls += scan.Calls
		s.callsLeft -= scan.Calls
		if !scan.Known {
			s.unknown++
			oh.LogError("nft-tier-sweep: ownership unreadable user=" + h.UserID + " (grant kept with its old proof)")
			return nil
		}
		next = scan.Tier
	}
	w, err := oh.CommitNftGrant(h.UserID, h.Preferences, oh.NftTierCode(next), verifiedAt, oh.NowIso())
	if err != nil {
		return fmt.Errorf("could not write the grant of %s: %w", h.UserID, err)
	}
	if w.CodeChanged {
		s.changed++
	} else {
		s.refreshed++
	}
	return nil
}

// distinctTiers is how many tiers the list grants (0 for an empty list: no call).
func distinctTiers(collections []oh.NftTierCollection) int {
	seen := map[string]bool{}
	for _, c := range collections {
		seen[c.Tier] = true
	}
	return len(seen)
}
