/**
 * While a public group's key is awaited, the reconcile asks for the rosters of the authors of
 * the rows still shut whose account key this device has not pinned. A row opens only with its
 * key AND its author's key; asked only once the key lands, each author's roster would be one
 * more round trip after it.
 *
 * RULE FOR THIS FILE: every case traces to `askUnpinnedSigners` in
 * `GroupMessageCryptoAdapter.ts`: requested once each, never this account's own, never a pinned
 * author, nothing awaited and no follow-up registered; then one reopen opens every row.
 */
jest.mock("@/core/use-cases/archive/receiveArchiveMessage", () => ({
  receiveArchiveMessage: jest.fn(),
}));

import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  GROUP,
  KEY_ID,
  ME,
  archiveReconcileHarness,
  installReader,
  openedOf,
  storeWaiting,
} from "../helpers/archiveReconcileHarness";

let db: TestDb;
const rowNumber = new Map<string, number>();

beforeEach(() => {
  db = makeTestDb();
  rowNumber.clear();
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  installReader(rowNumber);
});
afterEach(() => {
  jest.restoreAllMocks();
  db.close();
});

describe("the reconcile asks for the signers while the key is awaited", () => {
  it("each unpinned author's roster once; never self, never a pinned author; no follow-up", async () => {
    const ids = storeWaiting(db, rowNumber, ["a", "b", "c", "a", "b", ME, "p", "c"]);
    const h = archiveReconcileHarness(db, new Set(["p"]));

    expect(await h.crypto.reconcile(GROUP)).toBe(0);
    // MUTATION: the request dropped — none asked, each roster waits for the key.
    expect(h.requested.sort()).toEqual(["a", "b", "c"]);
    // Asked, not waited on: nothing registered to reconcile again.
    expect(h.followUps).toEqual([]);
    expect(openedOf(db, ids)).toEqual([]);

    // The rosters landed and the key arrived: one reopen opens every row.
    for (const u of ["a", "b", "c", ME]) h.pinned.add(u);
    h.keys.add(KEY_ID);
    h.requested.length = 0;
    expect(await h.crypto.reconcile(GROUP)).toBe(ids.length);
    expect(openedOf(db, ids)).toEqual(ids);
    expect(h.requested).toEqual([]);
  });
});
