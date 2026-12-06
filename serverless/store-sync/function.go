// store-sync — internal, every 5 minutes (serverless/triggers.json); AnChat
//
// The store lines are pulled, never pushed to us: what Apple and Google send
// (Play real-time notifications through a Pub/Sub pull subscription, Apple's
// notification history) only says WHICH subscription to look at again, and the
// look is the same authority read store-claim makes (oramahost/storeline.go).
// A pass, within the run's deadline:
//
//  1. Google RTDN: pull, dedupe on the Pub/Sub messageId (store_events), re-read
//     each named purchase and write it; acknowledge the message only after its
//     line is committed (an unacknowledged message comes back).
//  2. Google voided purchases since the cursor (store_cursors): a refund or a
//     chargeback ends the line's access at the void's time.
//  3. Apple notification history, production and sandbox, since each cursor:
//     dedupe on notificationUUID, re-read each named subscription.
//  4. The safety net, per store: every store line not verified for 24 hours, or
//     whose access ends within 24 hours, is read again — it works even if both
//     feeds were lost, and it re-acknowledges a Google purchase whose
//     acknowledgement failed (Play refunds one left three days).
//  5. Prune: references older than 14 days, store events older than 30.
//
// Every pass stands alone: a pass that fails is logged by its
// name and the run goes on to the next, so a Google refusal no longer keeps
// Apple's history and the safety net from running. The run's answer names every
// pass that failed, and every pass skipped because what it needs (the store's
// credentials) could not be read; a run with none answers ok.
//
// A purchase found by a feed that no account has claimed is bound to the
// account whose reference it carries; one carrying none waits for its claim
// (the store delivers an unfinished transaction to the app again). A store the
// namespace has no secrets for is skipped and said.
//
// Called by the operator with an action (`orama function invoke store-sync
// --data '{"action":…}'`, under the admin key), for the operator's setup check:
//
//	probe                    the credentials work: a token from each store and
//	                         one read each (Apple history, Google voided list and
//	                         one RTDN pull left unacknowledged)
//	apple-test-notification  Apple sends a TEST notification ({"environment":
//	                         "sandbox"|"production"}, sandbox by default)
//	apple-history-probe      what the last two hours of history hold, by type
package main

import (
	"errors"
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Action      string `json:"action"`
	Environment string `json:"environment"`
}

const (
	// runBudgetMs: new store work starts only within it (the function's timeout
	// is 60 s; a read and its commit take about a second).
	runBudgetMs      = int64(40 * 1000)
	rtdnPull         = 50
	historyPages     = 5
	dueLines         = 50
	dayMs            = int64(24 * 60 * 60 * 1000)
	historyOverlapMs = int64(5 * 60 * 1000)
	intentKeepMs     = 14 * dayMs
	eventKeepMs      = 30 * dayMs
	// voidedBackMs: how far back the voided list is asked from, at most. Google
	// refuses a startTime "older than 30 days" (voidedpurchases.list) with a 400
	// INVALID_ARGUMENT, measured on ITS clock when the request arrives. Our
	// `now - 30 days` was older than that by the time it got there — by the
	// distance from computing it to Google reading it (an access-token trade
	// first, a request in flight) and by however far our host's clock trails
	// Google's — so every run since Google was configured was refused. A
	// day of margin dwarfs both (seconds; the function's whole life is 60 s). What it costs: a void Google saw 29-30 days ago is not listed after a
	// month without a single run; the 24-hour net reads each line from Play anyway.
	voidedBackMs = 29 * dayMs
)

var deadline int64

func inBudget() bool { return oh.NowMillis() < deadline }

// tally is what a run did, by name.
type tally map[string]int

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	deadline = oh.NowMillis() + runBudgetMs
	switch req.Action {
	case "":
		run()
	case "probe":
		probe()
	case "apple-test-notification":
		appleTestNotification(req.Environment)
	case "apple-history-probe":
		appleHistoryProbe(req.Environment)
	default:
		oh.AckReason("VALIDATION_FAILED", "unknown_action", false, nil)
	}
}

