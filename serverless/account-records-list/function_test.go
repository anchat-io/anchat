//go:build !wasip1

// account-records.list: the caller's own rows, a keyset
// page at a time, `more` read from one row past the page.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestList_aPageAndWhetherMoreFollow(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults,
		`{"rows":[{"record_id":"a","version":1,"blob":"x"},{"record_id":"b","version":2,"blob":"y"},{"record_id":"c","version":1,"blob":"z"}]}`)
	out := oh.RunMain(t, main, `{"limit":2}`)
	// MUTATION: the extra row served, or `more` from a full page alone.
	if !strings.Contains(out, `"more":true`) || strings.Contains(out, `"record_id":"c"`) {
		t.Fatalf("two rows and more: %s", out)
	}
	q := oh.Host.Queries[len(oh.Host.Queries)-1]
	// MUTATION: another account's rows — the user filter dropped.
	if q.Query != pageSQL || q.Args != `["user-1","",3]` {
		t.Fatalf("the caller's own, after the keyset, one more: %s %s", q.Query, q.Args)
	}
	oh.CallerOfDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	if out := oh.RunMain(t, main, `{"limit":2}`); out != `{"ok":true,"result":{"more":false,"records":[]}}` {
		t.Fatalf("none is an empty list: %s", out)
	}
	oh.ResetHost()
	for _, b := range []string{`{"limit":0}`, `{"limit":201}`, `{"limit":5,"after_record_id":"x"}`} {
		if out := oh.RunMain(t, main, b); !strings.Contains(out, "VALIDATION_FAILED") {
			t.Fatalf("%s: %s", b, out)
		}
	}
}

func TestList_vector(t *testing.T) {
	oh.CheckOpsVector(t, "account-records-list-ops.json", []oh.OpsVectorEntry{{Name: "page", Kind: "query", SQL: pageSQL}})
}
