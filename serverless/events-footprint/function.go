// events-footprint — how much of the events log the messages take: the measurement before and after the feed copies of a message
// became notices. The namespace has no SQL console, so the three fixed reads
// below are this function's whole job.
//
// internal: true — an admin caller only (`orama function invoke
// events-footprint` under the namespace's admin key). A client cannot call it,
// and it has no trigger. It reads and answers COUNTS: never a payload, a topic
// name or an id — nothing of what the log holds is handed out.
//
// Request: {"hours": N}, 1 to 168 (the log keeps 7 days): the window the first
// two reads cover, ending now. The third reads the whole log.
//
// Answer:
//
//	by_type      [{type, kind, rows, bytes, avg_bytes}] — each message event type
//	             by kind of topic (feed, conversation, other), in the window
//	per_message  {messages, copies_per_message, bytes_per_message} — over
//	             message.new and message.notice in the window: what one message
//	             costs the log
//	log          {rows, bytes} — the whole events log, for the trend
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Hours int `json:"hours"`
}

// maxHours: the events log is pruned at 7 days (prune-events-log).
const maxHours = 7 * 24

type typeRow struct {
	Type     string `json:"type"`
	Kind     string `json:"kind"`
	Rows     int64  `json:"rows"`
	Bytes    int64  `json:"bytes"`
	AvgBytes int64  `json:"avg_bytes"`
}

type perMessageRow struct {
	Messages         int64   `json:"messages"`
	CopiesPerMessage float64 `json:"copies_per_message"`
	BytesPerMessage  float64 `json:"bytes_per_message"`
}

type logRow struct {
	Rows  int64 `json:"rows"`
	Bytes int64 `json:"bytes"`
}

// byTypeSQL: rows and bytes of each message event type, by kind of topic.
// Args: the window's start (ms).
const byTypeSQL = `SELECT type,
       CASE WHEN topic LIKE 'user/%/feed' THEN 'feed'
            WHEN topic LIKE 'conversation/%' THEN 'conversation' ELSE 'other' END AS kind,
       COUNT(*) AS rows, COALESCE(SUM(LENGTH(data)), 0) AS bytes,
       CAST(COALESCE(AVG(LENGTH(data)), 0) AS INTEGER) AS avg_bytes
  FROM events
 WHERE type IN ('message.new', 'message.edited', 'message.notice', 'message.edit-notice')
   AND server_timestamp > ?
 GROUP BY type, kind
 ORDER BY type, kind`

// perMessageSQL: copies and bytes one message costs the log, its conversation
// event and every feed copy. Args: the window's start (ms).
const perMessageSQL = `SELECT COUNT(DISTINCT json_extract(data, '$.message_id')) AS messages,
       COALESCE(COUNT(*) * 1.0 / NULLIF(COUNT(DISTINCT json_extract(data, '$.message_id')), 0), 0) AS copies_per_message,
       COALESCE(SUM(LENGTH(data)) * 1.0 / NULLIF(COUNT(DISTINCT json_extract(data, '$.message_id')), 0), 0) AS bytes_per_message
  FROM events
 WHERE type IN ('message.new', 'message.notice')
   AND server_timestamp > ?`

// logSQL: the whole log.
const logSQL = `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM events`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.Hours < 1 || req.Hours > maxHours {
		oh.AckError("VALIDATION_FAILED", "hours is a whole number from 1 to 168", false)
		return
	}
	since := oh.NowMillis() - int64(req.Hours)*3600*1000
	var byType []typeRow
	var perMessage []perMessageRow
	var whole []logRow
	// One batch: the three reads see the same log.
	if err := oh.DBQueryBatchIntoConsistency([]oh.DBOp{
		oh.Query(byTypeSQL, since),
		oh.Query(perMessageSQL, since),
		oh.Query(logSQL),
	}, []interface{}{&byType, &perMessage, &whole}, "none"); err != nil {
		oh.AckDBError("could not read the events log", err)
		return
	}
	// An aggregate without GROUP BY answers exactly one row; anything else is
	// a read that did not happen as written.
	if len(perMessage) != 1 || len(whole) != 1 {
		oh.AckError("STORAGE_ERROR", "the events log answered no totals", true)
		return
	}
	if byType == nil {
		byType = []typeRow{}
	}
	oh.AckOk(map[string]interface{}{
		"hours":       req.Hours,
		"since_ms":    since,
		"by_type":     byType,
		"per_message": perMessage[0],
		"log":         whole[0],
	})
}