// passFailure is a pass that could not go on, by name, with what stopped it.
type passFailure struct {
	pass string
	err  error
}

// runOutcome is what the run's passes came to beyond the tally: the passes that
// failed and the passes skipped because what they need could not be had. A pass
// that failed is retried by the next run (nothing was acknowledged or advanced
// past what it could not do).
type runOutcome struct {
	failed  []passFailure
	skipped []string
}

// pass runs one pass and keeps its failure by name; the run goes on.
func (o *runOutcome) pass(name string, t tally, f func() error) {
	if err := f(); err != nil {
		oh.LogError("store-sync: " + name + ": " + err.Error())
		o.failed = append(o.failed, passFailure{name, err})
		t["failed_passes"]++
	}
}

// skip names a pass that did not run because one it depends on failed.
func (o *runOutcome) skip(name, because string, t tally) {
	oh.LogError("store-sync: " + name + ": skipped, " + because)
	o.skipped = append(o.skipped, name)
	t["skipped_passes"]++
}

func run() {
	t := tally{}
	var o runOutcome
	apple, appleOK := oh.AppleConfigured()
	google, googleOK, gErr := oh.GoogleConfigured()
	// Secrets that are set and wrong are not "unconfigured": the passes that
	// need them are named as skipped, and the run as failed.
	switch {
	case gErr != nil:
		o.pass("google config", t, func() error { return gErr })
		for _, p := range []string{"google rtdn", "google voided", "google due"} {
			o.skip(p, "the google credentials could not be read", t)
		}
	case googleOK:
		o.pass("google rtdn", t, func() error { return googleRTDN(google, t) })
		o.pass("google voided", t, func() error { return googleVoided(google, t) })
	default:
		t["google_unconfigured"] = 1
	}
	if appleOK {
		// Every environment is read before any is judged: production's 401 is
		// a failure only when the sandbox, read with the same key, refused it too.
		// One the sandbox took is an app not released yet (once
		// "apple history production: apple answered 401" was logged every five
		// minutes for it), counted and not failed (oramahost AppleProductionUnreleased).
		errs := map[string]error{}
		asked := map[string]bool{}
		for _, env := range apple.Environments() {
			asked[env], errs[env] = appleHistory(apple, env, t)
		}
		for _, env := range apple.Environments() {
			err := errs[env]
			// Only a sandbox that was actually asked can excuse production's 401: a
			// sandbox pass the run's budget skipped answered nothing.
			if env == oh.AppleEnvProduction && asked[oh.AppleEnvSandbox] &&
				oh.AppleProductionUnreleased(err, errs[oh.AppleEnvSandbox]) {
				t["apple_production_unreleased"] = 1
				continue
			}
			o.pass("apple history "+env, t, func() error { return err })
		}
	} else {
		t["apple_unconfigured"] = 1
	}
	var g *oh.GoogleConfig
	if googleOK {
		g = &google
	}
	if appleOK {
		o.pass("apple due", t, func() error { return dueRefresh(oh.SourceApple, apple, g, t) })
	}
	if googleOK {
		o.pass("google due", t, func() error { return dueRefresh(oh.SourceGoogle, apple, g, t) })
	}
	o.pass("prune", t, func() error { return prune(t) })
	o.answer(t)
}

