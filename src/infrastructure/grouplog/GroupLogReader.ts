/**
 * Reading a private group's log up to the server's tail and applying what came: a
 * notice, the group's opening, the daily read, and the write loop after a lost CAS all
 * go through `catchUp`.
 *
 * One page, one transaction: a page is applied whole or not at all, and the reports of the
 * pages are handed back for the caller to act on AFTER the commits (rekeys an admin owes,
 * a sender key to rotate).
 *
 * A log that ended answers `GLOG_GONE` with its final entry and its owner-key chain: that
 * answer is a page too, its final entry verified (under the owner key the chain reaches) and
 * applied (`GroupLogApplier.applyGoneFinal`: a delete erases the
 * group on this device as on the owner's), or said by name and the group left as it is. It
 * ends the read either way, and is never thrown to the caller.
 */

import type { Tx } from "@/infrastructure/db";
import {
  ProvisionalGroupContradicted,
  type GroupLogApplier,
  type GroupLogApplyReport,
} from "./GroupLogApplier";
import { logger } from "@/infrastructure/logger";
import { provisionalKeyOf, type GroupLogFreshReader, type GroupLogStore } from "./GroupLogStore";
import { GlogGoneError, type GlogTokenSource, type GroupLogTransport } from "./transport";

export interface GroupLogReaderDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> } & GroupLogFreshReader;
  store: GroupLogStore;
  applier: GroupLogApplier;
  transport: GroupLogTransport;
  tokens: GlogTokenSource;
}

/** A read stops after this many pages in one call; the next wake reads on. */
const MAX_PAGES = 64;

export class GroupLogReader {
  constructor(private readonly deps: GroupLogReaderDeps) {}

  /**
   * Read from the tail this device applied to the server's tail, page by page. A provisional
   * follow whose first opened entry proves another conversation id is re-keyed to it
   * and read again under that id; the reports are then the proven id's (a caller that holds the
   * old id finds the log again by `conversationOfLog`).
   */
  async catchUp(conversationId: string): Promise<GroupLogApplyReport[]> {
    return (await this.catchUpMarked(conversationId)).reports;
  }

  /**
   * `catchUp`, with the change mark of the read's last answer (`GlogReadAnswer.changeMark`):
   * what the log's server state was named when this device last read it. Null when the server
   * named none, the log ended, or nothing was read.
   */
  async catchUpMarked(
    conversationId: string,
  ): Promise<{ reports: GroupLogApplyReport[]; changeMark: Uint8Array | null }> {
    try {
      return await this.catchUpOnce(conversationId);
    } catch (err) {
      if (!(err instanceof ProvisionalGroupContradicted)) throw err;
      const moved = await this.deps.db.runInTransaction(async tx => {
        // A provisional holder of the proven id (another log's unproven claim) goes back to
        // its own key: a verified entry outranks a claim.
        const there = await this.deps.store.load(err.proven, tx);
        if (there && (await this.deps.store.isProvisional(err.proven, tx))) {
          await this.deps.store.moveProvisional(err.proven, provisionalKeyOf(there.logId), tx);
        }
        return this.deps.store.rekeyConversation(err.held, err.proven, tx);
      });
      logger.warn("glog.provisional_rekeyed", { moved });
      if (!moved) {
        // The proven id already holds a log here: the provisional follow is dropped.
        await this.deps.db.runInTransaction(tx => this.deps.store.forget(err.held, tx));
        return { reports: [], changeMark: null };
      }
      return this.catchUpOnce(err.proven);
    }
  }

  private async catchUpOnce(
    conversationId: string,
  ): Promise<{ reports: GroupLogApplyReport[]; changeMark: Uint8Array | null }> {
    const reports: GroupLogApplyReport[] = [];
    let changeMark: Uint8Array | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const s = await this.deps.store.load(conversationId, this.deps.db);
      if (!s || s.state !== "live") break;
      const sinceRev = s.tailRev === null ? 0 : s.tailRev + 1;
      // A device that holds no base yet reads the kept clears too: the key chains and the
      // root entries it anchors against.
      let answer;
      try {
        answer = await this.deps.transport.read({
          logId: s.logId,
          sinceRev,
          readToken: await this.deps.tokens.readToken(),
          wantKept: s.mode !== "prefix",
        });
      } catch (err) {
        if (!(err instanceof GlogGoneError)) throw err;
        changeMark = null;
        const gone = err;
        reports.push(
          await this.deps.db.runInTransaction(tx =>
            this.deps.applier.applyGoneFinal(
              conversationId,
              gone.reason,
              gone.final,
              gone.ownerChain,
              tx,
            ),
          ),
        );
        break;
      }
      const report = await this.deps.db.runInTransaction(async tx => {
        await this.deps.applier.noteServedTail(conversationId, answer.tailRev, tx);
        return this.deps.applier.applyPage(conversationId, answer.entries, tx, answer.kept);
      });
      reports.push(report);
      // A page that stopped short left the log unread past it: no mark stands for it.
      changeMark = report.stopped ? null : answer.changeMark;
      if (report.stopped || !answer.more || answer.entries.length === 0) break;
    }
    return { reports, changeMark };
  }
}
