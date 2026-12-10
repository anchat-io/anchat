//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"regexp"
	"sort"
	"strings"
	"testing"
)

func validNotice() SystemNotice {
	return SystemNotice{
		ID: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c", Title: "Maintenance", Body: "Tonight.\nBack soon.",
		Audience: "everyone", CreatedAt: 1000, ExpiresAt: 1000 + SystemNoticeMaxLifetimeMs,
	}
}

func TestSystemNoticeProblem(t *testing.T) {
	if p := SystemNoticeProblem(validNotice()); p != "" {
		t.Fatalf("a valid notice (a line break in its body, a 90-day life): %s", p)
	}
	for name, change := range map[string]func(*SystemNotice){
		"a line break in the title": func(n *SystemNotice) { n.Title = "a\nb" },
		"a title of 81":             func(n *SystemNotice) { n.Title = strings.Repeat("é", 81) },
		"a body of 601":             func(n *SystemNotice) { n.Body = strings.Repeat("b", 601) },
		"a blank body":              func(n *SystemNotice) { n.Body = " \n " },
		"invalid UTF-8":             func(n *SystemNotice) { n.Body = "\xff" },
		"a web link":                func(n *SystemNotice) { n.Action = "https://anchat.io" },
		"a deep link":               func(n *SystemNotice) { n.Action = "anchat://settings" },
		"a group that is a link":    func(n *SystemNotice) { n.Action = "group:https://x y" },
		"no audience":               func(n *SystemNotice) { n.Audience = "" },
		"a life of 90 days and 1ms": func(n *SystemNotice) { n.ExpiresAt++ },
		"an expiry at publishing":   func(n *SystemNotice) { n.ExpiresAt = n.CreatedAt },
		"a short id":                func(n *SystemNotice) { n.ID = n.ID[:35] },
	} {
		n := validNotice()
		change(&n)
		// MUTATION: any one check dropped.
		if SystemNoticeProblem(n) == "" {
			t.Errorf("%s: accepted", name)
		}
	}
	// Characters, not bytes: a title of 80 accented letters is 160 bytes and fits.
	n := validNotice()
	n.Title = strings.Repeat("é", 80)
	if p := SystemNoticeProblem(n); p != "" {
		t.Fatalf("80 characters fit: %s", p)
	}
}

// The device draws a button only for these; the list is the device's too
// (src/features/notices/systemNotices.ts), held equal by
// tests/specs/system-notices.test.ts.
func TestSystemNoticeActions_areOnlyPlacesInTheApp(t *testing.T) {
	got := make([]string, 0, len(SystemNoticeActions))
	for a := range SystemNoticeActions {
		if strings.Contains(a, "/") || strings.Contains(a, ".") {
			t.Fatalf("a place in the app, never a link: %s", a)
		}
		got = append(got, a)
	}
	sort.Strings(got)
	if strings.Join(got, ",") != "plans:PREMIUM,plans:VIP" {
		t.Fatalf("the places: %v", got)
	}
}