// answer acks the run: ok with the tally when every pass ran and none failed;
// otherwise a retryable error naming each failed pass with its error and each
// skipped pass, the tally of what the others did beside them. The code is
// STORE_UNAVAILABLE when a store's answer is among the failures, STORAGE_ERROR
// when only our own reads and writes failed.
func (o *runOutcome) answer(t tally) {
	if len(o.failed) == 0 && len(o.skipped) == 0 {
		oh.LogInfo("store-sync: " + summary(t))
		oh.AckOk(t)
		return
	}
	failed := make([]map[string]interface{}, 0, len(o.failed))
	names := ""
	code := "STORAGE_ERROR"
	for _, f := range o.failed {
		failed = append(failed, map[string]interface{}{"pass": f.pass, "error": f.err.Error()})
		names += f.pass + ", "
		if oh.IsStoreSideError(f.err) {
			code = "STORE_UNAVAILABLE"
		}
	}
	for _, s := range o.skipped {
		names += s + " (skipped), "
	}
	names = names[:len(names)-2]
	oh.LogError("store-sync: incomplete run, failed: " + names + "; " + summary(t))
	oh.AckErrorWithDetails(code, "store-sync passes failed: "+names, true, map[string]interface{}{
		"failed": failed, "skipped": o.skipped, "tally": t})
}

func summary(t tally) string {
	s := ""
	for _, k := range []string{"rtdn", "voided", "apple_notes", "due", "written", "unbound", "pending", "duplicate", "test", "failed_passes", "skipped_passes"} {
		s += k + "=" + strconv.Itoa(t[k]) + " "
	}
	return s
}

// seen reports whether a feed's event was applied already.
func seen(eventID string) (bool, error) {
	var rows []struct {
		N int `json:"n"`
	}
	if err := oh.DBQueryV2(`SELECT 1 AS n FROM store_events WHERE event_id = ?`, []interface{}{eventID}, &rows); err != nil {
		return false, err
	}
	return len(rows) > 0, nil
}

