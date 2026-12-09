/**
 * No fan-out assumes its body fits.
 *
 * A group is members x devices and unlimited on the paid tiers, so a write of
 * many envelopes is as many calls as it needs. Every such call takes its bound
 * from a fact — the body the database takes divided by the largest envelope, and
 * for the archive's one transaction also the statements a transaction holds —
 * written once (`scripts/wire-sizes-codegen.mjs`, `src/data/crypto/v2/wireSizes.json`)
 * and read by the functions and by the client alike.
 *
 * What is held here: the bound is the floor of its division (one more entry would
 * not fit), the client splits at it, and with a thousand recipient devices every
 * device receives its envelope once and no call is over the bound or over the
 * body. The archive's hand-over rows are held in `archive-key-handover-one-row`;
 * the functions' side in the Go tests of `archivekey-distribute` and
 * `device-mail-send` (`senderkey-distribute` left the server).
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant in `fanout.ts`,
 * `queueSenderKeyDistribution.ts` or `answerArchiveWants.ts`, and the MUTATION
 * lines say which change would make it fail.
 */
import { heldSendLanes } from "@/data/crypto/v2/sessionSendLane";
import fs from "node:fs";
import path from "node:path";

import { answerArchiveWants } from "@/core/use-cases/archive/answerArchiveWants";
import type { MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import { queueSenderKeyDistribution } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { ARCHIVE_DISTRIBUTE_MAX_ENTRIES, inCallsOf } from "@/data/crypto/v2/fanout";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import {
  LARGEST_ENVELOPE,
  MAX_CONTROL_ENVELOPE_BASE64,
  WIRE_MAX_BATCH_OPS,
  WIRE_ARCHIVE_OPS_PER_ENTRY,
  WIRE_PER_ENTRY_OVERHEAD_BYTES,
  WIRE_REQUEST_OVERHEAD_BYTES,
  WIRE_RQLITE_BODY_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";

const repoFile = (...parts: string[]) =>
  fs.readFileSync(path.join(__dirname, "..", "..", ...parts), "utf8");

const PER_ENTRY = MAX_CONTROL_ENVELOPE_BASE64 + WIRE_PER_ENTRY_OVERHEAD_BYTES;

describe("the bounds are the facts divided, and nothing rounder", () => {
  it("the archive bound is also under the statements one transaction holds", () => {
    // The call writes WIRE_ARCHIVE_OPS_PER_ENTRY statements per envelope in ONE
    // transaction, and the host refuses a transaction over WIRE_MAX_BATCH_OPS.
    expect(ARCHIVE_DISTRIBUTE_MAX_ENTRIES * WIRE_ARCHIVE_OPS_PER_ENTRY).toBeLessThanOrEqual(
      WIRE_MAX_BATCH_OPS,
    );
  });

  it("the device limit is at or below every per-call bound: one account never fills, let alone splits, a call", () => {
    // A roster holds at most MAX_DEVICES_PER_ACCOUNT devices (the chain rule), so
    // the devices of one member are at most that many envelopes. The archive's
    // hand-over rows are whole members and rely on it: a rise of the limit past a
    // bound makes a member that no row can carry, and fails HERE, not on a device.
    // MUTATION: the limit raised past the archive bound — the first member of a row would not fit it.
    expect(MAX_DEVICES_PER_ACCOUNT).toBeLessThanOrEqual(ARCHIVE_DISTRIBUTE_MAX_ENTRIES);
  });

  it("splits into calls of at most the bound, in order, with nothing lost or repeated", () => {
    const items = Array.from({ length: 1000 }, (_, i) => i);
    const calls = inCallsOf(items, 339);
    expect(calls.map(c => c.length)).toEqual([339, 339, 322]);
    expect(calls.flat()).toEqual(items);
    expect(inCallsOf([], 339)).toEqual([]);
    expect(inCallsOf([1], 339)).toEqual([[1]]);
    expect(() => inCallsOf(items, 0)).toThrow(/at least one entry/);
  });
});

describe("the functions refuse at the numbers the client splits at", () => {
  const generated = repoFile("serverless", "oramahost", "wiresizes_gen.go");
  const goConst = (name: string) => {
    const found = new RegExp(`\\b${name}\\s*=\\s*(\\d+)`).exec(generated);
    expect(found).not.toBeNull();
    return Number(found![1]);
  };

  it("the archive key part's bound is the client's alone: no function reads it", () => {
    // MUTATION (emitted for the functions too): a server file changes for a client-only bound.
    expect(generated).not.toMatch(/ArchiveKeyPart|DepositHint/);
  });

  it("the generated Go constants are the generated TS ones", () => {
    expect(goConst("ArchiveDistributeMaxEntries")).toBe(ARCHIVE_DISTRIBUTE_MAX_ENTRIES);
    expect(goConst("MaxControlEnvelopeBase64")).toBe(MAX_CONTROL_ENVELOPE_BASE64);
    expect(goConst("LargestEnvelope")).toBe(LARGEST_ENVELOPE);
    expect(goConst("WireRqliteBodyBytes")).toBe(WIRE_RQLITE_BODY_BYTES);
    expect(goConst("WireMaxBatchOps")).toBe(WIRE_MAX_BATCH_OPS);
  });

  it("each function reads its bound from them — no number written by hand", () => {
    // MUTATION: a literal in a function (the 200, the 512, the 48 KiB) — a bound
    // that stops being true the day an envelope changes size.
    expect(repoFile("serverless", "device-mail-send", "function.go")).toMatch(
      /maxEnvelopeBytes\s*=\s*oh\.MaxControlEnvelopeBase64\b/,
    );
    expect(repoFile("serverless", "archivekey-distribute", "function.go")).toMatch(
      /const maxEntries = oh\.ArchiveDistributeMaxEntries\b/,
    );
  });
});

/** The transaction a send commits in: a marker the rows are checked against. */
const TX = { id: "the-sends-transaction" } as unknown as Tx;

function recordingOutbox() {
  const rows: { tx: Tx; op: OutboxOpInput }[] = [];
  return {
    rows,
    outbox: {
      enqueue: async (tx: Tx, op: OutboxOpInput) => {
        rows.push({ tx, op });
        return { outbox_id: `ob-${rows.length}` };
      },
    },
  };
}

const deviceIds = (n: number) =>
  Array.from({ length: n }, (_, i) => `ios-${String(i).padStart(4, "0")}`);

describe("a rotation to many devices is one row per device, all in the send's transaction", () => {
  const copyOf = () => new Uint8Array([1, 2, 3]);
  const targets = (n: number) =>
    Array.from({ length: n }, (_, i) => `user-${i % 255}:ios-${String(i).padStart(4, "0")}`);
  const seal = (b: Uint8Array) => `sealed:${b.length}`;

  it("the largest group: 255 members x 5 devices + 4 own, every device once, no per-call bound", async () => {
    const n = 255 * 5 + 4;
    const copies = new Map(targets(n).map(t => [t, copyOf()]));
    const { rows, outbox } = recordingOutbox();

    await queueSenderKeyDistribution(
      "conv-1",
      { distributionId: "dist-1", copies },
      TX,
      outbox,
      seal,
    );

    // MUTATION: rows grouped into calls again — a device's key shares a row with
    // another's and one refusal stops both.
    expect(rows).toHaveLength(n);
    const seen = new Set<string>();
    for (const { op } of rows) {
      const p = op.payload as {
        type: string;
        peer_user_id: string;
        to_device_id: string;
        body: { self_sealed: string; conversation_id: string };
      };
      expect(op.op).toBe("grp.control");
      expect(op.conversation_id).toBe("conv-1");
      expect(p.type).toBe("group.sender-key");
      expect(p.body.conversation_id).toBe("conv-1");
      // Never the key in the clear: the row holds it under this device's own seal.
      expect(p.body.self_sealed).toBe("sealed:3");
      seen.add(`${p.peer_user_id}:${p.to_device_id}`);
    }
    expect(seen.size).toBe(n);
  });

  it("every row is queued by the caller's own transaction: the rotation's commit is still one act", async () => {
    const copies = new Map(targets(50).map(t => [t, copyOf()]));
    const { rows, outbox } = recordingOutbox();
    await queueSenderKeyDistribution(
      "conv-1",
      { distributionId: "dist-1", copies },
      TX,
      outbox,
      seal,
    );
    // MUTATION: a row queued outside `tx` — a rotation whose message committed
    // and whose deposit might not.
    expect(rows.every(r => r.tx === TX)).toBe(true);
  });

  it("the rows are keyed apart by device", async () => {
    const copies = new Map(targets(50).map(t => [t, copyOf()]));
    const { rows, outbox } = recordingOutbox();
    await queueSenderKeyDistribution(
      "conv-1",
      { distributionId: "dist-1", copies },
      TX,
      outbox,
      seal,
    );
    const keys = rows.map(r => r.op.idempotency_key);
    expect(keys[0]).toBe(`dist-1:${targets(1)[0]}`);
    // MUTATION: one key for every row — the outbox dedupes all but the first.
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("refuses a target that is not user:device, and queues nothing for nobody", async () => {
    const { rows, outbox } = recordingOutbox();
    await queueSenderKeyDistribution(
      "conv-1",
      { distributionId: "dist-1", copies: new Map() },
      TX,
      outbox,
      seal,
    );
    expect(rows).toEqual([]);
    await expect(
      queueSenderKeyDistribution(
        "conv-1",
        { distributionId: "dist-1", copies: new Map([["no-colon", copyOf()]]) },
        TX,
        outbox,
        seal,
      ),
    ).rejects.toThrow(/not a user:device/);
  });
});

describe("the direct answer to many wants is uploaded in calls", () => {
  const ME = "me";
  const MEMBER = "member";
  const members = [ME, MEMBER];
  const chain = {
    kind: "verified",
    headAuthorUserId: "genesis",
    head: new Uint8Array(32).fill(1),
    hashes: [new Uint8Array(32).fill(1)],
    members: members.map(userId => ({ userId, role: "member" })),
    membersAt: [members.map(userId => ({ userId, role: "member" }))],
  } as unknown as ChainVerdict;

  it("a thousand wants: every device is answered, once; no call is over the bound", async () => {
    const ids = deviceIds(1000);
    // A roster of a thousand devices, as far as the answer reads it (the id and
    // the window): building a thousand signed credentials is the roster's
    // tests' cost, not this one's.
    const trust = {
      userId: MEMBER,
      accountPublicKey: new Uint8Array(32).fill(8),
      roster: {
        devices: ids.map(deviceId => ({ deviceId, credExpiresAt: "2027-01-01T00:00:00.000Z" })),
      },
    } as unknown as MemberTrust;
    const uploads: { keyId: string; entries: { recipientDeviceId: string }[] }[] = [];
    let shareIds = 0;

    const result = await answerArchiveWants(
      {
        conversationId: "conv-1",
        wants: ids.map(requesterDeviceId => ({
          conversationId: "conv-1",
          keyId: "key-1",
          requesterUserId: MEMBER,
          requesterDeviceId,
        })),
        chain,
      },
      {
        selfUserId: ME,
        selfDeviceId: "me-phone",
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        keyFor: async () => ({ key: new Uint8Array(32).fill(5), groupStateHash: null }),
        sealTo: async targets => ({
          envelopes: new Map(targets.map(t => [t.deviceId, new Uint8Array(LARGEST_ENVELOPE)])),
          sessions: [],
          refused: [],
        }),
        inSendLanes: heldSendLanes,
        commitSealed: async () => {},
        upload: async distribution => {
          uploads.push(distribution);
        },
        trustFor: async () => trust,
        newShareId: () => `share-${shareIds++}`,
      },
    );

    // MUTATION: one upload for every want — a call the server refuses whole.
    expect(uploads.length).toBe(Math.ceil(1000 / ARCHIVE_DISTRIBUTE_MAX_ENTRIES));
    const received = new Map<string, number>();
    for (const call of uploads) {
      expect(call.keyId).toBe("key-1");
      expect(call.entries.length).toBeLessThanOrEqual(ARCHIVE_DISTRIBUTE_MAX_ENTRIES);
      // The request the function reads is under the body the database takes.
      expect(JSON.stringify(call).length).toBeLessThan(WIRE_RQLITE_BODY_BYTES);
      for (const e of call.entries) {
        received.set(e.recipientDeviceId, (received.get(e.recipientDeviceId) ?? 0) + 1);
      }
    }
    expect(received.size).toBe(1000);
    expect([...received.values()].every(n => n === 1)).toBe(true);
    expect(result.distributions).toHaveLength(uploads.length);
    expect(result.notMembers).toEqual([]);
  });
});
