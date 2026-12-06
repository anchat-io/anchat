//go:build !wasip1

// No path serves a vanished account's keys.
package oramahost

import (
	"strings"
	"testing"
)

func TestKeyBundleFor_aVanishedAccountHasNoCredential(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[]`}
	kb, err := KeyBundleFor("user-1", "ios-a", "msg")
	if err != nil || kb.NotPublished != PrekeyNotPublishedCredential {
		t.Fatalf("no credential read, none served: %+v %v", kb, err)
	}
	// MUTATION: the guard dropped — an account vanished before its vanish
	// deleted its credentials is served to every former co-member and contact
	// door, and a sender opens a session nobody will ever read.
	q := Host.Queries[0].Query
	if !strings.Contains(q, "FROM device_credentials WHERE user_id = ? AND device_id = ?") ||
		!strings.Contains(q, "AND NOT EXISTS (SELECT 1 FROM users u") ||
		!strings.Contains(q, "u.user_id = device_credentials.user_id AND u.deleted_at IS NOT NULL") {
		t.Fatalf("the credential read holds the account not vanished: %s", q)
	}
	if Host.Queries[0].Args != `["user-1","ios-a"]` {
		t.Fatalf("the account and the device, once each: %s", Host.Queries[0].Args)
	}
}

// The signed prekey is read with the session suites it advertises (migration 0290), and KeyBundleFor serves them: prekeys-fetch and
// door-keys both answer from here, so both planes carry the field. MUTATION:
// the column dropped from signedPrekeySQL, or the key from ServedKeyBundle.
func TestKeyBundleFor_servesTheAdvertisedSessionSuites(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`[{"suite":1,"ed25519_pub":"e","x25519_pub":"x","mlkem_pub":"m","account_sig":"a","created_at":"c","expires_at":"x2","lapsed":0}]`,
		`[{"spk_id":"s1","spk_seq":2,"accepted_at":"t","suite":1,"session_suites":2,"x25519_spk_pub":"sx","mlkem_spk_pub":"sm","device_sig":"ds","created_at":"sc"}]`,
	}
	kb, err := KeyBundleFor("user-1", "ios-a", "msg")
	if err != nil || kb.NotPublished != "" {
		t.Fatalf("the bundle is served: %+v %v", kb, err)
	}
	if !strings.Contains(Host.Queries[1].Query, "s.session_suites") {
		t.Fatalf("the signed prekey's read selects its session suites: %s", Host.Queries[1].Query)
	}
	if kb.Bundle["session_suites"] != int64(2) || kb.Bundle["spk_suite"] != int64(1) {
		t.Fatalf("the set is served as stored, apart from the suite: %v / %v", kb.Bundle["session_suites"], kb.Bundle["spk_suite"])
	}
}
