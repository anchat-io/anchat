/**
 * The account's slow, independent ops run beside its serial lane.
 *
 * A `group-card.publish` row carries no conversation and rode the account's one serial lane,
 * where every row is awaited in turn: each hung for the whole round trip, and the prekeys, the
 * records and the settings behind it waited. Device mail (profile mail, session confirms) did
 * the same, a refused one in front of everything for its seal and its round trip. An account op
 * that depends on nothing ahead of it but its order key and its parent link now runs in a lane
 * of its own (`STANDALONE_ACCOUNT_OPS`); the rest stays serial, as written.
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport is scripted.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { SERIAL_ACCOUNT_OPS, STANDALONE_ACCOUNT_OPS } from "@/infrastructure/sync/outboxLanes";
import { isDeliveryOp } from "@/infrastructure/delivery/interfaces";

import { GROUP_CARD_PUBLISH_OP } from "@/infrastructure/profile/GroupCards";
import { PROFILE_MAIL_OP } from "@/infrastructure/profile/profileMail";
import { SESSION_CONFIRM_KIND } from "@/core/use-cases/session/sessionConfirm";
import { NFT_RECONCILE_OP } from "@/core/use-cases/settings/nftReconcile";
import { REPORT_CREATE_OP } from "@/core/use-cases/reports/reportJob";

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
let seq = 0;

beforeEach(async () => {
  seq = 0;
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "info").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});

/** Turns of the event loop, a timer's each: what a fact below may take, never a clock. */
async function until(check: () => boolean, turns = 2_000): Promise<void> {
  for (let i = 0; i < turns && !check(); i++) await new Promise(r => setTimeout(r, 1));
}

async function enqueue(
  op: string,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      idempotency_key: `k-${++seq}`,
      conversation_id: null,
      payload,
      ...extra,
    } as never),
  );
  return outbox_id;
}

const statusOf = (id: string) =>
  (f.raw.prepare(`SELECT status FROM outbox WHERE outbox_id = ?`).get(id) as { status: string })
    .status;

function gate() {
  let open: (v?: unknown) => void = () => {};
  const promise = new Promise<unknown>(r => (open = r));
  return { promise, open: () => open({}) };
}

