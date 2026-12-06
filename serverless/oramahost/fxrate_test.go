//go:build !wasip1

// The USD->EUR rate. RULE FOR THIS FILE: a rate is produced only
// from the ECB daily document, and every other answer is a NAMED error — a
// 429's body is not a rate, and a junk body is not "USD missing".
package oramahost

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

const ecbGood = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
	<gesmes:subject>Reference rates</gesmes:subject>
	<Cube>
		<Cube time='2026-11-04'>
			<Cube currency='USD' rate='1.2500'/>
			<Cube currency='JPY' rate='180.10'/>
		</Cube>
	</Cube>
</gesmes:Envelope>`

func ok(body string) HTTPResponse { return HTTPResponse{Status: 200, Body: body} }

func scriptEcb(t *testing.T, resp HTTPResponse) {
	t.Helper()
	b, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	Host.HTTPResults = []string{string(b)}
}

func wantCode(t *testing.T, err *FxError, code string) {
	t.Helper()
	if err == nil || err.Code != code {
		t.Fatalf("want error %s, got %v", code, err)
	}
}

func TestParseEcb_goodDocumentGivesTheInverseOfUsdPerEur(t *testing.T) {
	r, err := parseEcbDaily(ok(ecbGood))
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(r.UsdToEur-0.8) > 1e-12 || r.EcbDate != "2026-11-04" {
		t.Fatalf("1/1.25 on 2026-11-04 expected, got %+v", r)
	}
}

func TestParseEcb_acceptsDoubleQuotedAttributes(t *testing.T) {
	body := strings.ReplaceAll(ecbGood, "'", `"`)
	if _, err := parseEcbDaily(ok(body)); err != nil {
		t.Fatal(err)
	}
}

func TestParseEcb_missingUsdIsBadShape(t *testing.T) {
	body := strings.Replace(ecbGood, "<Cube currency='USD' rate='1.2500'/>", "", 1)
	_, err := parseEcbDaily(ok(body))
	wantCode(t, err, FxUpstreamBadShape)
}

func TestParseEcb_junkAndEmptyBodiesAreBadShape(t *testing.T) {
	for _, b := range []string{"", "<html>blocked</html>", `{"rates":{"USD":1.1}}`, "<Cube time='x'><Cube currency='USD' rate='1.2'/>"} {
		_, err := parseEcbDaily(ok(b))
		wantCode(t, err, FxUpstreamBadShape)
	}
}

func TestParseEcb_refusesARateThatIsNotPositive(t *testing.T) {
	for _, r := range []string{"0", "-1.1", "abc", "NaN", "Inf", ""} {
		body := strings.Replace(ecbGood, "1.2500", r, 1)
		_, err := parseEcbDaily(ok(body))
		wantCode(t, err, FxUpstreamBadShape)
	}
}

func TestParseEcb_refusesDuplicateUsdOrDuplicateDate(t *testing.T) {
	dupUSD := strings.Replace(ecbGood, "<Cube currency='JPY'", "<Cube currency='USD' rate='1.3'/><Cube currency='JPY'", 1)
	_, err := parseEcbDaily(ok(dupUSD))
	wantCode(t, err, FxUpstreamBadShape)
	dupDate := strings.Replace(ecbGood, "</Cube>\n\t</Cube>", "</Cube><Cube time='2026-11-03'></Cube>\n\t</Cube>", 1)
	_, err = parseEcbDaily(ok(dupDate))
	wantCode(t, err, FxUpstreamBadShape)
}

func TestParseEcb_statusIsJudgedBeforeTheBody(t *testing.T) {
	// A 429 carrying a perfectly good document is still a 429.
	_, err := parseEcbDaily(HTTPResponse{Status: 429, Body: ecbGood})
	wantCode(t, err, FxUpstreamRateLimited)
	_, err = parseEcbDaily(HTTPResponse{Status: 503, Body: "<html>"})
	wantCode(t, err, FxUpstreamStatus)
	if !strings.Contains(err.Message, "503") {
		t.Fatalf("the status must be named: %s", err.Message)
	}
	_, err = parseEcbDaily(HTTPResponse{})
	wantCode(t, err, FxUpstreamNoAnswer)
	_, err = parseEcbDaily(HTTPResponse{Status: 200, Error: "read: reset"})
	wantCode(t, err, FxUpstreamNoAnswer)
}

