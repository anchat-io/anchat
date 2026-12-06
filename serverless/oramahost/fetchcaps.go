package oramahost

// STORAGE FETCH CAPABILITIES (file-bound).
//
// A recipient downloads a stored file with no credential of its own:
// `GET /v1/storage/relayed/files/<file id>` with `X-Orama-Fetch-Cap: <token>`, a token that opens
// that one file for as long as it is kept. The uploader mints them over HTTP and seals them in
// the message body (`POST /v1/storage/fetch-caps {file_id, count, lifetime: "file"}`, the
// client's); a function mints them for a reader the server can judge — a member of a public group
// asking for a file of its group that it holds no caps for (`attachment.fetch-caps`) — through
// the host's `storage_fetch_cap_mint_file` (StorageFileFetchCapMint, storedfile.go).

// FetchCapsBudgetPerHour / fetchCapsBudgetPerDay: the public-group re-asks an
// account may make (`attachment.fetch-caps`). A reader asks once per file it holds
// no caps for; 120 an hour covers scrolling an old group's media, and bounds a
// script to minting for a group's whole history slowly. Starting values,
// configuration, not protocol.
const (
	FetchCapsBudgetPerHour = 120
	fetchCapsBudgetPerDay  = 960
)

// ReasonFetchCapsBudget — the reason of a RATE_LIMITED `attachment.fetch-caps`,
// with `retry_after` (seconds).
const ReasonFetchCapsBudget = "fetch_caps_budget"

// FetchCapsBudgetKey is the account's fetch-caps budget in user_lookups.
// Account ids are UUIDs, so no id spells the prefix.
func FetchCapsBudgetKey(userID string) string { return "fetchcaps:" + userID }

// AckFetchCapsBudgetSpent charges one `attachment.fetch-caps` to the account
// and reports true when it may go on; over budget it has answered RATE_LIMITED
// `fetch_caps_budget` with `retry_after`, a host failure as one.
func AckFetchCapsBudgetSpent(userID string) bool {
	retryAfter, allowed, err := spendUnits(FetchCapsBudgetKey(userID), 1, FetchCapsBudgetPerHour, fetchCapsBudgetPerDay)
	return ackBudget("attachment-fetch-caps: step:budget_failed", ReasonFetchCapsBudget, retryAfter, allowed, err)
}