// One case table for the server, the admin script and the device
// (tests/specs/system-notices.test.ts reads the same file): what this accepts
// is exactly what the script sends and the device draws a button for.
func TestSystemNoticeActionProblem_theSharedTable(t *testing.T) {
	raw, err := os.ReadFile("testdata/system_notice_actions.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cases []struct {
			Action string `json:"action"`
			OK     bool   `json:"ok"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Cases) < 30 {
		t.Fatalf("the table is read whole: %d cases", len(table.Cases))
	}
	for _, c := range table.Cases {
		// MUTATION: any one rule dropped (the slug, the one space, the length in
		// runes, the control characters, the spaces at the ends) — a case flips.
		if got := SystemNoticeActionProblem(c.Action) == ""; got != c.OK {
			t.Errorf("%q: accepted=%v, want %v (%s)", c.Action, got, c.OK, SystemNoticeActionProblem(c.Action))
		}
	}
}

func TestSystemNoticeActionProblem(t *testing.T) {
	for _, ok := range []string{"", "plans:PREMIUM", "plans:VIP", "update:1", "update:115", "update:999999999",
		"group:support Join AnChat Support",
		"group:support " + strings.Repeat("é", SystemNoticeLabelMax)} {
		if p := SystemNoticeActionProblem(ok); p != "" {
			t.Errorf("%q refused: %s", ok, p)
		}
	}
	for name, bad := range map[string]string{
		"a bad slug":            "group:sup_port Join",
		"an upper-case slug":    "group:Support Join",
		"a double hyphen":       "group:sup--port Join",
		"a label of 33":         "group:support " + strings.Repeat("é", SystemNoticeLabelMax+1),
		"a line break":          "group:support Join\nnow",
		"a tab":                 "group:support Join\tnow",
		"a leading space":       "group:support  Join",
		"a trailing space":      "group:support Join ",
		"no label":              "group:support",
		"an empty label":        "group:support ",
		"a URL for a slug":      "group:https://x y",
		"a web link":            "https://anchat.io",
		"invalid UTF-8":         "group:support \xff",
		"a plans action + text": "plans:VIP Get VIP",
		"an update, no build":   "update:",
		"an update to build 0":  "update:0",
		"a leading zero":        "update:0115",
		"a negative build":      "update:-1",
		"a build with a sign":   "update:+115",
		"a build of 10 digits":  "update:1234567890",
		"a build + text":        "update:115 Update",
		"a link for a build":    "update:https://anchat.io",
		"an upper-case update":  "Update:115",
	} {
		// MUTATION: the group form taken without its checks — a button whose
		// words or place were never what the operator meant.
		if SystemNoticeActionProblem(bad) == "" {
			t.Errorf("%s: %q accepted", name, bad)
		}
	}
}

// The snapshot's row and the events' copy are one shape, so the device has one
// reader for both.
func TestSystemNoticeCopy_andSnapshotRow_carryTheSameFields(t *testing.T) {
	keys := regexp.MustCompile(`'([a-z_]+)', `).FindAllStringSubmatch(systemNoticeJSON, -1)
	var fromJSON []string
	for _, k := range keys {
		fromJSON = append(fromJSON, k[1])
	}
	var fromCols []string
	for _, c := range strings.Split(SystemNoticeColumns, ",") {
		c = strings.TrimSpace(c)
		if i := strings.Index(c, " AS "); i >= 0 {
			c = c[i+4:]
		}
		fromCols = append(fromCols, c[strings.Index(c, ".")+1:])
	}
	sort.Strings(fromJSON)
	sort.Strings(fromCols)
	if strings.Join(fromJSON, ",") != strings.Join(fromCols, ",") {
		t.Fatalf("the copy %v and the snapshot row %v differ", fromJSON, fromCols)
	}
	// MUTATION: the audience on a device's copy — it is told why it was chosen.
	if strings.Contains(systemNoticeJSON, "audience") || strings.Contains(SystemNoticeColumns, "audience") {
		t.Fatal("a device's copy carries no audience")
	}
}

func TestSystemNoticesOfSQL_isTheAccountsOwnUnexpiredNotices_withdrawnIncluded(t *testing.T) {
	if !strings.Contains(SystemNoticesOfSQL, "r.user_id = ?") || !strings.Contains(SystemNoticesOfSQL, "n.expires_at > ?") {
		t.Fatalf("one account's, unexpired: %s", SystemNoticesOfSQL)
	}
	// MUTATION: withdrawn ones left out — a device that holds one never learns it ended.
	if strings.Contains(SystemNoticesOfSQL, "withdrawn_at IS NULL") {
		t.Fatal("a withdrawn notice is stated, as withdrawn")
	}
}

func TestSystemNoticePublishOps_oneCommit_noticeFirst_copiesAppendedInIt(t *testing.T) {
	n := validNotice()
	ops := SystemNoticePublishOps(n, `["u-1","u-2"]`)
	if len(ops) > MaxBatchOps {
		t.Fatalf("one transaction: %d statements", len(ops))
	}
	// The notice is the first statement: a held id fails there (ConstraintFailedAt 0).
	if !strings.HasPrefix(strings.TrimSpace(ops[0].SQL), "INSERT INTO system_notices") {
		t.Fatalf("the notice first: %s", ops[0].SQL)
	}
	var sqls []string
	for _, op := range ops {
		sqls = append(sqls, op.SQL)
	}
	all := strings.Join(sqls, "\n")
	for _, want := range []string{
		"INSERT INTO system_notice_recipients", "SET recipient_count",
		"DELETE FROM system_notice_recipients WHERE notice_id IN", "INSERT INTO fanout_owed", "INSERT INTO events",
	} {
		if !strings.Contains(all, want) {
			t.Fatalf("the commit holds %q:\n%s", want, all)
		}
	}
	// MUTATION: the prune of expired notices widened to every notice.
	for _, op := range ops {
		if strings.HasPrefix(strings.TrimSpace(op.SQL), "DELETE FROM system_notice_recipients") &&
			!strings.Contains(op.SQL, "expires_at <= ?") {
			t.Fatalf("only expired notices lose their rows: %s", op.SQL)
		}
	}
}
