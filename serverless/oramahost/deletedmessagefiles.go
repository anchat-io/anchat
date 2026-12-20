package oramahost

// THE FILES OF A DELETED MESSAGE LEAVE THE STORAGE NETWORK WITH IT.
//
// A public group's message names its stored files twice: in the commit that
// created it (`attachment_files`, the file and its thumbnail, claimed for the
// message) and in its attachment rows (`message_attachments`, registered by a
// later commit, the row the quota counts). A delete, in its own
// commit, queues every stored file either names for a privacy erase (its
// blocks removed from every node; storage-erase skips a file another row or
// claim still holds), and releases the rows (`unpinned_at`), so the sender's
// quota drops and no fetch capability is minted for them again. A row that
// was released already keeps its first time.
//
// `idsSQL` is a list of message ids as SQL (`?`, or `SELECT value FROM
// json_each(?)`) and `idArgs` its arguments; `applied` holds every statement
// back from a delete that writes nothing (every message deleted already). The
// caller owes the erase kick (NewEraseKickCopy) in the same commit.
func DeletedMessageFilesOps(idsSQL string, idArgs []interface{}, applied Cond) []DBOp {
	in := `message_id IN (` + idsSQL + `) AND ` + applied.SQL
	inArgs := append(append([]interface{}{}, idArgs...), applied.Args...)
	queueArgs := append(append(append([]interface{}{}, inArgs...), inArgs...), inArgs...)
	return []DBOp{
		QueueErasuresOp(true,
			`SELECT file_id FROM attachment_files WHERE `+in+`
			 UNION SELECT file_id FROM message_attachments WHERE `+in+`
			 UNION SELECT thumbnail_file_id AS file_id FROM message_attachments WHERE `+in,
			queueArgs...),
		Exec(
			`UPDATE message_attachments
			    SET unpinned_at = COALESCE(unpinned_at, unixepoch('now') * 1000)
			  WHERE `+in,
			inArgs...),
	}
}
