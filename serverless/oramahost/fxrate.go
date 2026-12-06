package oramahost

// Server-side USD->EUR rate. The wallet shows euros only
// when it knows what a euro is worth, and it used to ask CoinGecko for that
// from every device through the shared ANyONe exit IP, whose keyless quota a
// shared IP cannot stay inside (permanent 429). The rate is now resolved here,
// once per window for the whole namespace, from the ECB daily reference rates
// (keyless, serves datacenter IPs). Display only: nothing is priced from it.

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
)

const ecbDailyURL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"

// fxRateCacheKey holds the one entry; the rate is not per user or per mint.
const fxRateCacheKey = "fx:usd-eur"

// fxRateCacheTTLSeconds: the ECB publishes once per working day (~16:00 CET),
// so six hours hits upstream about four times a day per namespace and never
// serves a figure more than six hours behind the last publication.
const fxRateCacheTTLSeconds = 6 * 60 * 60

// EurRate is the answer: how many euros one US dollar is worth, the ECB
// reference date it was published for, and when this namespace fetched it
// (unix seconds). The client judges staleness by fetched_at.
type EurRate struct {
	UsdToEur  float64 `json:"usd_to_eur"`
	EcbDate   string  `json:"ecb_date"`
	FetchedAt int64   `json:"fetched_at"`
}

// cachedEurRate carries its own expiry for the reason cachedPrice does: the host drops the TTL handed to cache_set.
type cachedEurRate struct {
	EurRate
	ExpiresAtUnix int64 `json:"exp"`
}

// Fx error codes: two different faults are two different codes.
const (
	// FxUpstreamNoAnswer: the request never got an HTTP answer (transport).
	FxUpstreamNoAnswer = "UPSTREAM_NO_ANSWER"
	// FxUpstreamRateLimited: the upstream answered 429.
	FxUpstreamRateLimited = "UPSTREAM_RATE_LIMITED"
	// FxUpstreamStatus: the upstream answered any other non-2xx.
	FxUpstreamStatus = "UPSTREAM_STATUS"
	// FxUpstreamBadShape: 2xx, but the body is not the ECB daily document.
	FxUpstreamBadShape = "UPSTREAM_BAD_SHAPE"
)

// FxError names why no rate could be produced.
type FxError struct {
	Code    string
	Message string
}

func (e *FxError) Error() string { return e.Code + ": " + e.Message }

// Retryable: only a body that is not the ECB document is a fault retrying
// cannot cure.
func (e *FxError) Retryable() bool { return e.Code != FxUpstreamBadShape }

// FetchUsdToEur returns the cached rate inside its window, else fetches the
// ECB daily file, logging any failure with its status.
func FetchUsdToEur() (EurRate, *FxError) {
	nowUnix := NowMillis() / 1000
	if cached := CacheGet(fxRateCacheKey); cached != "" {
		var c cachedEurRate
		if json.Unmarshal([]byte(cached), &c) == nil &&
			c.UsdToEur > 0 &&
			c.ExpiresAtUnix > nowUnix &&
			c.ExpiresAtUnix <= nowUnix+fxRateCacheTTLSeconds+maxCacheClockSkewSeconds {
			return c.EurRate, nil
		}
	}

	resp := HTTPFetch("GET", ecbDailyURL, map[string]string{"Accept": "application/xml"}, "")
	rate, err := parseEcbDaily(resp)
	if err != nil {
		LogError("fx-rate: " + err.Error())
		return EurRate{}, err
	}
	rate.FetchedAt = nowUnix
	entry := cachedEurRate{EurRate: rate, ExpiresAtUnix: nowUnix + fxRateCacheTTLSeconds}
	if b, merr := json.Marshal(entry); merr == nil {
		CacheSet(fxRateCacheKey, string(b), fxRateCacheTTLSeconds)
	}
	return rate, nil
}

// upstreamStatusError judges one upstream answer's transport and status before
// anyone reads its body (a 429's body is not data): nil when the answer is a
// readable 2xx. `source` names the upstream in the message.
func upstreamStatusError(source string, resp HTTPResponse) *FxError {
	switch {
	case resp.Status == 0:
		return &FxError{FxUpstreamNoAnswer, source + " request got no HTTP answer" + errSuffix(resp.Error)}
	case resp.Status == 429:
		return &FxError{FxUpstreamRateLimited, source + " answered 429 (rate limited)"}
	case resp.Status < 200 || resp.Status >= 300:
		return &FxError{FxUpstreamStatus, source + " answered " + strconv.Itoa(resp.Status)}
	case resp.Error != "":
		return &FxError{FxUpstreamNoAnswer, source + " answered " + strconv.Itoa(resp.Status) + " but its body could not be read" + errSuffix(resp.Error)}
	}
	return nil
}

