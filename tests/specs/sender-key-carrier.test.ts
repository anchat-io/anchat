/**
 * The carrier of a private group's sender keys: what a
 * `group.sender-key` row plans, what its refusal records, what an arrived key does.
 */
import { logger } from "@/infrastructure/logger";
import {
  groupControlPlanner,
  registerSenderKeyCarrier,
  senderKeyApplier,
  senderKeyRowOf,
  SenderKeyRowMalformedError,
} from "@/infrastructure/delivery/senderKeyCarrier";
import { queueSenderKeyDistribution } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { LABEL_SENDER_KEY_DISTRIBUTION, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { encodeDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { decodeDmEvent } from "@/data/crypto/v2/dmEvent";
import { SENDER_KEY_LANDED } from "@/infrastructure/delivery/senderKeyLanded";
import type { Tx } from "@/infrastructure/db";

const TX = {} as Tx;

async function queuedRow(): Promise<OutboxRow> {
  let payload = "";
  await queueSenderKeyDistribution(
    "g-1",
    { distributionId: "d1", copies: new Map([["bob:bob-phone", new Uint8Array([1, 2])]]) },
    TX,
    {
      enqueue: async (_tx, op) => {
        payload = JSON.stringify(op.payload);
        return { outbox_id: "o1" };
      },
    },
    b => `sealed:${b.length}`,
  );
  return { op: "grp.control", payload } as OutboxRow;
}

function carrier() {
  const refused: unknown[][] = [];
  const delegated: string[] = [];
  const deps = {
    openSelfSealed: (s: string) => new Uint8Array(s === "sealed:2" ? [1, 2] : [0]),
    recipients: { markRefused: async (...a: unknown[]) => void refused.push(a) },
    nowIso: () => "T",
    others: {
      plan: async (row: OutboxRow) => {
        delegated.push(row.payload);
        throw new Error("others");
      },
      onPeerJobsSettled: async () => void delegated.push("settled"),
    },
  };
  return { refused, delegated, planner: groupControlPlanner(deps as never), deps };
}

it("plans one device's key, sealed under the device's own seal in the row and opened only at the plan", async () => {
  const row = await queuedRow();
  expect(JSON.parse(row.payload).body.self_sealed).toBe("sealed:2");
  const plan = await carrier().planner.plan(row, TX);
  expect(plan.toDevice).toEqual({ userId: "bob", deviceId: "bob-phone" });
  expect(plan.peers).toEqual(["bob"]);
  expect(plan.ownCopy).toBe(false);
  expect(plan.event.conversationId).toBe("g-1");
  // Read back by the REAL decoder the receiving device runs, not a stub (the stubbed codec hid a writer the DM codec refused and a reader that
  // parsed the key as JSON — no sender key ever reached a member).
  const read = decodeDmEvent(plan.event.body, 1) as {
    type: string;
    eventId: string;
    conversationId: string;
    inner: Uint8Array | null;
  };
  expect(read.type).toBe("group.sender-key");
  expect(read.eventId).toBe(plan.event.eventId);
  expect(read.conversationId).toBe("g-1");
  expect(Array.from(read.inner ?? [])).toEqual([1, 2]);
});

it("hands every other control type to its owner, and refuses a malformed key row by name", async () => {
  const c = carrier();
  const other = {
    op: "grp.control",
    payload: JSON.stringify({ type: "group.introduce" }),
  } as OutboxRow;
  await expect(c.planner.plan(other, TX)).rejects.toThrow("others");
  expect(c.delegated).toHaveLength(1);
  expect(() =>
    senderKeyRowOf({ op: "grp.control", payload: JSON.stringify({ type: "group.sender-key" }) }),
  ).toThrow(SenderKeyRowMalformedError);
  expect(senderKeyRowOf({ op: "dm.send", payload: "{}" })).toBeNull();
});

it("a refused key marks the device owed again; a sent one does not", async () => {
  const row = await queuedRow();
  const c = carrier();
  await c.planner.onPeerJobsSettled(row, "sent", TX);
  expect(c.refused).toEqual([]);
  await c.planner.onPeerJobsSettled(row, "refused", TX);
  // MUTATION: nothing recorded — the device is never handed the key again.
  expect(c.refused).toEqual([["g-1", "bob", "bob-phone", "T", TX]]);
});

describe("an arrived key", () => {
  const dist = encodeDistribution({
    groupId: "g-1",
    epoch: 1,
    senderUserId: "bob",
    senderDeviceId: "bob-phone",
    chainKey: new Uint8Array(32),
    signingPublicKey: new Uint8Array(32),
    messageNumber: 0,
    groupStateHash: new Uint8Array(32).fill(7),
  });
  const event = (inner: Uint8Array | null) =>
    ({
      conversationId: "g-1",
      sender: { userId: "bob", deviceId: "bob-phone" },
      body: { inner },
    }) as never;
  function apply(chainHashes: Uint8Array[]) {
    const log: string[] = [];
    const applier = senderKeyApplier({
      keys: { loadPeer: async () => null, save: async () => void log.push("saved") },
      chainFor: async () => ({
        kind: "verified",
        head: chainHashes[0],
        hashes: chainHashes,
        members: [{ userId: "bob" }],
        membersAt: [[{ userId: "bob" }]],
        headAuthorUserId: "bob",
      }),
      askForState: async () => void log.push("asked"),
      keyLanded: () => void log.push("landed"),
      afterCommit: (_tx: unknown, work: () => void) => work(),
    } as never);
    return { log, applier };
  }

  const inner = sealLabelled(LABEL_SENDER_KEY_DISTRIBUTION, dist, 1);

  it("is stored and wakes the reopen after the commit", async () => {
    const { log, applier } = apply([new Uint8Array(32).fill(7)]);
    const emitted: Array<{ topic: string; payload: unknown }> = [];
    const tx = { emit: (topic: string, payload: unknown) => void emitted.push({ topic, payload }) };
    await applier.apply(event(inner), tx as never);
    expect(log).toEqual(["saved", "landed"]);
    // MUTATION: not emitted — the sender's messages that came ahead of the key wait ten
    // minutes.
    expect(emitted).toEqual([
      {
        topic: SENDER_KEY_LANDED,
        payload: { userId: "bob", groupId: "g-1", senderDeviceId: "bob-phone", epoch: 1 },
      },
    ]);
  });

  it("naming a state not reached yet asks the pipeline to keep it and asks for the state, never drops it", async () => {
    const { log, applier } = apply([new Uint8Array(32).fill(1)]);
    const result = await applier.apply(event(inner), TX);
    // MUTATION: refused instead of parked, or parked with nothing returned — the pipeline files
    // the event as applied and the key is lost for the whole epoch (the mailbox holds no copy).
    expect(result).toEqual({ park: "group-state-ahead" });
    expect(log).toEqual(["asked"]);
  });

  it("the park says what the key named and where this device stands", async () => {
    const info = jest.spyOn(logger, "info");
    const { applier } = apply([new Uint8Array(32).fill(1)]);
    await applier.apply(event(inner), TX);
    // A distribution with no rev, a chain with no log: absent is null, never 0.
    // MUTATION (the fields left out): the park says nothing of the rev it waits for.
    expect(info).toHaveBeenCalledWith("groupCrypto.sender_key_parked", {
      conversationId: "g-1",
      from: "bob",
      named_rev: null,
      tail_rev: null,
      hash_is_current: false,
    });
    info.mockRestore();
  });

  it("a control that carries no bytes is logged and does not stop the page", async () => {
    const { log, applier } = apply([]);
    await applier.apply(event(null), TX);
    expect(log).toEqual([]);
  });
});

it("registers one grp.control router and the key applier", () => {
  const ops: string[] = [];
  const events: string[] = [];
  registerSenderKeyCarrier(
    {
      registerDeliveryOp: op => void ops.push(op),
      registerDeliveryEvent: t => void events.push(t),
    },
    { ...(carrier().deps as object), afterCommit: () => {} } as never,
  );
  expect(ops).toEqual(["grp.control"]);
  expect(events).toEqual(["group.sender-key"]);
});
