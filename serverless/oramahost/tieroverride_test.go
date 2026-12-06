//go:build !wasip1

// The test tier decides the account's tier (tieroverride.go): above
// every entitlement line and the NFT, lower included; with none, the max of the
// lines and the NFT, as before the table existed.
package oramahost

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDecideTier_aTestTierDecides_lowerThanTheLineAndTheNft(t *testing.T) {
	cases := []struct{ nft, line, override, want string }{
		// No test tier: the max of the line and the NFT, as ever.
		{"", "", "", "FREE"},
		{"", "VIP", "", "VIP"},
		{"PREMIUM", "VIP", "", "VIP"},
		{"VIP", "PREMIUM", "", "VIP"},
		// MUTATION: the test tier maxed with the line or the NFT — a FREE switch
		// beside an App Store VIP line stays VIP.
		{"", "VIP", "FREE", "FREE"},
		{"VIP", "VIP", "PREMIUM", "PREMIUM"},
		{"VIP", "", "FREE", "FREE"},
		{"", "", "VIP", "VIP"},
	}
	for _, c := range cases {
		if got := DecideTier(c.nft, c.line, c.override); got != c.want {
			t.Fatalf("nft %q line %q test %q: want %s, got %s", c.nft, c.line, c.override, c.want, got)
		}
	}
}

// The readers ask the row that decides, and the test tier's row wins the NFT too.
func TestResolveTier_readsTheDecidingRow_andATestTierWinsTheNft(t *testing.T) {
	// A VIP grant proved a moment ago (nftgrant.go: it counts 8 days from its proof).
	vipNft := `[{"preferences":` + strconv.Quote(NftGrantPreferences("", "100", time.Now().UnixMilli())) + `}]`

	ResetHost()
	Host.QueryResults = []string{`{"rows":` + vipNft + `}`, `{"rows":[{"tier":"FREE","override":1}]}`}
	// MUTATION: the deciding row read as a line — the NFT's VIP wins the max.
	if got, err := ResolveTier("u"); err != nil || got != "FREE" {
		t.Fatalf("a FREE test tier is FREE beside a VIP NFT; got %s", got)
	}
	if q := Host.Queries[1].Query; !strings.Contains(q, "FROM tier_overrides") || !strings.Contains(q, "ORDER BY override DESC") {
		t.Fatalf("ResolveTier reads DecidingTierSQL; read %s", q)
	}

	ResetHost()
	Host.ExecuteResults = nil
	Host.QueryResults = []string{`{"rows":` + vipNft + `}`, `{"rows":[{"tier":"PREMIUM","override":1}]}`}
	if got, ok := ResolveTierStrict("u"); !ok || got != "PREMIUM" {
		t.Fatalf("PREMIUM, known; got %s %v", got, ok)
	}

	// A line, no test tier: the max with the NFT, unchanged.
	ResetHost()
	Host.QueryResults = []string{`{"rows":` + vipNft + `}`, `{"rows":[{"tier":"PREMIUM","override":0}]}`}
	if got, err := ResolveTier("u"); err != nil || got != "VIP" {
		t.Fatalf("a PREMIUM line beside a VIP NFT is VIP; got %s", got)
	}

	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"u","preferences":""}]`,
		`[{"user_id":"u","tier":"VIP","override":0},{"user_id":"u","tier":"FREE","override":1}]`}
	// MUTATION: the test tier's row maxed like a line — VIP.
	if got := ResolveTiersForUsers([]string{"u"})["u"]; got != "FREE" {
		t.Fatalf("ResolveTiersForUsers: the test tier decides; got %s", got)
	}

	ResetHost()
	Host.ExecuteResults = nil
	Host.QueryResults = []string{`{"rows":[{"user_id":"u","preferences":"","sub_tier":"VIP","override_tier":"FREE"}]}`}
	tiers, err := ResolveTiersStrict([]string{"u"})
	if err != nil || tiers["u"] != "FREE" {
		t.Fatalf("ResolveTiersStrict: the test tier decides; got %v %v", tiers, err)
	}
}

// The statements, for tests/specs/tier-override.test.ts to EXECUTE on a real
// SQLite with the server schema.
// WRITE_TIER_OVERRIDE_VECTOR=1 go test -run TestTierOverride_vector .
func TestTierOverride_vector(t *testing.T) {
	out, err := json.MarshalIndent(map[string]string{
		"deciding": DecidingTierSQL,
		"tiersOf":  TiersOfSQL,
		"ended":    `SELECT user_id FROM tier_overrides WHERE ` + TierOverrideEndedUnannouncedSQL,
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "tier-override-reads.json")
	if os.Getenv("WRITE_TIER_OVERRIDE_VECTOR") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("a tier read changed: WRITE_TIER_OVERRIDE_VECTOR=1 go test -run TestTierOverride_vector .")
	}
}

// A failed tier read is an error by name, never "no line" (FREE): the deciding
// read asks tier_overrides with the lines, and its failure used to resolve a paid
// account to FREE.
func TestResolveTier_aFailedReadIsAnError(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"preferences":""}]}`, `{"rows":[],"error":"no such table: tier_overrides"}`}
	tier, err := ResolveTier("u")
	te, ok := err.(*TierReadError)
	// MUTATION: the failed deciding read read as no row — FREE, nil.
	if !ok || te.Read != "deciding row" || tier != "" {
		t.Fatalf("a TierReadError naming the deciding row; got %q %v", tier, err)
	}

	ResetHost()
	Host.QueryResults = []string{`{"rows":[],"error":"leader lost"}`}
	if _, err := ResolveTier("u"); err == nil || err.(*TierReadError).Read != "users" {
		t.Fatalf("a failed users read is an error naming it; got %v", err)
	}

	// Answered: the deciding row as ResolveTier reads it; no users row is no NFT.
	ResetHost()
	Host.QueryResults = []string{`{"rows":[]}`, `{"rows":[{"tier":"PREMIUM","override":0}]}`}
	if tier, err := ResolveTier("u"); err != nil || tier != "PREMIUM" {
		t.Fatalf("PREMIUM, no error; got %q %v", tier, err)
	}
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"preferences":""}]}`, `{"rows":[]}`}
	if tier, err := ResolveTier("u"); err != nil || tier != "FREE" {
		t.Fatalf("no row decides: FREE, no error; got %q %v", tier, err)
	}
}

func TestAckTierReadFailed_answersByNameAndRetryable(t *testing.T) {
	ResetHost()
	out := RunMain(t, func() {
		AckTierReadFailed(&TierReadError{Read: "deciding row", Cause: errors.New("no such table: tier_overrides")})
	}, "")
	if !strings.Contains(out, `"code":"TIER_READ_FAILED"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("TIER_READ_FAILED, retryable; got %s", out)
	}
	// The database's words stay in the log.
	if strings.Contains(out, "no such table") {
		t.Fatalf("the database's text is not in the answer: %s", out)
	}
}
