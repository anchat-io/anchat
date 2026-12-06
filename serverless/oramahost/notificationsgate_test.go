//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The Settings switch's one definition: only an explicit 0 is off,
// a user with no settings row (or a NULL) is on.
func TestNotificationsOffSQL_aMissingRowIsOn(t *testing.T) {
	q := NotificationsOffSQL("cp.user_id")
	for _, want := range []string{"us_n.user_id = cp.user_id", "COALESCE(us_n.notifications_enabled, 1) = 0"} {
		if !strings.Contains(q, want) {
			t.Fatalf("%q lacks %q", q, want)
		}
	}
	if on := NotificationsOnSQL("cp.user_id"); on != "NOT "+q {
		t.Fatalf("on is the exact negation of off; got %q", on)
	}
}

func TestWithNotificationsOn_dropsTheSilencedKeepingOrder(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"user_id":"b"}]}`}
	got, err := WithNotificationsOn([]string{"a", "b", "c"})
	if err != nil || strings.Join(got, ",") != "a,c" {
		t.Fatalf("want a,c; got %v %v", got, err)
	}
	if args := Host.Queries[0].Args; !strings.Contains(args, `[\"a\",\"b\",\"c\"]`) {
		t.Fatalf("the ids go as one json list; got %s", args)
	}
}

func TestWithNotificationsOn_nobodyIsNoRead(t *testing.T) {
	ResetHost()
	got, err := WithNotificationsOn(nil)
	if err != nil || len(got) != 0 || len(Host.Queries) != 0 {
		t.Fatalf("nothing to ask: %v %v %d", got, err, len(Host.Queries))
	}
}

func TestNotificationsOffAmong_aFailedReadIsAnErrorNeverEmpty(t *testing.T) {
	ResetHost()
	if off, err := NotificationsOffAmong([]string{"a"}); err == nil || off != nil {
		t.Fatalf("a read that failed must not look like nobody is off: %v %v", off, err)
	}
}
