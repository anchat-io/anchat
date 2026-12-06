package oramahost

import "encoding/json"

// WHO MAY ASK ABOUT WHOM.
//
// `user.tiers` answered the paid tier of any user id, and `users.reconcile`
// told whether any user id had vanished. A tier links an account to what its
// owner holds; a vanish is a time. Both answer now only for the ids the caller
// is RELATED to, for one of these reasons:
//
//   - the caller itself;
//   - a co-participant: exactly the KeyAccess relation (keyaccess.go) — the
//     caller's row current, the target a member now or once, a departed member
//     and a vanished one included (a vanish ends the target's rows, it does not
//     delete them). A join request is no membership: a requester is related to the group's accepted owner and admins
//     alone, who decide on it (the requests screen draws its tier), and to no
//     plain member; a requester asking about the group's members is related to
//     none of them (its own row is not ACCEPTED).
//
// The server holds no DM and no person's block: a contact's tier is
// read on the door it was handed (`door.profile`), and its vanish arrives as a
// deposit or as ACCOUNT_VANISHED on that door. What is left
// here is the group relation.
//
// Every other id is DROPPED from the answer and counted: the caller is told how
// many, never which, and a dropped id is never answered as "free" or "not
// vanished" — it is not answered at all.
//
// THE VANISH PATH. A group peer offline through a vanish learns it from
// `users.reconcile`. The vanish ends the target's participant rows
// (`left_at`), keeps the rows and `ever_member`, and so keeps the
// co-participant relation: the relation is read from rows a vanish leaves.
//
// One statement, one bound list (`json_each`), so the SQL is known from the
// code and a long list costs one argument. Read on the leader, like KeyAccess:
// a follower behind an admission that just committed would drop a new member.
//
// The participant term is KeyAccess's, restated against `cand.value`;
// tests/specs/related-users-sql executes both over every row state and fails
// if they differ.
var relatedUsersSQL = `SELECT cand.value AS user_id
  FROM json_each(?) cand
 WHERE cand.value = ?
    OR EXISTS (SELECT 1
        FROM conversation_participants me
        JOIN conversation_participants them
          ON them.conversation_id = me.conversation_id
       WHERE me.user_id = ? AND them.user_id = cand.value
         AND me.left_at IS NULL
         AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED')
         AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED'
              OR them.ever_member = 1
              OR (them.acceptance_status = 'PENDING' AND them.left_at IS NULL
                  AND ` + RequestSeenOnlyByAdminsSQL("me", "them") + `)))`

// RelatedUsersSQL is the statement RelatedUsers runs, for the executed-SQL
// vector.
func RelatedUsersSQL() string { return relatedUsersSQL }

// RelatedUsers returns, in the order given and without repeats, the ids the
// caller is related to, and how many distinct non-empty ids were dropped.
// ok=false: the relation could not be read — that is not "related to nobody",
// and the caller must say so (AckIfRelationUnreadable).
func RelatedUsers(caller string, ids []string) (related []string, dropped int, ok bool) {
	seen := make(map[string]bool, len(ids))
	distinct := make([]string, 0, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		distinct = append(distinct, id)
	}
	related = []string{}
	if caller == "" || len(distinct) == 0 {
		return related, len(distinct), true
	}
	list, err := json.Marshal(distinct)
	if err != nil {
		return nil, 0, false
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(relatedUsersSQL,
		[]interface{}{string(list), caller, caller}, &rows) {
		return nil, 0, false
	}
	hit := make(map[string]bool, len(rows))
	for _, r := range rows {
		hit[r.UserID] = true
	}
	for _, id := range distinct {
		if hit[id] {
			related = append(related, id)
		}
	}
	return related, len(distinct) - len(related), true
}

// AckRelationUnreadable answers a relation that could not be read, as a
// retryable STORAGE_ERROR: a read that failed is not a refusal.
func AckRelationUnreadable() {
	AckError("STORAGE_ERROR", "relationship lookup failed", true)
}
