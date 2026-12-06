package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

// GOOGLE: THE PLAY DEVELOPER API AND THE RTDN SUBSCRIPTION, ASKED BY THE SERVER.
//
// The namespace's service account (secret GOOGLE_PLAY_SERVICE_ACCOUNT_JSON, the
// key file as Google gave it) signs an RS256 assertion traded for an access
// token at Google's token endpoint; GOOGLE_PLAY_PACKAGE names the app
// (`<app id>.dev` on the development namespace); GOOGLE_RTDN_SUBSCRIPTION is the Pub/Sub pull
// subscription the Play real-time notifications reach
// (`projects/<p>/subscriptions/<s>`). The token is a purchase's unique key, never
// the order id.

const (
	googlePublisherBase = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/"
	googlePubSubBase    = "https://pubsub.googleapis.com/v1/"
	googleScopes        = "https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/pubsub"
)

// GoogleConfig is the namespace's Google credentials and app.
type GoogleConfig struct {
	Package, RTDNSubscription string
	ClientEmail, PrivateKey   string
	TokenURI                  string
}

// GoogleConfigured reads the three Google secrets; ok=false when any is unset.
// A service account JSON that is not one is an error (said by name, never
// shown).
func GoogleConfigured() (GoogleConfig, bool, error) {
	c := GoogleConfig{
		Package:          GetSecret("GOOGLE_PLAY_PACKAGE"),
		RTDNSubscription: GetSecret("GOOGLE_RTDN_SUBSCRIPTION"),
	}
	raw := GetSecret("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON")
	if c.Package == "" || c.RTDNSubscription == "" || raw == "" {
		return c, false, nil
	}
	var sa struct {
		Type        string `json:"type"`
		ClientEmail string `json:"client_email"`
		PrivateKey  string `json:"private_key"`
		TokenURI    string `json:"token_uri"`
	}
	if err := json.Unmarshal([]byte(raw), &sa); err != nil || sa.Type != "service_account" ||
		sa.ClientEmail == "" || sa.PrivateKey == "" {
		return c, false, fmt.Errorf("%w: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not a service account key file", errStoreSecrets)
	}
	if !strings.HasPrefix(c.RTDNSubscription, "projects/") || !strings.Contains(c.RTDNSubscription, "/subscriptions/") {
		return c, false, fmt.Errorf("%w: GOOGLE_RTDN_SUBSCRIPTION is not projects/<project>/subscriptions/<name>", errStoreSecrets)
	}
	c.ClientEmail, c.PrivateKey, c.TokenURI = sa.ClientEmail, sa.PrivateKey, sa.TokenURI
	if c.TokenURI == "" {
		c.TokenURI = "https://oauth2.googleapis.com/token"
	}
	return c, true, nil
}

// googleAccessToken: one token a run (an invocation is one process).
var googleAccessToken string

func (c GoogleConfig) accessToken() (string, error) {
	if googleAccessToken != "" {
		return googleAccessToken, nil
	}
	key, err := ParseRS256Key(c.PrivateKey)
	if err != nil {
		return "", err
	}
	now := NowMillis() / 1000
	assertion, err := SignRS256(key, "", map[string]interface{}{
		"iss": c.ClientEmail, "scope": googleScopes, "aud": c.TokenURI,
		"iat": now, "exp": now + 3600,
	})
	if err != nil {
		return "", err
	}
	form := "grant_type=" + url.QueryEscape("urn:ietf:params:oauth:grant-type:jwt-bearer") +
		"&assertion=" + url.QueryEscape(assertion)
	resp := HTTPFetch("POST", c.TokenURI, map[string]string{"Content-Type": "application/x-www-form-urlencoded"}, form)
	if resp.Status != 200 || resp.Error != "" {
		e := storeCallError("google", resp)
		if resp.Status == 400 {
			// invalid_grant: the key or the account is refused.
			e.Unauthorized = true
		}
		return "", e
	}
	var ans struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal([]byte(resp.Body), &ans); err != nil || ans.AccessToken == "" {
		return "", fmt.Errorf("%w: no access token", ErrStoreMalformed)
	}
	googleAccessToken = ans.AccessToken
	return googleAccessToken, nil
}