// parseEcbDaily judges one upstream answer: status first, then the document.
// FetchedAt is left for the caller.
func parseEcbDaily(resp HTTPResponse) (EurRate, *FxError) {
	if err := upstreamStatusError("ECB", resp); err != nil {
		return EurRate{}, err
	}
	return parseEcbBody(resp.Body)
}

func errSuffix(s string) string {
	if s == "" {
		return ""
	}
	return ": " + s
}

func badShape(why string) (EurRate, *FxError) {
	return EurRate{}, &FxError{FxUpstreamBadShape, "ECB body is not the daily reference document: " + why}
}

// parseEcbBody reads the one document shape:
//
//	<Cube><Cube time='2026-11-04'><Cube currency='USD' rate='1.1568'/> ...
//
// A hand scan, not encoding/xml: that package leans on reflection, which
// TinyGo only partly has. Strict: exactly one dated Cube and exactly
// one USD rate inside it; anything else is a named error, never a default.
func parseEcbBody(body string) (EurRate, *FxError) {
	date := ""
	usdPerEur := 0.0
	haveUSD := false
	rest := body
	for {
		i := strings.Index(rest, "<Cube")
		if i < 0 {
			break
		}
		rest = rest[i+len("<Cube"):]
		if rest == "" || (rest[0] != ' ' && rest[0] != '\t' && rest[0] != '\n' && rest[0] != '\r' && rest[0] != '/' && rest[0] != '>') {
			continue // <CubeSomethingElse
		}
		end := strings.Index(rest, ">")
		if end < 0 {
			return badShape("unterminated Cube tag")
		}
		attrs, ok := parseXMLAttrs(strings.TrimSuffix(rest[:end], "/"))
		if !ok {
			return badShape("malformed Cube attributes")
		}
		rest = rest[end+1:]
		if t, has := attrs["time"]; has {
			if date != "" {
				return badShape("more than one dated Cube")
			}
			if !isISODate(t) {
				return badShape("Cube time is not a date")
			}
			date = t
		}
		if cur, has := attrs["currency"]; has && cur == "USD" {
			if date == "" {
				return badShape("USD rate outside a dated Cube")
			}
			if haveUSD {
				return badShape("more than one USD rate")
			}
			r, perr := strconv.ParseFloat(attrs["rate"], 64)
			if perr != nil || math.IsNaN(r) || math.IsInf(r, 0) || r <= 0 {
				return badShape("USD rate is not a positive number")
			}
			usdPerEur = r
			haveUSD = true
		}
	}
	if date == "" {
		return badShape("no dated Cube")
	}
	if !haveUSD {
		return badShape("no USD rate")
	}
	// The ECB quotes USD per 1 EUR; euros per dollar is the inverse.
	return EurRate{UsdToEur: 1 / usdPerEur, EcbDate: date}, nil
}

// parseXMLAttrs reads name='value' / name="value" pairs. ok is false for
// anything else (an unquoted value, a missing quote, a bare name).
func parseXMLAttrs(s string) (map[string]string, bool) {
	out := map[string]string{}
	s = strings.TrimSpace(s)
	for s != "" {
		eq := strings.Index(s, "=")
		if eq <= 0 {
			return nil, false
		}
		name := strings.TrimSpace(s[:eq])
		s = strings.TrimLeft(s[eq+1:], " \t\r\n")
		if s == "" || (s[0] != '\'' && s[0] != '"') {
			return nil, false
		}
		q := s[0]
		closeAt := strings.IndexByte(s[1:], q)
		if closeAt < 0 {
			return nil, false
		}
		out[name] = s[1 : 1+closeAt]
		s = strings.TrimSpace(s[closeAt+2:])
	}
	return out, true
}

func isISODate(s string) bool {
	if len(s) != 10 || s[4] != '-' || s[7] != '-' {
		return false
	}
	for i, c := range s {
		if i == 4 || i == 7 {
			continue
		}
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}
