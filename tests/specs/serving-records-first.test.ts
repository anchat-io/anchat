/**
 * A device starts serving its account with the account records' first listing
 * COMMITTED, and only then registers and pulls its mailbox. The door pool's fill starts once the
 * mailbox is registered, beside the first pull and never awaited by it.
 *
 * The XR, admitted as a new device of the Pixel's account, pulled its
 * waiting deposits (register, then `puller.pull("register")`) before
 * `accountRecords.start()` listed the records that lay its DM chats. A receipt for a DM it did
 * not hold yet was dropped for good (`dm.event_dropped {type: receipt, reason:
 * DM_UNKNOWN_CONVERSATION}`); the chats came minutes later.
 *
 * STANDING IN (stated): the records server (a map, as in new-own-device-relations.test.ts);
 * the mailbox's serving, a double that reads, at the moment it would pull, what the DM event
 * applier asks (`heldDm`: a DIRECT conversation with its other party). The records are the
 * real `AccountRecordSync` over a real LocalDb; the order is the real `serveInOrder`,
 * which the composition root's serving job calls (held by reading the source, below).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContactBody } from "@/data/crypto/v2/accountRecord";
import { projectDm } from "@/core/use-cases/dm/dmRelation";
import type { Tx } from "@/infrastructure/db";
import { serveInOrder } from "@/infrastructure/delivery/servingOrder";
import { RpcError, type OutboxRow, type RpcClient } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";

const A = "user-a-0000000000000000000000000001";
const B = "user-b-0000000000000000000000000002";
const DM = "dm-ab-0000-4000-8000-000000000001";

/** The server's `account-records.*`; `failLists` refuses that many listings first. */
function recordServer(): Pick<RpcClient, "invoke"> & { failLists: number } {
  const rows = new Map<string, { version: number; blob: string }>();
  const server = {
    failLists: 0,
    invoke: (async (op: string, p: Record<string, unknown>) => {
      if (op === "account-record.put") {
        const id = p.record_id as string;
        const cur = rows.get(id);
        if ((cur?.version ?? 0) !== p.expected_version) throw new Error("version conflict");
        const version = (cur?.version ?? 0) + 1;
        rows.set(id, { version, blob: p.blob as string });
        return { version };
      }
      if (op === "account-records.list") {
        if (server.failLists > 0) {
          server.failLists -= 1;
          throw new RpcError({ code: "SERVER_ERROR", message: "unavailable", retryable: true });
        }
        const after = (p.after_record_id as string | undefined) ?? "";
        const ids = [...rows.keys()].filter(id => id > after).sort();
        const page = ids.slice(0, p.limit as number);
        return {
          records: page.map(id => ({ record_id: id, ...rows.get(id)! })),
          more: ids.length > page.length,
        };
      }
      throw new Error(`unexpected ${op}`);
    }) as unknown as RpcClient["invoke"],
  };
  return server;
}

async function flushRecords(f: LocalDbFixture, h: RecordsHarness): Promise<void> {
  const rows = f.raw
    .prepare(`SELECT * FROM outbox WHERE op = 'account-record.put' AND status = 'PENDING'`)
    .all() as unknown as OutboxRow[];
  for (const row of rows) {
    await h.sync.send(row);
    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
  }
}

/** What the DM event applier asks of a deposit (`heldDm`): the DIRECT conversation and its peer. */
const heldDmPeer = (f: LocalDbFixture): unknown =>
  f.raw
    .prepare(
      `SELECT c.conversation_type AS type,
              (SELECT cp.user_id FROM conversation_participants cp
                WHERE cp.conversation_id = c.conversation_id AND cp.user_id != ?) AS peer
         FROM conversations c WHERE c.conversation_id = ?`,
    )
    .get(A, DM) ?? null;

/** The Pixel: an active DM with B, its record on the server. */
async function pixelWithDm(server: Pick<RpcClient, "invoke">): Promise<LocalDbFixture> {
  const f1 = await makeLocalDb();
  const a1 = makeRecords(f1, { userId: A, deviceId: "device-pixel", rpc: server });
  const contact = {
    conversation_id: DM,
    generation: 1,
    state: "active",
    state_at: 1_700_000_000_000,
    doors_from_peer: [],
    doors_to_peer: [],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  } as ContactBody;
  await f1.db.runInTransaction(async tx => {
    await a1.sync.put("contact", B, contact, tx);
    await projectDm(tx as Tx, {
      selfUserId: A,
      peerUserId: B,
      conversationId: DM,
      state: "active",
      at: new Date(contact.state_at).toISOString(),
    });
  });
  await flushRecords(f1, a1);
  return f1;
}

/**
 * The mailbox's serving: what the first pull would find, read when it would pull, and the order
 * of the register, the pool's fill and the pull. `failRegister`: the register refuses once.
 */