func (c GoogleConfig) call(method, fullURL, body string) (string, error) {
	tok, err := c.accessToken()
	if err != nil {
		return "", err
	}
	headers := map[string]string{"Authorization": "Bearer " + tok}
	if body != "" {
		headers["Content-Type"] = "application/json"
	}
	resp := HTTPFetch(method, fullURL, headers, body)
	if resp.Status >= 200 && resp.Status < 300 && resp.Error == "" {
		return resp.Body, nil
	}
	return "", storeCallError("google", resp)
}

// ValidGooglePurchaseToken: a Play purchase token is URL-safe text.
func ValidGooglePurchaseToken(t string) bool {
	if len(t) < 10 || len(t) > 512 {
		return false
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// GoogleLineOf asks Play for the subscription purchase `token`
// (purchases.subscriptionsv2.get) and maps it. ErrStoreNotFound for a token
// Play does not know (404, or the 400/410 of a token that is no purchase of
// this app).
func GoogleLineOf(c GoogleConfig, token string) (StoreLine, error) {
	// The access token first, apart: its own refusal (a 400 invalid_grant) is
	// the namespace's credentials, never "no such purchase".
	if _, err := c.accessToken(); err != nil {
		return StoreLine{}, err
	}
	body, err := c.call("GET", googlePublisherBase+url.PathEscape(c.Package)+
		"/purchases/subscriptionsv2/tokens/"+url.PathEscape(token), "")
	if ce, ok := err.(*StoreCallError); ok && (ce.Status == 404 || ce.Status == 410 || ce.Status == 400) {
		return StoreLine{}, ErrStoreNotFound
	}
	if err != nil {
		return StoreLine{}, err
	}
	var sub GoogleSubscription
	if err := json.Unmarshal([]byte(body), &sub); err != nil {
		return StoreLine{}, fmt.Errorf("%w: subscriptionsv2 not JSON", ErrStoreMalformed)
	}
	return GoogleLine(token, sub, NowMillis())
}

// GoogleAcknowledge acknowledges a purchase (`productID` is the line's
// `<subscription>:<base plan>`). Done by the server, after the line is
// committed: Play refunds a purchase not acknowledged within three days.
func GoogleAcknowledge(c GoogleConfig, productID, token string) error {
	sub := productID
	if i := strings.Index(productID, ":"); i >= 0 {
		sub = productID[:i]
	}
	_, err := c.call("POST", googlePublisherBase+url.PathEscape(c.Package)+
		"/purchases/subscriptions/"+url.PathEscape(sub)+"/tokens/"+url.PathEscape(token)+":acknowledge", "{}")
	return err
}

// GoogleVoidedPurchase is one refunded or charged-back purchase.
type GoogleVoidedPurchase struct {
	PurchaseToken string `json:"purchaseToken"`
	OrderID       string `json:"orderId"`
	VoidedTimeMs  int64
	VoidedReason  int `json:"voidedReason"`
}

// GoogleVoidedPage lists the purchases voided since `startMs`
// (purchases.voidedpurchases.list, subscriptions included: type=1).
func GoogleVoidedPage(c GoogleConfig, startMs int64, pageToken string) ([]GoogleVoidedPurchase, string, error) {
	q := "?type=1&startTime=" + strconv.FormatInt(startMs, 10)
	if pageToken != "" {
		q += "&token=" + url.QueryEscape(pageToken)
	}
	body, err := c.call("GET", googlePublisherBase+url.PathEscape(c.Package)+"/purchases/voidedpurchases"+q, "")
	if err != nil {
		return nil, "", err
	}
	var ans struct {
		Voided []struct {
			PurchaseToken    string `json:"purchaseToken"`
			OrderID          string `json:"orderId"`
			VoidedTimeMillis string `json:"voidedTimeMillis"`
			VoidedReason     int    `json:"voidedReason"`
		} `json:"voidedPurchases"`
		TokenPagination struct {
			NextPageToken string `json:"nextPageToken"`
		} `json:"tokenPagination"`
	}
	if err := json.Unmarshal([]byte(body), &ans); err != nil {
		return nil, "", fmt.Errorf("%w: voided purchases not JSON", ErrStoreMalformed)
	}
	out := make([]GoogleVoidedPurchase, 0, len(ans.Voided))
	for _, v := range ans.Voided {
		ms, err := strconv.ParseInt(v.VoidedTimeMillis, 10, 64)
		if err != nil || v.PurchaseToken == "" {
			return nil, "", fmt.Errorf("%w: a voided purchase without its token or time", ErrStoreMalformed)
		}
		out = append(out, GoogleVoidedPurchase{PurchaseToken: v.PurchaseToken, OrderID: v.OrderID,
			VoidedTimeMs: ms, VoidedReason: v.VoidedReason})
	}
	return out, ans.TokenPagination.NextPageToken, nil
}

// RTDNMessage is one Play real-time developer notification pulled from
// Pub/Sub: only "look again" — its token, or a voided purchase, or
// a test.
type RTDNMessage struct {
	AckID, MessageID string
	PackageName      string
	PurchaseToken    string
	Voided           bool
	Test             bool
	NotificationType int
}

// GooglePullRTDN pulls at most `max` messages from the RTDN subscription.
// Acknowledge each with GoogleAckRTDN only after what it led to is committed.
func GooglePullRTDN(c GoogleConfig, max int) ([]RTDNMessage, error) {
	reqBody := fmt.Sprintf(`{"maxMessages":%d}`, max)
	body, err := c.call("POST", googlePubSubBase+c.RTDNSubscription+":pull", reqBody)
	if err != nil {
		return nil, err
	}
	var ans struct {
		Received []struct {
			AckID   string `json:"ackId"`
			Message struct {
				Data      string `json:"data"`
				MessageID string `json:"messageId"`
			} `json:"message"`
		} `json:"receivedMessages"`
	}
	if err := json.Unmarshal([]byte(body), &ans); err != nil {
		return nil, fmt.Errorf("%w: pull answer not JSON", ErrStoreMalformed)
	}
	out := make([]RTDNMessage, 0, len(ans.Received))
	for _, r := range ans.Received {
		raw, err := base64.StdEncoding.DecodeString(r.Message.Data)
		if err != nil {
			return nil, fmt.Errorf("%w: an RTDN message that is not base64", ErrStoreMalformed)
		}
		var n struct {
			PackageName              string `json:"packageName"`
			SubscriptionNotification *struct {
				NotificationType int    `json:"notificationType"`
				PurchaseToken    string `json:"purchaseToken"`
			} `json:"subscriptionNotification"`
			VoidedPurchaseNotification *struct {
				PurchaseToken string `json:"purchaseToken"`
			} `json:"voidedPurchaseNotification"`
			TestNotification *struct{} `json:"testNotification"`
		}
		if err := json.Unmarshal(raw, &n); err != nil {
			return nil, fmt.Errorf("%w: an RTDN message that is not JSON", ErrStoreMalformed)
		}
		m := RTDNMessage{AckID: r.AckID, MessageID: r.Message.MessageID, PackageName: n.PackageName}
		switch {
		case n.SubscriptionNotification != nil:
			m.PurchaseToken, m.NotificationType = n.SubscriptionNotification.PurchaseToken, n.SubscriptionNotification.NotificationType
		case n.VoidedPurchaseNotification != nil:
			m.PurchaseToken, m.Voided = n.VoidedPurchaseNotification.PurchaseToken, true
		case n.TestNotification != nil:
			m.Test = true
		}
		out = append(out, m)
	}
	return out, nil
}

// GoogleAckRTDN acknowledges pulled messages.
func GoogleAckRTDN(c GoogleConfig, ackIDs []string) error {
	if len(ackIDs) == 0 {
		return nil
	}
	b, _ := json.Marshal(map[string][]string{"ackIds": ackIDs})
	_, err := c.call("POST", googlePubSubBase+c.RTDNSubscription+":acknowledge", string(b))
	return err
}