function startFlusher(
  invoke: (op: string, payload: Record<string, unknown>) => Promise<unknown>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const made = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...made.deps,
      outbox,
      rpc: { ...made.deps.rpc, invoke },
      db: f.db,
      ...extra,
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

const confirmTo = (device: string) => ({
  mail_id: `mail-${device}`,
  recipient_user_id: "peer",
  recipient_device_id: device,
  session_id: `s-${device}`,
  kind: SESSION_CONFIRM_KIND,
  envelope: "AAAA",
});

describe("a stand-alone account op", () => {
  it("that hangs does not hold the serial lane's writes", async () => {
    const hung = gate();
    let cards = 0;
    const card = await enqueue(GROUP_CARD_PUBLISH_OP, { conversation_id: "pub-1" });
    const settings = await enqueue("door.revoke", { door_ids: ["d"] });
    const record = await enqueue("account-record.put", { record_id: "r-1" });
    await startFlusher(async () => ({ server_seq: 1 }), {
      publishGroupCard: async () => {
        cards += 1;
        return hung.promise;
      },
      accountRecords: { send: async () => ({ settled: true }) },
    });
    await until(() => statusOf(settings) === "SYNCED" && statusOf(record) === "SYNCED");
    // MUTATION: the op taken out of the table — the settings and the record wait in the
    // serial lane behind the card's hung call.
    expect([statusOf(settings), statusOf(record)]).toEqual(["SYNCED", "SYNCED"]);
    expect(cards).toBe(1);
    expect(statusOf(card)).toBe("INFLIGHT");
    hung.open();
  });

  it("is serial within its own lane: two cards are never in the air together", async () => {
    const gates: ReturnType<typeof gate>[] = [];
    let inAir = 0;
    let most = 0;
    const a = await enqueue(GROUP_CARD_PUBLISH_OP, { conversation_id: "pub-1" });
    const b = await enqueue(GROUP_CARD_PUBLISH_OP, { conversation_id: "pub-2" });
    await startFlusher(async () => ({}), {
      publishGroupCard: async () => {
        inAir += 1;
        most = Math.max(most, inAir);
        const g = gate();
        gates.push(g);
        await g.promise;
        inAir -= 1;
        return {};
      },
    });
    await until(() => gates.length === 1);
    for (let i = 0; i < 5; i++) {
      flusher!.kick();
      await until(() => false, 2);
    }
    gates[0].open();
    await until(() => gates.length === 2);
    gates[1].open();
    await until(() => statusOf(a) === "SYNCED" && statusOf(b) === "SYNCED");
    expect(most).toBe(1);
  });

  it("whose parent is unsettled is passed over, and the mail behind it goes", async () => {
    const parent = await enqueue("door.revoke", { door_ids: ["d"] });
    f.raw
      .prepare(`UPDATE outbox SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE outbox_id = ?`)
      .run(parent);
    const child = await enqueue(PROFILE_MAIL_OP, confirmTo("d-1"), { parent_outbox_id: parent });
    const behind = await enqueue(PROFILE_MAIL_OP, confirmTo("d-2"));
    const sent: unknown[] = [];
    await startFlusher(async (_op, p) => {
      sent.push(p.recipient_device_id);
      return {};
    });
    await until(() => statusOf(behind) === "SYNCED");
    // MUTATION: the parent judged as a wall — the confirm to d-2 waits behind d-1's parent.
    expect(statusOf(behind)).toBe("SYNCED");
    expect(statusOf(child)).toBe("PENDING");
    expect(sent).toEqual(["d-2"]);
  });

  it("a new phone's ask for its root leaves while the serial lane hangs", async () => {
    // The 49 s on a new phone: its ask rode the account's deliveries, but only the next pass
    // could see it, and the pass in hand walked the serial lane one hung row after another.
    const hung = gate();
    const handed: string[] = [];
    await enqueue("door.revoke", { door_ids: ["d"] });
    await startFlusher(async () => hung.promise, {
      deliveries: {
        run: async (row: { op: string }) => void handed.push(row.op),
        stop: async () => {},
      },
    });
    await until(() => false, 5);
    await enqueue("dm.control", { type: "profile.want", peer_user_id: "me", to_device_id: "d-2" });
    flusher!.kick();
    // MUTATION: the scan awaits its lanes — the ask waits for the hung door revoke.
    await until(() => handed.length > 0);
    expect(handed).toEqual(["dm.control"]);
    hung.open();
  });

  it("names the ops by their own constants", () => {
    expect(Object.keys(STANDALONE_ACCOUNT_OPS).sort()).toEqual(
      [
        PROFILE_MAIL_OP,
        GROUP_CARD_PUBLISH_OP,
        NFT_RECONCILE_OP,
        REPORT_CREATE_OP,
        "storage.clear-attachments",
      ].sort(),
    );
  });
});

describe("every account op is placed on purpose", () => {
  const SRC = join(__dirname, "..", "..", "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) files.push(p);
    }
  };
  walk(SRC);
  const source = files.map(p => readFileSync(p, "utf8")).join("\n");
  const constants = new Map<string, string>();
  for (const m of source.matchAll(/const ([A-Z_]+_OP)(?:: [A-Za-z]+)? = "([a-z][a-z0-9.-]+)"/g)) {
    constants.set(m[1], m[2]);
  }
  const queued = new Set<string>();
  for (const m of source.matchAll(/\bop: "([a-z][a-z0-9.-]+)"/g)) queued.add(m[1]);
  for (const m of source.matchAll(/\bop: ([A-Z_]+_OP)\b/g)) {
    const value = constants.get(m[1]);
    if (value) queued.add(value);
  }

  /** Written into a conversation: its lane is the conversation's. */
  const CONVERSATION_OPS = new Set([
    "message.edit",
    "message.pin",
    "message.unpin",
    "reaction.add",
    "reaction.remove",
    "archivekey.distribute",
    "conversation.create-group",
    "conversation.delete",
    "conversation.privacy-exception-set",
    "conversation.transfer-owner",
    "conversation.update",
    "group-state.publish",
    "grp.log-append",
    "group.ban",
    "group.unban",
    "join-request.approve",
    "join-request.create",
    "join-request.reject",
    "message-request.accept",
    "message.create",
    "message.delete",
    "message.delete-bulk",
    "participant.add",
    "participant.remove",
    "participant.seen-cursor",
    "receipt.cursor.update",
    "room.create",
    "room.delete",
    "room.update",
  ]);
  /** Named `op` in an object that is no outbox row: a door's call, a lookup, a key read. */
  const NOT_QUEUED = new Set([
    "door.keys",
    "door.profile",
    "door.presence",
    "directory.evaluate",
    "archivekey.fetch-shares",
  ]);

  it("each op queued in src is a delivery op, a conversation's, stand-alone or serial", () => {
    expect(queued.size).toBeGreaterThan(40);
    const unplaced = [...queued].filter(
      op =>
        !isDeliveryOp(op) &&
        !CONVERSATION_OPS.has(op) &&
        !NOT_QUEUED.has(op) &&
        !Object.hasOwn(STANDALONE_ACCOUNT_OPS, op) &&
        !SERIAL_ACCOUNT_OPS.includes(op),
    );
    // MUTATION: a new account op in neither list — named here.
    expect(unplaced).toEqual([]);
  });

  it("no op is both stand-alone and serial", () => {
    expect(SERIAL_ACCOUNT_OPS.filter(op => Object.hasOwn(STANDALONE_ACCOUNT_OPS, op))).toEqual([]);
  });
});
