//go:build !wasip1

// The statements that end privacy exceptions with a membership.
//
// RULE FOR THIS FILE: every assertion traces to the scope each helper promises —
// one member of one conversation, every member of one conversation, or one user
// everywhere. A statement that reached wider would take exceptions from people
// who are still members; one that reached narrower would leave some behind.
package oramahost

import (
	"fmt"
	"strings"
	"testing"
)

func findOp(t *testing.T, ops []DBOp, fragment string) DBOp {
	t.Helper()
	for _, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return op
		}
	}
	t.Fatalf("no statement containing %q in %v", fragment, ops)
	return DBOp{}
}

func expectScope(t *testing.T, op DBOp, where string, args ...interface{}) {
	t.Helper()
	if !strings.Contains(op.SQL, where) {
		t.Fatalf("statement must be scoped by %q; got %s", where, op.SQL)
	}
	if fmt.Sprint(op.Args) != fmt.Sprint(append([]interface{}{}, args...)) {
		t.Fatalf("args must be %v; got %v", args, op.Args)
	}
}

func TestEndMemberExceptionsOps_isScopedToOneMemberOfOneConversation(t *testing.T) {
	ops := EndMemberExceptionsOps("conv-1", "user-1", Cond{"x = ?", []interface{}{"k"}})

	// MUTATION: the condition dropped — a departure its guard refused still
	// takes the member's exceptions.
	expectScope(t, findOp(t, ops, "DELETE FROM conversation_privacy_exceptions"),
		"WHERE conversation_id = ? AND user_id = ? AND x = ?", "conv-1", "user-1", "k")
	expectScope(t, findOp(t, ops, "SET ghost_trail_exempt = 0"),
		"WHERE conversation_id = ? AND user_id = ? AND ghost_trail_exempt != 0 AND x = ?", "conv-1", "user-1", "k")
}

func TestEndConversationExceptionsOps_coversEveryMemberOfOneConversation(t *testing.T) {
	ops := EndConversationExceptionsOps("conv-1", Always())

	expectScope(t, findOp(t, ops, "DELETE FROM conversation_privacy_exceptions"),
		"WHERE conversation_id = ? AND 1", "conv-1")
	expectScope(t, findOp(t, ops, "SET ghost_trail_exempt = 0"),
		"WHERE conversation_id = ? AND ghost_trail_exempt != 0 AND 1", "conv-1")
}

func TestEndUserExceptionsOps_coversOneUserInEveryConversation(t *testing.T) {
	ops := EndUserExceptionsOps("user-1")

	expectScope(t, findOp(t, ops, "DELETE FROM conversation_privacy_exceptions"),
		"WHERE user_id = ?", "user-1")
	expectScope(t, findOp(t, ops, "SET ghost_trail_exempt = 0"),
		"WHERE user_id = ?", "user-1")
}