// record keeps a feed's event: its id (the dedup), what it was about (the
// store id's hash, never the id) and what came of it.
func record(eventID, store, kind, storeID, outcome string) error {
	var hash interface{}
	if storeID != "" {
		hash = oh.RedactIDLong(storeID)
	}
	_, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO store_events (event_id, store, received_at, kind, store_hash, outcome)
		 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING`,
		eventID, store, oh.NowMillis(), kind, hash, outcome)})
	return err
}

// apply writes a line the cron found, and says what came of it. A purchase no
// account can be bound to yet, and a pending one, are outcomes, not failures.
func apply(l oh.StoreLine, g *oh.GoogleConfig, t tally) (string, error) {
	c, err := oh.CommitStoreLine("", l, g)
	switch {
	case errors.Is(err, oh.ErrStoreUnbound):
		t["unbound"]++
		return "unbound", nil
	case err != nil:
		return "", err
	}
	if c.Applied && c.Changed {
		t["written"]++
		return "written", nil
	}
	return "unchanged", nil
}

// outcomeOf: a store answer that is final for this purchase (not found, not
// ours, pending) is recorded as such; anything else is retried.
func outcomeOf(err error) (string, bool) {
	switch {
	case errors.Is(err, oh.ErrStoreNotFound):
		return "not_found", true
	case errors.Is(err, oh.ErrStorePending):
		return "pending", true
	case errors.Is(err, oh.ErrStoreWrongApp):
		return "wrong_app", true
	case errors.Is(err, oh.ErrStoreUnknownProd):
		return "unknown_product", true
	case errors.Is(err, oh.ErrStoreOtherAccount):
		return "other_account", true
	}
	return "", false
}

func googleRTDN(g oh.GoogleConfig, t tally) error {
	msgs, err := oh.GooglePullRTDN(g, rtdnPull)
	if err != nil {
		return err
	}
	var acks []string
	defer func() {
		if err := oh.GoogleAckRTDN(g, acks); err != nil {
			// Unacknowledged messages come back and are deduplicated then.
			oh.LogError("store-sync: rtdn acknowledgement left: " + err.Error())
		}
	}()
	for _, m := range msgs {
		if !inBudget() {
			break
		}
		t["rtdn"]++
		eventID := "google:" + m.MessageID
		dup, err := seen(eventID)
		if err != nil {
			return err
		}
		if dup {
			t["duplicate"]++
			acks = append(acks, m.AckID)
			continue
		}
		outcome := ""
		switch {
		case m.Test:
			t["test"]++
			outcome = "test"
		case m.PackageName != g.Package:
			outcome = "other_package"
		case m.Voided:
			// The voided list carries the time and the reason (googleVoided).
			outcome = "voided_noted"
		case m.PurchaseToken != "":
			l, err := oh.GoogleLineOf(g, m.PurchaseToken)
			if err != nil {
				o, final := outcomeOf(err)
				if !final {
					return err
				}
				outcome = o
				if o == "pending" {
					t["pending"]++
				}
				break
			}
			o, err := apply(l, &g, t)
			if err != nil {
				return err
			}
			outcome = o
		default:
			outcome = "empty"
		}
		if err := record(eventID, "google", "rtdn:"+strconv.Itoa(m.NotificationType), m.PurchaseToken, outcome); err != nil {
			return err
		}
		acks = append(acks, m.AckID)
	}
	return nil
}

type cursorRow struct {
	Value string `json:"value"`
}

func readCursor(name string, fallback int64) (int64, error) {
	var rows []cursorRow
	if err := oh.DBQueryV2(`SELECT value FROM store_cursors WHERE name = ?`, []interface{}{name}, &rows); err != nil {
		return 0, err
	}
	if len(rows) == 0 {
		return fallback, nil
	}
	v, err := strconv.ParseInt(rows[0].Value, 10, 64)
	if err != nil {
		return 0, errors.New("store cursor " + name + " is not a time")
	}
	return v, nil
}

func writeCursor(name string, v int64) error {
	_, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO store_cursors (name, value, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		name, strconv.FormatInt(v, 10), oh.NowMillis())})
	return err
}

func googleVoided(g oh.GoogleConfig, t tally) error {
	now := oh.NowMillis()
	start, err := readCursor("google-voided", now-voidedBackMs)
	if err != nil {
		return err
	}
	if start < now-voidedBackMs {
		start = now - voidedBackMs
	}
	next, page := start, ""
	for i := 0; i < historyPages && inBudget(); i++ {
		voided, token, err := oh.GoogleVoidedPage(g, start, page)
		if err != nil {
			return err
		}
		for _, v := range voided {
			t["voided"]++
			if err := applyVoided(g, v, t); err != nil {
				return err
			}
			if v.VoidedTimeMs+1 > next {
				next = v.VoidedTimeMs + 1
			}
		}
		if token == "" {
			return writeCursor("google-voided", next)
		}
		page = token
	}
	// Pages left: the cursor stays, the next run reads them again (each void is
	// recorded once).
	return nil
}

func applyVoided(g oh.GoogleConfig, v oh.GoogleVoidedPurchase, t tally) error {
	eventID := "google-void:" + oh.RedactIDLong(v.PurchaseToken) + ":" + strconv.FormatInt(v.VoidedTimeMs, 10)
	dup, err := seen(eventID)
	if err != nil || dup {
		return err
	}
	held, ok := oh.ReadStoredLine(oh.SourceGoogle, v.PurchaseToken)
	if !ok {
		return errors.New("could not read the store line")
	}
	outcome := "not_held"
	if held != nil {
		l, err := oh.GoogleLineOf(g, v.PurchaseToken)
		if err != nil {
			o, final := outcomeOf(err)
			if !final {
				return err
			}
			outcome = o
		} else {
			o, err := apply(oh.GoogleVoided(l, v.VoidedTimeMs, v.VoidedReason, oh.NowMillis()), &g, t)
			if err != nil {
				return err
			}
			outcome = o
		}
	}
	return record(eventID, "google", "voided:"+strconv.Itoa(v.VoidedReason), v.PurchaseToken, outcome)
}

// appleHistory reads one environment's notification history. asked says whether
// Apple was asked at all: a run whose budget was spent asks nothing and returns no
// error, which must not read as the environment having taken the key.
func appleHistory(c oh.AppleConfig, env string, t tally) (asked bool, err error) {
	now := oh.NowMillis()
	name := "apple-history-" + env
	start, err := readCursor(name, now-dayMs)
	if err != nil {
		return false, err
	}
	from := start - historyOverlapMs
	page := ""
	for i := 0; i < historyPages && inBudget(); i++ {
		asked = true
		notes, next, err := oh.AppleHistoryPage(c, oh.AppleHostOf(env), from, now, page)
		if err != nil {
			return asked, err
		}
		for _, n := range notes {
			t["apple_notes"]++
			if err := applyAppleNote(c, n, t); err != nil {
				return asked, err
			}
		}
		if next == "" {
			return asked, writeCursor(name, now)
		}
		page = next
	}
	return asked, nil
}

func applyAppleNote(c oh.AppleConfig, n oh.AppleNotification, t tally) error {
	eventID := "apple:" + n.UUID
	dup, err := seen(eventID)
	if err != nil {
		return err
	}
	if dup {
		t["duplicate"]++
		return nil
	}
	outcome := "no_subscription"
	switch {
	case n.Type == "TEST":
		t["test"]++
		outcome = "test"
	case n.OriginalTransactionID != "":
		lines, err := oh.AppleLines(c, n.OriginalTransactionID)
		if err != nil {
			o, final := outcomeOf(err)
			if !final {
				return err
			}
			outcome = o
			break
		}
		for _, l := range lines {
			o, err := apply(l, nil, t)
			if err != nil {
				return err
			}
			outcome = o
		}
	}
	kind := n.Type
	if n.Subtype != "" {
		kind += "/" + n.Subtype
	}
	return record(eventID, "apple", kind, n.OriginalTransactionID, outcome)
}

// dueRefresh reads again every line of one store the feeds may have missed. One
// pass per store: a store that does not answer stops its own lines, never the
// other store's.
func dueRefresh(source string, apple oh.AppleConfig, g *oh.GoogleConfig, t tally) error {
	now := oh.NowMillis()
	var due []struct {
		Source  string `json:"source"`
		StoreID string `json:"store_id"`
	}
	if err := oh.DBQueryV2(`SELECT source, store_id FROM subscriptions
		 WHERE store_id IS NOT NULL AND source = ?
		   AND (COALESCE(last_verified_at, 0) < ?
		        OR (`+oh.SubscriptionGrantsSQL+` AND access_until < datetime('now', '+1 day')))
		   AND COALESCE(last_verified_at, 0) < ?
		 ORDER BY last_verified_at LIMIT ?`,
		[]interface{}{source, now - dayMs, now - 10*60*1000, dueLines}, &due); err != nil {
		return err
	}
	for _, d := range due {
		if !inBudget() {
			break
		}
		var lines []oh.StoreLine
		var err error
		switch d.Source {
		case oh.SourceApple:
			lines, err = oh.AppleLines(apple, d.StoreID)
		case oh.SourceGoogle:
			var l oh.StoreLine
			l, err = oh.GoogleLineOf(*g, d.StoreID)
			lines = []oh.StoreLine{l}
		default:
			return errors.New("due line of source " + d.Source + " asked of the " + source + " pass")
		}
		if err != nil {
			if _, final := outcomeOf(err); final {
				oh.LogInfo("store-sync: due line " + oh.RedactID(d.StoreID) + " is no longer the store's to read")
				continue
			}
			return err
		}
		t["due"]++
		for _, l := range lines {
			if _, err := apply(l, g, t); err != nil {
				if _, final := outcomeOf(err); final {
					continue
				}
				return err
			}
		}
	}
	return nil
}

func prune(t tally) error {
	now := oh.NowMillis()
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(`DELETE FROM store_purchase_intents WHERE created_at < ?`, now-intentKeepMs),
		oh.Exec(`DELETE FROM store_events WHERE received_at < ?`, now-eventKeepMs),
	})
	if err != nil {
		return err
	}
	t["pruned_refs"] = int(res.At(0).RowsAffected)
	t["pruned_events"] = int(res.At(1).RowsAffected)
	return nil
}

// ---- the owner's setup checks (actions) ----

func probe() {
	out := map[string]interface{}{}
	if c, ok := oh.AppleConfigured(); !ok {
		out["apple"] = map[string]interface{}{"configured": false}
	} else {
		now := oh.NowMillis()
		_, _, err := oh.AppleHistoryPage(c, oh.AppleHostOf(c.Environments()[0]), now-60*60*1000, now, "")
		res := probeResult(err)
		res["environment"] = c.Environments()[0]
		if ce, isCall := err.(*oh.StoreCallError); isCall && ce.Status == 401 && c.Environment == oh.AppleEnvProduction {
			// Production's 401 alone cannot say a bad key from an app not
			// released yet; the sandbox's answer to the same key can.
			_, _, sErr := oh.AppleHistoryPage(c, oh.AppleSandboxHost, now-60*60*1000, now, "")
			res["sandbox"] = probeResult(sErr)
			res["production_unreleased"] = oh.AppleProductionUnreleased(err, sErr)
		}
		out["apple"] = res
	}
	if c, ok, err := oh.GoogleConfigured(); err != nil {
		out["google"] = map[string]interface{}{"configured": false, "error": err.Error()}
	} else if !ok {
		out["google"] = map[string]interface{}{"configured": false}
	} else {
		_, _, vErr := oh.GoogleVoidedPage(c, oh.NowMillis()-dayMs, "")
		_, pErr := oh.GooglePullRTDN(c, 1)
		out["google"] = map[string]interface{}{"publisher": probeResult(vErr), "pubsub": probeResult(pErr)}
	}
	oh.AckOk(out)
}

// probeResult names what a failed call was refused with — the status, the
// store's code and its message (cleaned, StoreCallError), never a body, a key or
// a token.
func probeResult(err error) map[string]interface{} {
	if err == nil {
		return map[string]interface{}{"ok": true}
	}
	if ce, ok := err.(*oh.StoreCallError); ok {
		r := map[string]interface{}{"ok": false, "status": ce.Status, "code": ce.Code}
		if ce.Message != "" {
			r["message"] = ce.Message
		}
		return r
	}
	return map[string]interface{}{"ok": false, "error": err.Error()}
}

func appleConfigOrAck() (oh.AppleConfig, bool) {
	c, ok := oh.AppleConfigured()
	if !ok {
		oh.AckReason("NAMESPACE_MISCONFIGURED", "store_apple_unconfigured", true, nil)
	}
	return c, ok
}

func environmentOf(env string) (string, bool) {
	switch env {
	case "", "sandbox":
		return "sandbox", true
	case "production":
		return "production", true
	}
	oh.AckReason("VALIDATION_FAILED", "unknown_environment", false, nil)
	return "", false
}

func appleTestNotification(env string) {
	env, ok := environmentOf(env)
	if !ok {
		return
	}
	c, ok := appleConfigOrAck()
	if !ok {
		return
	}
	token, err := oh.AppleRequestTestNotification(c, oh.AppleHostOf(env))
	if err != nil {
		oh.AckOk(map[string]interface{}{"environment": env, "requested": probeResult(err)})
		return
	}
	oh.AckOk(map[string]interface{}{"environment": env, "requested": map[string]interface{}{"ok": true},
		"test_notification_token": token})
}

func appleHistoryProbe(env string) {
	env, ok := environmentOf(env)
	if !ok {
		return
	}
	c, ok := appleConfigOrAck()
	if !ok {
		return
	}
	now := oh.NowMillis()
	notes, _, err := oh.AppleHistoryPage(c, oh.AppleHostOf(env), now-2*60*60*1000, now, "")
	if err != nil {
		oh.AckOk(map[string]interface{}{"environment": env, "history": probeResult(err)})
		return
	}
	byType := map[string]int{}
	for _, n := range notes {
		byType[n.Type]++
	}
	oh.AckOk(map[string]interface{}{"environment": env, "history": map[string]interface{}{"ok": true},
		"notifications": len(notes), "by_type": byType, "test_listed": byType["TEST"] > 0})
}
