/**
 * Where this database's initial snapshot stands (`snapshot_marks`, local migration 0371).
 *
 * The marks are rows of the account's own database, written in the transactions that write
 * what they say: "done" commits with the cursors the run seeded, a resume point after the
 * page it follows. So they live exactly as long as the data they describe — a sign-out keeps
 * them with the database, and every erase takes them with it.
 *
 *   - `done`: the initial snapshot of this database finished and its cursors were seeded.
 *     Written only by the initial run's seed transaction; a gap run never touches it.
 *   - `resume`: where an interrupted initial run asks next, and what its applied pages
 *     reported (`BackfillTips` as JSON), always together. Cleared by done.
 *   - `membersStated`: the members this device holds were converged once.
 *
 * Reads fail by name: "not read" is not "not done".
 */

import type { SqlArg, Tx } from "@/infrastructure/db";

export interface SnapshotMarks {
  done: boolean;
  resume: { cursor: number; tips: string } | null;
  membersStated: boolean;
}

interface ReadDb {
  get: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
}

interface FreshDb {
  getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
}

const SELECT_MARKS = `SELECT done_ms, resume_cursor, resume_tips, members_stated
                        FROM snapshot_marks WHERE id = 1`;

type MarksRecord = {
  done_ms: number | null;
  resume_cursor: number | null;
  resume_tips: string | null;
  members_stated: number;
};

function marksOf(r: MarksRecord | null): SnapshotMarks {
  if (!r) return { done: false, resume: null, membersStated: false };
  return {
    done: r.done_ms !== null,
    resume:
      r.resume_cursor !== null && r.resume_tips !== null
        ? { cursor: r.resume_cursor, tips: r.resume_tips }
        : null,
    membersStated: r.members_stated === 1,
  };
}

/** The marks on the read connection: what a render or a start asks first. */
export async function readSnapshotMarks(db: ReadDb): Promise<SnapshotMarks> {
  return marksOf(await db.get<MarksRecord>(SELECT_MARKS));
}

/**
 * The marks on the write connection: what has committed by now. The read connection can lag
 * a commit of this process, so a "not done" or "not stated" read there is confirmed here
 * before anything is downloaded again.
 */
export async function readSnapshotMarksFresh(db: FreshDb): Promise<SnapshotMarks> {
  return marksOf(await db.getFresh<MarksRecord>(SELECT_MARKS));
}

/**
 * The pages up to here are in: an interrupted initial run resumes at `cursor`, seeding with
 * what they reported. Never on a done row: a finished snapshot owes no resume.
 * MUTATION: the done guard dropped — a late page of a run joined after done reopens it.
 */
export async function noteSnapshotResume(tx: Tx, cursor: number, tipsJson: string): Promise<void> {
  await tx.execute(
    `INSERT INTO snapshot_marks (id, resume_cursor, resume_tips) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET resume_cursor = excluded.resume_cursor,
                                   resume_tips = excluded.resume_tips
      WHERE snapshot_marks.done_ms IS NULL`,
    [cursor, tipsJson],
  );
}

/** The initial snapshot finished: done (the first time kept), the resume point gone. */
export async function noteSnapshotDone(tx: Tx, nowMs: number): Promise<void> {
  await tx.execute(
    `INSERT INTO snapshot_marks (id, done_ms) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET done_ms = COALESCE(snapshot_marks.done_ms, excluded.done_ms),
                                   resume_cursor = NULL, resume_tips = NULL`,
    [nowMs],
  );
}

/** The members this device holds were converged once. */
export async function noteMembersStated(tx: Tx): Promise<void> {
  await tx.execute(
    `INSERT INTO snapshot_marks (id, members_stated) VALUES (1, 1)
     ON CONFLICT(id) DO UPDATE SET members_stated = 1`,
  );
}
