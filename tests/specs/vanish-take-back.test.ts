/**
 * "Close" on a Settings vanish that did not confirm used to leave
 * `account.vanish` and its notices queued — they could land later and erase the
 * account with nobody asking — and "Try again" queued a second full set.
 * `takeBackVanish` removes, in one transaction, the vanish row and every notice
 * that has not left this phone (their deposit jobs and group overlays with
 * them), counts what had left, and touches nothing of a vanish on its way.
 * Real local SQLite.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";

import nacl from "tweetnacl";

import { takeBackVanish, vanishAccount } from "@/core/use-cases/settings";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { vanishTakeBackNotice } from "@/features/settings/services/vanishFailure";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let outbox: OutboxRepository;
let jobs: DepositJobRepository;
const overlaysDeleted: string[] = [];

beforeEach(() => {
  db = makeTestDb();
  outbox = new OutboxRepository(db as never, "me");
  jobs = new DepositJobRepository(db as never);
  overlaysDeleted.length = 0;
});

/** A vanish queued as Settings queues it, with two contacts told and one group departure. */
async function queueVanish(): Promise<{ key: string; notices: string[]; departure: string }> {
  let departure = "";
  const { idempotencyKey } = await vanishAccount(
    {
      userId: "me",
      suite: 1,
      deviceId: "d1",
      deviceSecretKey: nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7)).secretKey,
      rosterVersion: 1,
      credential: { ed25519_pub: "", x25519_pub: "", mlkem_pub: "" },
    },
    {
      db: db as never,
      outbox,
      contacts: {
        listContacts: async () => [{ peerUserId: "peer-a" }, { peerUserId: "peer-b" }],
      } as never,
      groups: {
        handOverOwned: async tx => {
          const { outbox_id } = await outbox.enqueue(
            tx as never,
            {
              op: "group.change",
              idempotency_key: "leave-g1",
              payload: { conversation_id: "g1" },
            } as never,
          );
          departure = outbox_id;
          return [outbox_id];
        },
      },
    },
  );
  const notices = db.raw
    .prepare(`SELECT outbox_id FROM outbox WHERE op != 'account.vanish' AND op != 'group.change'`)
    .all()
    .map(r => (r as { outbox_id: string }).outbox_id);
  return { key: idempotencyKey, notices, departure };
}

const takeBack = (key: string) =>
  takeBackVanish(key, {
    db: db as never,
    outbox,
    jobs,
    groupOverlays: {
      deleteOverlay: async (id: string) => {
        overlaysDeleted.push(id);
      },
    },
  });

const outboxCount = () =>
  (db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get() as { n: number }).n;

describe("takeBackVanish", () => {
  it("removes the unsent vanish and every unsent notice, with their overlays", async () => {
    const { key, notices, departure } = await queueVanish();
    expect(notices).toHaveLength(2);
    expect(outboxCount()).toBe(4);
    // MUTATION: Close only clears the screen — the vanish lands later and erases the account.
    expect(await takeBack(key)).toEqual({ kind: "taken-back", toldAlready: 0 });
    expect(outboxCount()).toBe(0);
    expect(overlaysDeleted).toContain(departure);
    expect(
      (db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox_deadline_parents`).get() as { n: number })
        .n,
    ).toBe(0);
  });

  it("keeps, and counts, a notice that already left; takes back the rest", async () => {
    const { key, notices } = await queueVanish();
    await jobs.insertPlanned(db as never, [
      {
        jobId: "j1",
        outboxId: notices[0],
        recipientUserId: "peer-a",
        recipientDevice: "pa1",
        mailboxId: "m",
        ownCopy: false,
        notBeforeMs: 0,
      } as never,
    ]);
    await jobs.markDeposited("j1");
    const result = await takeBack(key);
    // MUTATION: a deposited notice counted as unsent — the screen says nobody was told.
    expect(result).toEqual({ kind: "taken-back", toldAlready: 1 });
    const left = db.raw.prepare(`SELECT outbox_id FROM outbox`).all() as { outbox_id: string }[];
    expect(left.map(r => r.outbox_id)).toEqual([notices[0]]);
    expect(vanishTakeBackNotice(result)?.message).toMatch(/may have been told you vanished/);
  });

  it("takes back nothing of a vanish on its way: the server may still erase", async () => {
    const { key } = await queueVanish();
    db.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE op = 'account.vanish'`).run();
    // MUTATION: an in-flight vanish deleted — the screen says nothing while the server erases.
    expect(await takeBack(key)).toEqual({ kind: "in-flight" });
    expect(outboxCount()).toBe(4);
    expect(vanishTakeBackNotice({ kind: "in-flight" })?.title).toBe("Vanish may still complete");
  });

  it("a vanish sent once whose answer was lost is never deleted, back to pending or parked", async () => {
    for (const [status, terminal] of [
      ["PENDING", 0],
      ["FAILED", 0],
    ] as const) {
      db = makeTestDb();
      outbox = new OutboxRepository(db as never, "me");
      jobs = new DepositJobRepository(db as never);
      const { key } = await queueVanish();
      db.raw
        .prepare(
          `UPDATE outbox SET status = ?, terminal = ?, attempts = 1, last_attempt_at = 't'
            WHERE op = 'account.vanish'`,
        )
        .run(status, terminal);
      // MUTATION: only INFLIGHT/SYNCED counted as sent — the row is deleted, the
      // overlay closes silently, and the server may already have erased the account.
      expect(await takeBack(key)).toEqual({ kind: "in-flight" });
      expect(outboxCount()).toBe(4);
    }
  });

  it("a group departure ever sent is counted as told, and kept", async () => {
    const { key, departure } = await queueVanish();
    db.raw
      .prepare(`UPDATE outbox SET attempts = 1, last_attempt_at = 't' WHERE outbox_id = ?`)
      .run(departure);
    // MUTATION: a jobless row judged by its status alone — a departure that may
    // have landed is deleted and the screen says nobody was told.
    expect(await takeBack(key)).toEqual({ kind: "taken-back", toldAlready: 1 });
    const left = db.raw.prepare(`SELECT outbox_id FROM outbox`).all() as { outbox_id: string }[];
    expect(left.map(r => r.outbox_id)).toEqual([departure]);
  });

  it("a second take-back finds nothing and closes quietly", async () => {
    const { key } = await queueVanish();
    await takeBack(key);
    expect(await takeBack(key)).toEqual({ kind: "none" });
    expect(vanishTakeBackNotice({ kind: "none" })).toBeNull();
  });
});

describe("the Settings vanish (source)", () => {
  const hook = readFileSync(
    join(__dirname, "..", "..", "src", "features", "settings", "hooks", "useSettingsFlow.ts"),
    "utf8",
  );
  it("runs one vanish at a time, and Close and Try again take the earlier one back", () => {
    // MUTATION: the single-flight guard removed — a double tap queues two vanishes.
    expect(hook).toContain("if (vanishRunning.current) return;");
    expect(hook).toMatch(
      /dismissVanishFailure = useCallback\(async[\s\S]*?takeBackFailed\(failure\)/,
    );
    expect(hook).toMatch(
      /retryVanish = useCallback\(async[\s\S]*?takeBackFailed\(failure\)[\s\S]*?runVanish\(\)/,
    );
  });
});
