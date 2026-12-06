package oramahost

import "encoding/json"

// The Settings "Notifications" switch (user_settings.notifications_enabled) stops
// every push except a call's. This file is
// the ONE place that says what "off" means, so the handlers that gate on it
// cannot drift apart:
//
//   - a user with NO user_settings row, or a NULL value, is ON (COALESCE(.., 1)).
//     A new account has no row until its first settings write; it must be woken.
//   - only an explicit 0 is off.
//
// Handlers that gate: message-push-handler, space-push-broadcaster,
// message-request-push-handler, invitation-push-handler, join-request-push-handler.
// A ring does not ask it (a call rings with the switch off; calls off is the
// mailbox's `rings_off`, judged at the ring's deposit).

// NotificationsOffSQL is a boolean SQL expression, true when the user named by
// userCol has switched notifications off. userCol is a column reference written
// in the caller's code (e.g. "cp.user_id"), never request input.
func NotificationsOffSQL(userCol string) string {
	return `EXISTS (SELECT 1 FROM user_settings us_n
	                WHERE us_n.user_id = ` + userCol + `
	                  AND COALESCE(us_n.notifications_enabled, 1) = 0)`
}

// NotificationsOnSQL is the negation of NotificationsOffSQL.
func NotificationsOnSQL(userCol string) string {
	return `NOT ` + NotificationsOffSQL(userCol)
}

// NotificationsOffAmong returns the users of userIDs who have the switch off.
// A failed read is the host's *DBError, never "nobody is off": a caller that cannot tell
// must not push (the silent alternative would ring a phone its owner silenced),
// and must not drop the push for good either, so it answers retryably.
func NotificationsOffAmong(userIDs []string) (map[string]struct{}, error) {
	off := make(map[string]struct{})
	if len(userIDs) == 0 {
		return off, nil
	}
	list, err := json.Marshal(userIDs)
	if err != nil {
		return nil, err
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := DBQueryV2(
		`SELECT j.value AS user_id FROM json_each(?) j WHERE `+NotificationsOffSQL("j.value"),
		[]interface{}{string(list)}, &rows,
	); err != nil {
		// Unwrapped: AckDBError classifies *DBError by type assertion.
		return nil, err
	}
	for _, r := range rows {
		off[r.UserID] = struct{}{}
	}
	return off, nil
}

// WithNotificationsOn drops, from userIDs, the users who switched notifications
// off, keeping the order.
func WithNotificationsOn(userIDs []string) ([]string, error) {
	off, err := NotificationsOffAmong(userIDs)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(userIDs))
	for _, u := range userIDs {
		if _, isOff := off[u]; !isOff {
			out = append(out, u)
		}
	}
	return out, nil
}
