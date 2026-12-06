package oramahost

import "strings"

// UnpinnedAttachmentsOfMessagesOp reads the attachments of the messages `ids`
// names whose file the storage network has released (`unpinned_at`).
func UnpinnedAttachmentsOfMessagesOp(ids []interface{}) DBOp {
	ph := make([]string, len(ids))
	for i := range ph {
		ph[i] = "?"
	}
	return Query(`SELECT message_id, attachment_id, unpinned_at FROM message_attachments
		 WHERE unpinned_at IS NOT NULL AND message_id IN (`+strings.Join(ph, ",")+`)`, ids...)
}

// AttachUnpinnedAttachments puts `unpinned_attachments` on every message row of
// the lists: the attachments of it the storage network has released, each with
// its `attachment_id` and `unpinned_at`.
//
// `attachment.freed` tells a device live, but the events log is a 7-day ring: a
// device offline longer learns of the release from nowhere else. The pages that
// catch a device up — the sync-backfill snapshot, messages-history, the owed
// queue — carry it on the message itself, so the row the device writes from
// them is marked exactly as the event would have marked it. A device holding a
// released file holds the ONLY copy, and a cache cleanup that cannot tell
// deletes it.
//
// A message with nothing released carries an empty list: "none released" and
// "not read" are two answers, and a failed read is returned, never read as the
// first. One read for all the lists, like ReactionsOfMessagesOp.
func AttachUnpinnedAttachments(lists ...[]map[string]interface{}) error {
	// "none": a catch-up read of rows that were released long ago, like the
	// message reads it rides with; the gateway's auto-degrade gate routes a read off a follower that is behind.
	return AttachUnpinnedAttachmentsWith(func(ops []DBOp, dests []interface{}) error {
		return DBQueryBatchIntoConsistency(ops, dests, "none")
	}, lists...)
}

// AttachUnpinnedAttachmentsWith is AttachUnpinnedAttachments reading through
// `read` — for a caller that must read the released state in a batch of its
// own shape: the snapshot reads the topics' tips first in the same batch, so
// the cursor it seeds never passes an `attachment.freed` this read did not see.
func AttachUnpinnedAttachmentsWith(
	read func(ops []DBOp, dests []interface{}) error,
	lists ...[]map[string]interface{},
) error {
	var ids []interface{}
	seen := map[string]bool{}
	for _, list := range lists {
		for _, m := range list {
			if id, ok := m["message_id"].(string); ok && !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	var released []struct {
		MessageID    string `json:"message_id"`
		AttachmentID string `json:"attachment_id"`
		UnpinnedAt   int64  `json:"unpinned_at"`
	}
	if err := read(
		[]DBOp{UnpinnedAttachmentsOfMessagesOp(ids)},
		[]interface{}{&released},
	); err != nil {
		return err
	}
	byMessage := map[string][]map[string]interface{}{}
	for _, r := range released {
		byMessage[r.MessageID] = append(byMessage[r.MessageID], map[string]interface{}{
			"attachment_id": r.AttachmentID,
			"unpinned_at":   r.UnpinnedAt,
		})
	}
	for _, list := range lists {
		for _, m := range list {
			id, _ := m["message_id"].(string)
			attached := byMessage[id]
			if attached == nil {
				attached = []map[string]interface{}{}
			}
			m["unpinned_attachments"] = attached
		}
	}
	return nil
}
