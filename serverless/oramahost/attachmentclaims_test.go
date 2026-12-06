//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The ids a message's metadata names, and what is refused.
func TestAttachmentIDsIn(t *testing.T) {
	for _, c := range []struct {
		name, metadata string
		want           []string
		refused        bool
	}{
		{"no metadata", "", nil, false},
		{"no attachments", `{"replyTo":"m-0"}`, nil, false},
		{"attachments null", `{"attachments":null}`, nil, false},
		{"two ids in order", `{"attachments":[{"attachment_id":"a"},{"attachment_id":"b"}]}`, []string{"a", "b"}, false},
		{"a descriptor with no id names none", `{"attachments":[{"cid":"Qm"},{"attachment_id":null}]}`, []string{}, false},
		{"metadata not an object", `[1]`, nil, true},
		{"metadata not JSON", `not json`, nil, true},
		{"attachments not a list", `{"attachments":{"attachment_id":"a"}}`, nil, true},
		{"an empty id", `{"attachments":[{"attachment_id":""}]}`, nil, true},
		{"a number for an id", `{"attachments":[{"attachment_id":5}]}`, nil, true},
		{"the same id twice", `{"attachments":[{"attachment_id":"a"},{"attachment_id":"a"}]}`, nil, true},
		{"an id too long", `{"attachments":[{"attachment_id":"` + strings.Repeat("x", 65) + `"}]}`, nil, true},
		{"too many", `{"attachments":[` + strings.TrimSuffix(strings.Repeat(`{"attachment_id":"%"},`, 11), ",") + `]}`, nil, true},
	} {
		metadata := c.metadata
		if c.name == "too many" {
			for i := 0; strings.Contains(metadata, "%"); i++ {
				metadata = strings.Replace(metadata, "%", string(rune('a'+i)), 1)
			}
		}
		got, err := AttachmentIDsIn(metadata)
		if (err != nil) != c.refused {
			t.Fatalf("%s: refused=%v, want %v (err %v)", c.name, err != nil, c.refused, err)
		}
		if !c.refused && strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Fatalf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}
