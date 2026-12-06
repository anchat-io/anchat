//go:build !wasip1

// The ban list is secret at the DATA level: its events
// ride `group/<id>/admins`, which only the group's current
// owner and admins may read, judged at every read from committed state.
package oramahost

import "testing"

func TestGroupAdminsTopic_namesExactlyOneGroup(t *testing.T) {
	for topic, want := range map[string]string{
		"group/g1/admins":        "g1",
		"group//admins":          "",
		"group/a/b/admins":       "",
		"group/g1":               "",
		"group/g1/members":       "",
		"conversation/g1":        "",
		"xgroup/g1/admins":       "",
		"user/u1/feed":           "",
		"conversation/g1/admins": "",
	} {
		// MUTATION: accepting "a/b" lets a topic name a group the check never read.
		if got := GroupAdminsTopicOf(topic); got != want {
			t.Fatalf("%q: got %q, want %q", topic, got, want)
		}
	}
	if GroupAdminsTopic("g1") != "group/g1/admins" {
		t.Fatal("GroupAdminsTopic")
	}
}

func TestTopicAccess_theAdminsTopicIsTheOwnersAndAdminsAlone(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"role":"ADMIN"}]`, `[]`}
	if allowed, ok := TopicAccess("admin-1", "group/g1/admins"); !allowed || !ok {
		t.Fatalf("an admin reads: allowed=%v ok=%v", allowed, ok)
	}
	// MUTATION: the topic read as a conversation's (any participant) — every
	// member subscribes to the ban list.
	if allowed, ok := TopicAccess("member-1", "group/g1/admins"); allowed || !ok {
		t.Fatalf("a member does not: allowed=%v ok=%v", allowed, ok)
	}
	var asked bool
	for _, q := range Host.Queries {
		asked = asked || (len(q.Query) > 0 && q.Query == IsAdminSQL)
	}
	if !asked {
		t.Fatalf("the right is read from committed state at each read (IsAdminSQL); queries %v", Host.Queries)
	}
}

func TestTopicAccess_aReadThatFailedIsNotARefusal(t *testing.T) {
	ResetHost() // no answer scripted: the read fails
	if allowed, ok := TopicAccess("admin-1", "group/g1/admins"); allowed || ok {
		t.Fatalf("could not tell: allowed=%v ok=%v", allowed, ok)
	}
}
