package oramahost

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

// APPLE: THE APP STORE SERVER API, ASKED BY THE SERVER.
//
// The namespace's In-App Purchase key (secrets APPLE_IAP_KEY_P8, _KEY_ID,
// APPLE_IAP_ISSUER_ID) signs a short JWT for each run; APPLE_BUNDLE_ID names the
// app (`<app id>.dev` on the development namespace), whose products are `<bundle>.<tier>.<period>`
// (entitlement.go AppleProduct).
//
// A transaction is looked for in the environments APPLE_ENVIRONMENT names
// (AppleConfig.Environments): a released app's in production, then in the
// sandbox, where App Review and TestFlight buy against it; the development app's
// in the sandbox alone, for it has no production record at Apple. Each line
// records which environment it is. A production app Apple has not released yet
// is refused by production (401) and read in the sandbox
// (AppleProductionUnreleased).

// Apple's API hosts.
const (
	AppleProductionHost = "https://api.storekit.itunes.apple.com"
	AppleSandboxHost    = "https://api.storekit-sandbox.itunes.apple.com"
)

// AppleConfig is the namespace's Apple credentials and app.
type AppleConfig struct {
	IssuerID, KeyID, KeyP8, BundleID string
	// Environment is where the namespace's app lives at Apple (secret
	// APPLE_ENVIRONMENT): "production" for an app that is or will be released,
	// "sandbox" for one that never will be (the development app). It is said,
	// never found out from production's answer alone: Apple answers a production
	// request for an app it holds no production record of with a 401, the answer
	// it also gives a bad key, so trying production first turned every sandbox
	// purchase of the development app into a refusal and stopped store-sync
	// before it read the sandbox.
	//
	// A production app before its release day gets the same 401 (seen once:
	// one JWT, production 401, sandbox 400 "Invalid transaction id"), and every
	// TestFlight and App Review purchase failed with BUY-004 until the secret was
	// set to sandbox by hand, to be flipped back on release day. So with
	// "production" a production 401 is not final: the sandbox is asked with the
	// same key and tells the two 401s apart. The sandbox taking the key means the
	// app is not released yet, and the sandbox's answer stands; the sandbox
	// refusing it too means the key is bad (AppleProductionUnreleased).
	// "sandbox" never asks production.
	Environment string
}

// The two values APPLE_ENVIRONMENT may hold.
const (
	AppleEnvProduction = "production"
	AppleEnvSandbox    = "sandbox"
)

// AppleConfigured reads the five Apple secrets; ok=false when any is unset or
// APPLE_ENVIRONMENT is neither value (the namespace is not configured for
// Apple: NAMESPACE_MISCONFIGURED). A value that is set and wrong is logged by
// name; an unset one is the plain "not configured".
func AppleConfigured() (AppleConfig, bool) {
	c := AppleConfig{
		IssuerID:    GetSecret("APPLE_IAP_ISSUER_ID"),
		KeyID:       GetSecret("APPLE_IAP_KEY_ID"),
		KeyP8:       GetSecret("APPLE_IAP_KEY_P8"),
		BundleID:    GetSecret("APPLE_BUNDLE_ID"),
		Environment: GetSecret("APPLE_ENVIRONMENT"),
	}
	if c.Environment != "" && c.Environment != AppleEnvProduction && c.Environment != AppleEnvSandbox {
		LogError("apple: APPLE_ENVIRONMENT is neither production nor sandbox")
		return c, false
	}
	return c, c.IssuerID != "" && c.KeyID != "" && c.KeyP8 != "" && c.BundleID != "" && c.Environment != ""
}

// Environments are where this namespace's purchases can be, in the order they
// are asked: a released app's in production, then the sandbox (App Review and
// TestFlight buy there against the production app); an app that is never
// released, in the sandbox alone.
func (c AppleConfig) Environments() []string {
	if c.Environment == AppleEnvProduction {
		return []string{AppleEnvProduction, AppleEnvSandbox}
	}
	return []string{AppleEnvSandbox}
}

// AppleHostOf is the API host of one environment.
func AppleHostOf(env string) string {
	if env == AppleEnvProduction {
		return AppleProductionHost
	}
	return AppleSandboxHost
}