function mailboxDouble(f: LocalDbFixture) {
  const pulls: unknown[] = [];
  const steps: string[] = [];
  const mailbox = {
    pulls,
    steps,
    failRegister: false,
    register: async () => {
      steps.push("register asked");
      // An answer of the server: the fill must wait for it, not only for the ask.
      await Promise.resolve();
      if (mailbox.failRegister) {
        mailbox.failRegister = false;
        throw new RpcError({
          code: "SERVER_ERROR",
          message: "register unavailable",
          retryable: true,
        });
      }
      steps.push("registered");
    },
    firstPull: async () => {
      steps.push("pull");
      pulls.push(heldDmPeer(f));
    },
  };
  const doors = { fill: () => void steps.push("fill") };
  return { mailbox, doors };
}

describe("serving lists the account records before the first mailbox pull", () => {
  it("the first pull of a device added to the account finds the DM its records lay", async () => {
    const server = recordServer();
    const f1 = await pixelWithDm(server);
    const f2 = await makeLocalDb();
    const xr = makeRecords(f2, { userId: A, deviceId: "device-xr", rpc: server });
    const { mailbox, doors } = mailboxDouble(f2);

    await serveInOrder({ records: xr.sync, delivery: mailbox, doors });

    // MUTATION (pull first, as before): the pull finds no conversation, and the receipt for
    // it is DM_UNKNOWN_CONVERSATION — dropped for good.
    expect(mailbox.pulls).toEqual([{ type: "DIRECT", peer: B }]);
    await f1.close();
    await f2.close();
  });

  it("a listing that fails registers and pulls nothing, and the next serving run lists again", async () => {
    const server = recordServer();
    const f1 = await pixelWithDm(server);
    const f2 = await makeLocalDb();
    const xr = makeRecords(f2, { userId: A, deviceId: "device-xr", rpc: server });
    const { mailbox, doors } = mailboxDouble(f2);

    server.failLists = 1;
    // MUTATION (the listing's failure swallowed): the run goes on to a pull with no DM held.
    await expect(serveInOrder({ records: xr.sync, delivery: mailbox, doors })).rejects.toThrow(
      "unavailable",
    );
    expect(mailbox.pulls).toEqual([]);
    expect(mailbox.steps).toEqual([]);
    expect(heldDmPeer(f2)).toBeNull();

    // The next admitted run: the failed listing was forgotten (`ensureListed`), so it lists.
    await serveInOrder({ records: xr.sync, delivery: mailbox, doors });
    expect(mailbox.pulls).toEqual([{ type: "DIRECT", peer: B }]);
    await f1.close();
    await f2.close();
  });
});

describe("the pool's fill at the start", () => {
  it("starts once the register is answered, before the first pull, and never after a failed register", async () => {
    const server = recordServer();
    const f1 = await pixelWithDm(server);
    const f2 = await makeLocalDb();
    const xr = makeRecords(f2, { userId: A, deviceId: "device-xr", rpc: server });
    const { mailbox, doors } = mailboxDouble(f2);

    mailbox.failRegister = true;
    // MUTATION (the fill started with the register's ask): a new device's pool record reaches
    // its siblings before its mailbox exists, and the failed register still filled.
    await expect(serveInOrder({ records: xr.sync, delivery: mailbox, doors })).rejects.toThrow(
      "register unavailable",
    );
    expect(mailbox.steps).toEqual(["register asked"]);

    mailbox.steps.length = 0;
    await serveInOrder({ records: xr.sync, delivery: mailbox, doors });
    expect(mailbox.steps).toEqual(["register asked", "registered", "fill", "pull"]);
    await f1.close();
    await f2.close();
  });
});

describe("the composition root's serving job", () => {
  const root = readFileSync(
    join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
    "utf8",
  );
  const serving = root.slice(
    root.indexOf("const unwireMailboxServing"),
    root.indexOf("const unwireDoorPassOnLostDevice"),
  );

  it("builds the relations, then lists the records and serves the mailbox through the one order", () => {
    expect(serving.length).toBeGreaterThan(0);
    const relations = serving.indexOf("await buildRelations()");
    const ordered = serving.indexOf("await serveInOrder({\n          records: accountRecords,");
    expect(relations).toBeGreaterThan(-1);
    expect(ordered).toBeGreaterThan(relations);
    // MUTATION: `await delivery.serving()` called here again, ahead of the listing.
    expect(serving).not.toContain("delivery.serving()");
    // The prune keeps its place, after the mailbox serves.
    expect(serving.indexOf("accountRecords.start()")).toBeGreaterThan(ordered);
  });

  it("a failed run says so and hands the waiting DM rows back", () => {
    expect(serving).toContain('logStepFailure("mailbox.serving_failed"');
    expect(serving).toContain("settleRelationsWaiters(false)");
    // No fill comes from a failed run: a person's gate stops waiting for one.
    expect(serving).toContain("poolFill.servingFailed()");
  });

  it("says a fill is coming as the run's first step, before the relations are built", () => {
    // MUTATION: the flag set when the relations are built — a push wake's own pull builds them
    // with no serving run behind it, and its first page waits for a fill nobody starts.
    const started = serving.indexOf("poolFill.servingStarted();");
    expect(started).toBeGreaterThan(-1);
    expect(started).toBeLessThan(serving.indexOf("await buildRelations()"));
    expect(
      root.slice(root.indexOf("const buildRelations"), root.indexOf("const unwireDirectory")),
    ).not.toContain("poolFill.servingStarted");
  });
});