func TestFetchUsdToEur_logsAFailedFetchWithItsStatusAndDoesNotCacheIt(t *testing.T) {
	ResetHost()
	scriptEcb(t, HTTPResponse{Status: 429, Body: "slow down"})
	_, err := FetchUsdToEur()
	wantCode(t, err, FxUpstreamRateLimited)
	if len(Host.Logs) != 1 || !strings.Contains(Host.Logs[0], "429") {
		t.Fatalf("the failure must be logged with its status; logs=%v", Host.Logs)
	}
	if Host.CacheSets[fxRateCacheKey] != "" {
		t.Fatal("a failure must not be cached")
	}
}

func TestFetchUsdToEur_cachesForTheWindowAndStampsItsExpiry(t *testing.T) {
	ResetHost()
	scriptEcb(t, ok(ecbGood))
	first, err := FetchUsdToEur()
	if err != nil {
		t.Fatal(err)
	}
	var c cachedEurRate
	if json.Unmarshal([]byte(Host.CacheSets[fxRateCacheKey]), &c) != nil ||
		c.ExpiresAtUnix != NowMillis()/1000+fxRateCacheTTLSeconds {
		t.Fatalf("the entry must state its own expiry: %q", Host.CacheSets[fxRateCacheKey])
	}
	// No second answer is scripted: a second upstream call would fail.
	second, err := FetchUsdToEur()
	if err != nil || second != first || len(Host.HTTPCalls) != 1 {
		t.Fatalf("inside the window the cache answers; %+v %v calls=%d", second, err, len(Host.HTTPCalls))
	}
}

func TestFetchUsdToEur_fetchesAgainOnceTheEntryExpired(t *testing.T) {
	ResetHost()
	stale, _ := json.Marshal(cachedEurRate{
		EurRate:       EurRate{UsdToEur: 0.5, EcbDate: "2026-01-01", FetchedAt: 1},
		ExpiresAtUnix: NowMillis()/1000 - 1,
	})
	Host.CacheSets[fxRateCacheKey] = string(stale)
	scriptEcb(t, ok(ecbGood))
	r, err := FetchUsdToEur()
	if err != nil || math.Abs(r.UsdToEur-0.8) > 1e-12 {
		t.Fatalf("an expired entry must be replaced: %+v %v", r, err)
	}
}

func TestFetchUsdToEur_refusesAnEntryWithNoExpiryOrFromTheFuture(t *testing.T) {
	for _, exp := range []int64{0, NowMillis()/1000 + fxRateCacheTTLSeconds + maxCacheClockSkewSeconds + 3600} {
		ResetHost()
		e, _ := json.Marshal(cachedEurRate{EurRate: EurRate{UsdToEur: 0.5, EcbDate: "x", FetchedAt: 1}, ExpiresAtUnix: exp})
		Host.CacheSets[fxRateCacheKey] = string(e)
		scriptEcb(t, ok(ecbGood))
		r, err := FetchUsdToEur()
		if err != nil || r.UsdToEur == 0.5 {
			t.Fatalf("exp=%d must read as a miss: %+v %v", exp, r, err)
		}
	}
}

func TestPriceAnswerUsable_namesTheFaultInTheLog(t *testing.T) {
	for _, c := range []struct {
		resp HTTPResponse
		want string
	}{
		{HTTPResponse{Status: 429}, "429 (rate limited)"},
		{HTTPResponse{Status: 502}, "502"},
		{HTTPResponse{}, "no HTTP answer"},
		{HTTPResponse{Status: 200}, "empty body"},
	} {
		ResetHost()
		if priceAnswerUsable("jupiter", c.resp) {
			t.Fatalf("%+v must not be usable", c.resp)
		}
		if len(Host.Logs) != 1 || !strings.Contains(Host.Logs[0], c.want) {
			t.Fatalf("want a log naming %q, got %v", c.want, Host.Logs)
		}
	}
	ResetHost()
	if !priceAnswerUsable("jupiter", HTTPResponse{Status: 200, Body: "{}"}) || len(Host.Logs) != 0 {
		t.Fatal("a good answer is usable and silent")
	}
}