// StoreCallError is an authority that did not answer what was asked: no answer,
// a 429 or 5xx (Retryable, with RetryAfter seconds when said), a refusal of
// the server's credentials (Unauthorized: the namespace is misconfigured).
//
// Message is the store's own sentence for the refusal (Google error.message,
// Apple errorMessage), cleaned by storeMessage. The code alone could not say
// which argument a 400 INVALID_ARGUMENT refused: store-sync logged that line
// every five minutes on devnet and nothing in it named the parameter.
type StoreCallError struct {
	Store        string
	Status       int
	Code         string
	Message      string
	Retryable    bool
	Unauthorized bool
	RetryAfter   int
}

func (e *StoreCallError) Error() string {
	s := fmt.Sprintf("%s answered %d %s", e.Store, e.Status, e.Code)
	if e.Message != "" {
		s += ": " + e.Message
	}
	return s
}

// storeMessageMax bounds the store's sentence: it names a parameter or a
// reason, and a log line is no place for a page.
const storeMessageMax = 200

// storeTokenRun: a run of token characters this long is no word of a sentence.
// The stores' messages are English words, parameter names and short ids (an
// Apple transaction id is at most 19 digits); what could be echoed back that
// must never be logged is long — an access token (ya29.… or a JWT), a Play
// purchase token (well over 100 characters), a line of a PEM key (64). Any such
// run is cut out before the message is kept, whatever the store chose to echo.
const storeTokenRun = 20

func tokenChar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
		c == '.' || c == '-' || c == '_' || c == '+' || c == '/' || c == '=' || c == '~'
}

// storeMessage is the store's message as it may be logged: control characters
// made spaces, every token-like run replaced by [redacted], at most
// storeMessageMax bytes (cut on a character boundary, marked).
func storeMessage(m string) string {
	var b strings.Builder
	for i := 0; i < len(m); {
		if tokenChar(m[i]) {
			j := i
			for j < len(m) && tokenChar(m[j]) {
				j++
			}
			if j-i >= storeTokenRun {
				b.WriteString("[redacted]")
			} else {
				b.WriteString(m[i:j])
			}
			i = j
			continue
		}
		c := m[i]
		if c < 0x20 || c == 0x7f {
			b.WriteByte(' ')
		} else {
			b.WriteByte(c)
		}
		i++
	}
	out := strings.TrimSpace(b.String())
	if len(out) > storeMessageMax {
		cut := storeMessageMax
		for cut > 0 && out[cut]&0xC0 == 0x80 {
			cut--
		}
		out = out[:cut] + "…"
	}
	return out
}

// appleToken is the JWT for one run (Apple allows up to 60 minutes; 20 is
// asked).
func (c AppleConfig) token(nowMs int64) (string, error) {
	key, err := ParseES256Key(c.KeyP8)
	if err != nil {
		return "", err
	}
	now := nowMs / 1000
	return SignES256(key, c.KeyID, map[string]interface{}{
		"iss": c.IssuerID, "iat": now, "exp": now + 20*60,
		"aud": "appstoreconnect-v1", "bid": c.BundleID,
	})
}

// appleCall makes one authenticated request; a non-2xx answer is a
// *StoreCallError carrying Apple's errorCode.
func (c AppleConfig) call(method, host, path, body string) (string, error) {
	tok, err := c.token(NowMillis())
	if err != nil {
		return "", err
	}
	headers := map[string]string{"Authorization": "Bearer " + tok}
	if body != "" {
		headers["Content-Type"] = "application/json"
	}
	resp := HTTPFetch(method, host+path, headers, body)
	if resp.Status >= 200 && resp.Status < 300 && resp.Error == "" {
		return resp.Body, nil
	}
	return "", storeCallError("apple", resp)
}

