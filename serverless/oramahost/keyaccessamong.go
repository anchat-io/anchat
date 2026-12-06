package oramahost

import "encoding/json"

// KEY ACCESS, FOR A LIST.
//
// `profile.fetch` answers up to 50 ids in one call, and its gate is KeyAccess
// (keyaccess.go) — the SAME relation that lets an account fetch another's
// roster and prekeys: a profile is read by the people it was given to, and a
// second, different definition of "related" would be a second place for the two
// to drift. Asked one id at a time that is 50 statements; asked over a bound
// list it is one (`json_each`, so the SQL is known from the code and a long list
// costs one argument).
//
// The participant term is KeyAccess's, restated against `cand.value`;
// tests/specs/key-access-sql executes both over every row state and fails if
// they differ. The caller itself is related to itself.
var keyAccessAmongSQL = `SELECT cand.value AS user_id
  FROM json_each(?) cand
 WHERE cand.value = ?
    OR EXISTS (SELECT 1
        FROM conversation_participants me
        JOIN conversation_participants them
          ON them.conversation_id = me.conversation_id
       WHERE me.user_id = ? AND them.user_id = cand.value
         AND me.left_at IS NULL
         AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED'
              OR (me.acceptance_status = 'PENDING'
                  AND me.requested_by = me.user_id
                  AND them.left_at IS NULL AND them.role IN ('OWNER', 'ADMIN')
                  AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED')))
         AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED'
              OR them.ever_member = 1
              OR (them.acceptance_status = 'PENDING' AND them.left_at IS NULL
                  AND ` + RequestSeenOnlyByAdminsSQL("me", "them") + `)))`

// KeyAccessAmongSQL is the statement KeyAccessAmong runs, for the executed-SQL vector.
func KeyAccessAmongSQL() string { return keyAccessAmongSQL }

// KeyAccessAmong returns the ids (distinct, non-empty) that caller may fetch
// keys of, as a set. ok=false: the relation could not be read — that is not
// "related to nobody", and the caller must say so (AckRelationUnreadable).
func KeyAccessAmong(caller string, ids []string) (related map[string]bool, ok bool) {
	related = map[string]bool{}
	distinct := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		distinct = append(distinct, id)
	}
	if caller == "" || len(distinct) == 0 {
		return related, true
	}
	list, err := json.Marshal(distinct)
	if err != nil {
		return nil, false
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(keyAccessAmongSQL, []interface{}{string(list), caller, caller}, &rows) {
		return nil, false
	}
	for _, r := range rows {
		related[r.UserID] = true
	}
	return related, true
}