// storeCallError classifies a failed authority call. The body's own code and
// message are kept (Apple errorCode and errorMessage, Google error.status and
// error.message), the message only through storeMessage; the body itself never
// goes further (it may echo what was asked).
func storeCallError(store string, resp HTTPResponse) *StoreCallError {
	e := &StoreCallError{Store: store, Status: resp.Status}
	var apple struct {
		ErrorCode    int    `json:"errorCode"`
		ErrorMessage string `json:"errorMessage"`
	}
	var google struct {
		Error struct {
			Status  string `json:"status"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(resp.Body), &apple) == nil && apple.ErrorCode != 0 {
		e.Code = strconv.Itoa(apple.ErrorCode)
		e.Message = storeMessage(apple.ErrorMessage)
	} else if json.Unmarshal([]byte(resp.Body), &google) == nil && (google.Error.Status != "" || google.Error.Message != "") {
		e.Code = google.Error.Status
		e.Message = storeMessage(google.Error.Message)
	}
	switch {
	case resp.Status == 0 || resp.Status >= 500:
		e.Retryable = true
	case resp.Status == 429:
		e.Retryable = true
		if vals := resp.Headers["Retry-After"]; len(vals) > 0 {
			e.RetryAfter, _ = strconv.Atoi(vals[0])
		}
	case resp.Status == 401 || resp.Status == 403:
		e.Unauthorized = true
	}
	return e
}

// appleRefused: Apple refused the key (401). A 403 is another answer and never
// sends a request on to the sandbox.
func appleRefused(err error) bool {
	ce, ok := err.(*StoreCallError)
	return ok && ce.Status == 401
}

// AppleProductionUnreleased reports whether production's error is the 401 of
// an app Apple has not released yet rather than of a bad key: production
// refused the key and the sandbox, asked with the same key, took it
// (AppleConfig.Environment). Taking it is any answer that is not a refusal: the
// purchase found or not, an id Apple calls invalid, an answer the server could
// not read. A sandbox that did not answer (nothing, 429, 5xx) or refused too
// tells nothing, and production's 401 stands.
func AppleProductionUnreleased(productionErr, sandboxErr error) bool {
	if !appleRefused(productionErr) {
		return false
	}
	if sandboxErr == nil || errors.Is(sandboxErr, ErrStoreNotFound) || errors.Is(sandboxErr, ErrStoreMalformed) ||
		errors.Is(sandboxErr, ErrStoreWrongApp) {
		return true
	}
	ce, ok := sandboxErr.(*StoreCallError)
	return ok && !ce.Retryable && !ce.Unauthorized
}

// appleNotFound: Apple does not know the id in this environment (a 404, or the
// 400 of an id that is no transaction id: 4000006).
// A type assertion, never errors.As: TinyGo's reflect cannot run errors.As, and call returns the *StoreCallError itself.
func appleNotFound(err error) bool {
	ce, ok := err.(*StoreCallError)
	return ok && (ce.Status == 404 || (ce.Status == 400 && ce.Code == "4000006"))
}

// ValidAppleTransactionID: a StoreKit transaction id is decimal digits.
func ValidAppleTransactionID(id string) bool {
	if id == "" || len(id) > 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		if id[i] < '0' || id[i] > '9' {
			return false
		}
	}
	return true
}

type appleStatusesAnswer struct {
	BundleID string `json:"bundleId"`
	Data     []struct {
		LastTransactions []struct {
			OriginalTransactionID string `json:"originalTransactionId"`
			Status                int    `json:"status"`
			SignedTransactionInfo string `json:"signedTransactionInfo"`
			SignedRenewalInfo     string `json:"signedRenewalInfo"`
		} `json:"lastTransactions"`
	} `json:"data"`
}

// AppleLines asks Apple for the subscriptions of the customer who made
// `transactionID` (Get All Subscription Statuses) — in each of the namespace's
// environments in turn, the next only when the one before does not know it —
// and maps each to its line. ErrStoreNotFound when none knows it.
//
// Production's 401 goes on to the sandbox too (an app not released yet,
// AppleConfig.Environment): the sandbox's answer is then the answer, and its
// own 401 is the key refused, as it always was.
func AppleLines(c AppleConfig, transactionID string) ([]StoreLine, error) {
	path := "/inApps/v1/subscriptions/" + url.PathEscape(transactionID)
	var body string
	var err error
	for _, env := range c.Environments() {
		body, err = c.call("GET", AppleHostOf(env), path, "")
		if !appleNotFound(err) && !(env == AppleEnvProduction && appleRefused(err)) {
			break
		}
	}
	if appleNotFound(err) {
		return nil, ErrStoreNotFound
	}
	if err != nil {
		return nil, err
	}
	var ans appleStatusesAnswer
	if err := json.Unmarshal([]byte(body), &ans); err != nil {
		return nil, fmt.Errorf("%w: statuses not JSON", ErrStoreMalformed)
	}
	if ans.BundleID != c.BundleID {
		return nil, ErrStoreWrongApp
	}
	now := NowMillis()
	var lines []StoreLine
	for _, group := range ans.Data {
		for _, last := range group.LastTransactions {
			var tx AppleTransaction
			if err := JWSPayload(last.SignedTransactionInfo, &tx); err != nil {
				return nil, err
			}
			var rn AppleRenewal
			if last.SignedRenewalInfo != "" {
				if err := JWSPayload(last.SignedRenewalInfo, &rn); err != nil {
					return nil, err
				}
			}
			l, err := AppleLine(c.BundleID, last.Status, tx, rn, now)
			if err != nil {
				return nil, err
			}
			lines = append(lines, l)
		}
	}
	if len(lines) == 0 {
		return nil, ErrStoreNotFound
	}
	return lines, nil
}

// AppleNotification is a notification from the history, decoded: what kind,
// its id (the dedup key) and the subscription it is about.
type AppleNotification struct {
	UUID                  string
	Type, Subtype         string
	OriginalTransactionID string
	AppAccountToken       string
	Environment           string
}

// AppleHistoryPage is one page of Get Notification History (`host` is the
// environment's) between start and end (epoch ms), from `pageToken` ("" for
// the first page).
func AppleHistoryPage(c AppleConfig, host string, startMs, endMs int64, pageToken string) (notes []AppleNotification, next string, err error) {
	path := "/inApps/v1/notifications/history"
	if pageToken != "" {
		path += "?paginationToken=" + url.QueryEscape(pageToken)
	}
	reqBody, _ := json.Marshal(map[string]int64{"startDate": startMs, "endDate": endMs})
	body, err := c.call("POST", host, path, string(reqBody))
	if err != nil {
		return nil, "", err
	}
	var ans struct {
		History []struct {
			SignedPayload string `json:"signedPayload"`
		} `json:"notificationHistory"`
		HasMore         bool   `json:"hasMore"`
		PaginationToken string `json:"paginationToken"`
	}
	if err := json.Unmarshal([]byte(body), &ans); err != nil {
		return nil, "", fmt.Errorf("%w: history not JSON", ErrStoreMalformed)
	}
	for _, h := range ans.History {
		var p struct {
			NotificationType string `json:"notificationType"`
			Subtype          string `json:"subtype"`
			NotificationUUID string `json:"notificationUUID"`
			Data             struct {
				BundleID              string `json:"bundleId"`
				Environment           string `json:"environment"`
				SignedTransactionInfo string `json:"signedTransactionInfo"`
			} `json:"data"`
		}
		if err := JWSPayload(h.SignedPayload, &p); err != nil {
			return nil, "", err
		}
		if p.NotificationUUID == "" {
			return nil, "", fmt.Errorf("%w: a notification without its uuid", ErrStoreMalformed)
		}
		n := AppleNotification{UUID: p.NotificationUUID, Type: p.NotificationType, Subtype: p.Subtype,
			Environment: p.Data.Environment}
		if p.Data.SignedTransactionInfo != "" {
			var tx AppleTransaction
			if err := JWSPayload(p.Data.SignedTransactionInfo, &tx); err != nil {
				return nil, "", err
			}
			n.OriginalTransactionID = tx.OriginalTransactionID
			n.AppAccountToken = strings.ToLower(tx.AppAccountToken)
		}
		notes = append(notes, n)
	}
	if ans.HasMore {
		next = ans.PaginationToken
	}
	return notes, next, nil
}

// AppleRequestTestNotification asks Apple to send the app a TEST notification
// in `host`'s environment; it lands in the history (the owner's setup check).
func AppleRequestTestNotification(c AppleConfig, host string) (string, error) {
	body, err := c.call("POST", host, "/inApps/v1/notifications/test", "")
	if err != nil {
		return "", err
	}
	var ans struct {
		Token string `json:"testNotificationToken"`
	}
	if err := json.Unmarshal([]byte(body), &ans); err != nil || ans.Token == "" {
		return "", fmt.Errorf("%w: no test notification token", ErrStoreMalformed)
	}
	return ans.Token, nil
}
