/**
 * A write that sets a state waits for the earlier write of the same state
 * (a retried setting included).
 *
 * The server applies a mute and its unmute, a setting and its next change, in
 * the order they ARRIVE (`conversation-mute` is an unguarded upsert,
 * `conversation-unmute` a delete), and the router keeps the socket's order for
 * them on the assumption that the outbox never sends a later one before an
 * earlier one has settled. It did: a retryable failure sent the row back to
 * PENDING with a backoff, the selector skipped it, and the next write of the
 * same thing went ahead — then the older landed last and won.
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport is
 * scripted, and it models the server as the unguarded writers are: the last
 * write to ARRIVE is the state.
 */
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import {
  DM_CONTROL_TYPES,
  DM_CONTROL_UNORDERED,
  DM_UNORDERED,
  ORDERED_OPS,
  PAIR_CODE_ORDER_KEY,
  UNORDERED,
  orderKeyOf,
} from "@/infrastructure/sync/outboxOrder";
import { DELIVERY_OPS, isDeliveryOp } from "@/infrastructure/delivery/interfaces";
import { RpcError } from "@/infrastructure/sync/types";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 1_500) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  server = makeServer();
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

type Payload = Record<string, unknown>;
type Write = { op: string; payload: Payload; conversationId?: string };

/**
 * The server as the unguarded writers are. `landed` is the order the writes
 * ARRIVED in, which is the order they were applied; `state` is what the last
 * write to a key left. `fail` scripts a retryable refusal on a write's first
 * attempt(s), keyed by its idempotency key — the write does not land.
 * `landThenLoseAnswer` is the other failure: it LANDS and the answer is lost.
 */
function makeServer() {
  const landed: string[] = [];
  const state = new Map<string, unknown>();
  const fail = new Map<string, number>();
  const landThenLoseAnswer = new Set<string>();
  // A sealed device mail goes out as its wire alone (mail id, recipient, kind, envelope):
  // its label is the mail id, the thing it sets the device it tells, its value the mail.
  const labelOf = (op: string, payload: Payload) =>
    `${op}#${String("tag" in payload ? payload.tag : payload.mail_id)}`;
  return {
    landed,
    state,
    fail(key: string, times = 1) {
      fail.set(key, times);
    },
    loseAnswerOf(key: string) {
      landThenLoseAnswer.add(key);
    },
    invoke: async (op: string, payload: Payload, opts?: { idempotencyKey?: string }) => {
      const key = opts?.idempotencyKey ?? "";
      const left = fail.get(key) ?? 0;
      if (left > 0) {
        fail.set(key, left - 1);
        throw new RpcError({ code: "STORAGE_ERROR", message: "transient", retryable: true });
      }
      landed.push(labelOf(op, payload));
      state.set(
        String("thing" in payload ? payload.thing : payload.recipient_device_id),
        "value" in payload ? payload.value : payload.mail_id,
      );
      if (landThenLoseAnswer.delete(key)) {
        throw new RpcError({
          code: "NOT_CONNECTED",
          message: "answer lost",
          retryable: true,
          details: { answerLost: true },
        });
      }
      return {};
    },
  };
}
let server: ReturnType<typeof makeServer>;

async function enqueue(w: Write & { key: string }): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: w.op,
      idempotency_key: w.key,
      payload: w.payload,
      conversation_id: w.conversationId,
    }),
  );
  return outbox_id;
}

function startFlusher(opts: { maxAttempts?: number; repo?: OutboxRepository } = {}) {
  const repo = opts.repo ?? outbox;
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox: repo,
      db: f.db,
      // Every call is sent: a failure spends its attempt.
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
      // A profile publish is sent by the publisher, not through `rpc.invoke`; the
      // scripted server stands for the call it makes (the order is what is under test).
      publishProfile: (row: { op: string; payload: string; idempotency_key: string }) =>
        server.invoke(row.op, JSON.parse(row.payload), { idempotencyKey: row.idempotency_key }),
      // The avatar's upload runs beside the pass and settles its own row (`runAvatarUpload`); the
      // scripted server stands for the storage call it makes.
      runAvatarUpload: async (input: {
        row: { op: string; payload: string; idempotency_key: string; outbox_id: string };
      }) => {
        await server.invoke(input.row.op, JSON.parse(input.row.payload), {
          idempotencyKey: input.row.idempotency_key,
        });
        await repo.markSynced(input.row.outbox_id);
        return "uploaded";
      },
      // Likewise an account record's compare-and-set (its sync).
      accountRecords: {
        send: (row: { op: string; payload: string; idempotency_key: string }) =>
          server.invoke(row.op, JSON.parse(row.payload), { idempotencyKey: row.idempotency_key }),
      },
      // Likewise the keyring's own read-modify-write.
      publishKeyring: (row: { op: string; payload: string; idempotency_key: string }) =>
        server.invoke(row.op, JSON.parse(row.payload), { idempotencyKey: row.idempotency_key }),
      rpc: {
        invoke: server.invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: opts.maxAttempts ?? 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

type Row = { status: string; attempts: number; terminal: number; next_attempt_at: string | null };
const rowOf = (id: string) =>
  f.raw
    .prepare(`SELECT status, attempts, terminal, next_attempt_at FROM outbox WHERE outbox_id = ?`)
    .get(id) as Row;
const elapse = (id: string) =>
  f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(id);
const statusOf = (id: string) => rowOf(id).status;

// -----------------------------------------------------------------------------
// The ticket's own reproduction
// -----------------------------------------------------------------------------

describe("a later write of a state never overtakes an earlier one that failed retryably", () => {
  const grant: Write = {
    op: "conversation.privacy-exception-set",
    conversationId: "c1",
    payload: {
      conversation_id: "c1",
      user_id: "member",
      ghost_trail_exempt: 1,
      thing: "c1/member/ghost",
      value: 1,
      tag: "grant",
    },
  };
  const revoke: Write = {
    ...grant,
    payload: { user_id: "me", ...grant.payload, ghost_trail_exempt: 0, value: 0, tag: "revoke" },
  };

  it("grant fails once, the revoke is queued behind it: the revoke waits, and the exception ends revoked", async () => {
    const g = await enqueue({ ...grant, key: "c1:t1" });
    server.fail("c1:t1");
    await startFlusher();
    await until(() => rowOf(g).attempts === 1);
    // The revoke is decided while the grant sits in backoff.
    const r = await enqueue({ ...revoke, key: "c1:t2" });
    flusher!.kick();
    await sleep(60);

    // MUTATION: the selector's NOT EXISTS removed — the revoke is due and sent
    // while the grant waits, and lands first (the ticket's [0] then [0, 1]).
    expect(server.landed).toEqual([]);
    expect(statusOf(r)).toBe("PENDING");
    expect(rowOf(r).attempts).toBe(0);

    elapse(g);
    flusher!.kick();
    await until(() => statusOf(g) === "SYNCED" && statusOf(r) === "SYNCED");

    expect(server.landed).toEqual([
      "conversation.privacy-exception-set#grant",
      "conversation.privacy-exception-set#revoke",
    ]);
    // The older decision no longer wins.
    expect(server.state.get("c1/member/ghost")).toBe(0);
  });

  it("both queued at once, the grant failing on its first attempt: same order, nothing skipped", async () => {
    const g = await enqueue({ ...grant, key: "c1:t1" });
    const r = await enqueue({ ...revoke, key: "c1:t2" });
    server.fail("c1:t1");
    await startFlusher();
    await until(() => rowOf(g).attempts === 1);
    await sleep(40);
    expect(server.landed).toEqual([]);
    elapse(g);
    flusher!.kick();
    await until(() => statusOf(r) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["grant", "revoke"]);
  });

  it("a write queued after the older one landed is not held at all", async () => {
    const g = await enqueue({ ...grant, key: "c1:t1" });
    await startFlusher();
    await until(() => statusOf(g) === "SYNCED");
    const r = await enqueue({ ...revoke, key: "c1:t2" });
    flusher!.kick();
    await until(() => statusOf(r) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["grant", "revoke"]);
  });
});

// -----------------------------------------------------------------------------
// Every state the outbox sets
// -----------------------------------------------------------------------------

const w = (op: string, payload: Payload, conversationId?: string): Write => ({
  op,
  conversationId,
  payload,
});

/** A change notice already sealed (its envelope in the row): a retry resends exactly it. */
const notice = (mailId: string): Payload => ({
  mail_id: mailId,
  recipient_user_id: "bob",
  recipient_device_id: "bob-1",
  kind: "profile.changed",
  profile: { epoch: 1 },
  envelope: "AgkJ",
  thing: "bob-1",
  value: mailId,
});

/** A profile grant already sealed to one device at an epoch. */
const grant = (mailId: string, epoch: number): Payload => ({
  mail_id: mailId,
  recipient_user_id: "bob",
  recipient_device_id: "bob-1",
  kind: "profile.grant",
  profile: { epoch, tier: 1, recorded_at: "2026-11-05T10:00:00.000Z" },
  envelope: "AgkJ",
  thing: "bob-1",
  value: mailId,
});

/** [name, older, newer]: two writes of the same thing, the newer undoing or replacing the older. */
const PAIRS: Array<[string, Write, Write]> = [
  [
    "a Ghost Trail exception granted, then revoked",
    w(
      "conversation.privacy-exception-set",
      {
        conversation_id: "c1",
        user_id: "u2",
        ghost_trail_exempt: 1,
        thing: "c1/u2/ghost",
        value: 1,
        tag: "a",
      },
      "c1",
    ),
    w(
      "conversation.privacy-exception-set",
      {
        conversation_id: "c1",
        user_id: "u2",
        ghost_trail_exempt: 0,
        thing: "c1/u2/ghost",
        value: 0,
        tag: "b",
      },
      "c1",
    ),
  ],
  [
    "a setting, then the same setting again",
    w("user-settings.update", { user_id: "me", thing: "s/theme", value: "dark", tag: "a" }),
    w("user-settings.update", { user_id: "me", thing: "s/theme", value: "light", tag: "b" }),
  ],
  [
    "a profile field, then the same field again",
    w("profile.publish", { user_id: "me", thing: "p/name", value: "A", tag: "a" }),
    w("profile.publish", { user_id: "me", thing: "p/name", value: "B", tag: "b" }),
  ],
  [
    // The own avatar's upload runs beside the pass (the outbox's upload path); the same
    // SQL holds a newer upload behind an older one that is waiting in backoff.
    "the own avatar uploaded, then uploaded again",
    w("avatar.upload", { user_id: "me", thing: "p/avatar", value: "A", tag: "a" }),
    w("avatar.upload", { user_id: "me", thing: "p/avatar", value: "B", tag: "b" }),
  ],
  [
    "the own-device keyring, then the keyring again",
    w("keyring.publish", { user_id: "me", thing: "k/ring", value: "A", tag: "a" }),
    w("keyring.publish", { user_id: "me", thing: "k/ring", value: "B", tag: "b" }),
  ],
  [
    "a rename, then the same rename again",
    w("username.set", { user_id: "me", thing: "p/username", value: "A", tag: "a" }),
    w("username.set", { user_id: "me", thing: "p/username", value: "B", tag: "b" }),
  ],
  [
    // The pair code is a value of its own, apart from the settings.
    "a pair code rotated, then rotated again",
    w("user-settings.rotate-stealth-code", { user_id: "me", thing: "s/code", value: 1, tag: "a" }),
    w("user-settings.rotate-stealth-code", { user_id: "me", thing: "s/code", value: 2, tag: "b" }),
  ],
  [
    "a pair code rotated, then cleared with Invite Only switched off",
    w("user-settings.rotate-stealth-code", { user_id: "me", thing: "s/code", value: 1, tag: "a" }),
    w("user-settings.update", {
      user_id: "me",
      changes: { invite_code: null },
      thing: "s/code",
      value: null,
      tag: "b",
    }),
  ],
  [
    // The development tier switch (devnet example-ns only): the last to land is the tier.
    "the account's tier switched, then switched again",
    w("subscription.tier-switch", { user_id: "me", thing: "tier", value: "VIP", tag: "a" }),
    w("subscription.tier-switch", { user_id: "me", thing: "tier", value: "FREE", tag: "b" }),
  ],
  [
    "a device renamed twice",
    w("device.rename", { device_id: "d1", thing: "d1/name", value: "A", tag: "a" }),
    w("device.rename", { device_id: "d1", thing: "d1/name", value: "B", tag: "b" }),
  ],
  [
    "a conversation's details changed twice",
    w(
      "conversation.update",
      { conversation_id: "c1", thing: "c1/title", value: "A", tag: "a" },
      "c1",
    ),
    w(
      "conversation.update",
      { conversation_id: "c1", thing: "c1/title", value: "B", tag: "b" },
      "c1",
    ),
  ],
  [
    "a room renamed, then deleted",
    w("room.update", { room_id: "r1", thing: "r1", value: "named", tag: "a" }, "g1"),
    w("room.delete", { room_id: "r1", thing: "r1", value: null, tag: "b" }, "g1"),
  ],
  [
    "a member promoted, then demoted",
    w(
      "participant.promote",
      { conversation_id: "g1", target_user_id: "u2", thing: "g1/u2", value: "ADMIN", tag: "a" },
      "g1",
    ),
    w(
      "participant.demote",
      { conversation_id: "g1", target_user_id: "u2", thing: "g1/u2", value: "MEMBER", tag: "b" },
      "g1",
    ),
  ],
  [
    "a person banned from a group, then unbanned",
    w(
      "group.ban",
      { conversation_id: "g1", user_id: "u2", thing: "g1/u2/ban", value: "banned", tag: "a" },
      "g1",
    ),
    w(
      "group.unban",
      { conversation_id: "g1", user_id: "u2", thing: "g1/u2/ban", value: null, tag: "b" },
      "g1",
    ),
  ],
  [
    "a message pinned, then unpinned",
    w(
      "message.pin",
      { message_id: "m1", conversation_id: "c1", thing: "pin/m1", value: 1, tag: "a" },
      "c1",
    ),
    w(
      "message.unpin",
      { message_id: "m1", conversation_id: "c1", thing: "pin/m1", value: 0, tag: "b" },
      "c1",
    ),
  ],
  [
    "a message edited twice",
    w(
      "message.edit",
      { message_id: "m1", conversation_id: "c1", thing: "m1/body", value: "v1", tag: "a" },
      "c1",
    ),
    w(
      "message.edit",
      { message_id: "m1", conversation_id: "c1", thing: "m1/body", value: "v2", tag: "b" },
      "c1",
    ),
  ],
  [
    // A notice sealed before a later publish carries the older version;
    // device-mail-send keeps the LAST notice to arrive, so the older must not land second.
    "two profile change notices to one device, each sealed at its send",
    w("device-mail.send", notice("a")),
    w("device-mail.send", notice("b")),
  ],
  [
    // Device-mail-send keeps the LAST grant to arrive from this device to
    // that one, so a grant sealed at an older epoch must not land after the newer one.
    "two profile grants to one device, rotated between",
    w("device-mail.send", grant("a", 8)),
    w("device-mail.send", grant("b", 9)),
  ],
  // A block and its unblock set one value, per kind of block: a person's, a group's, a
  // person's calls — the same pair in each, the key is the value.
  // A person block is the account's own record (no op). The presence flags of the
  // account's doors are one value. The call grant key is gone.
  [
    "presence hidden through a door, then shown",
    w("door.presence-flags", { show: [], hide: ["d1"], thing: "flags", value: 0, tag: "a" }),
    w("door.presence-flags", { show: ["d1"], hide: [], thing: "flags", value: 1, tag: "b" }),
  ],
  [
    "a group blocked, then unblocked",
    w(
      "block.group",
      { user_id: "me", conversation_id: "g1", thing: "block/g/g1", value: 1, tag: "a" },
      "g1",
    ),
    w(
      "block.group-remove",
      { user_id: "me", conversation_id: "g1", thing: "block/g/g1", value: 0, tag: "b" },
      "g1",
    ),
  ],
  [
    // A person's calls blocked is a record and the doors' ring flags.
    "a person's calls blocked, then unblocked: the doors handed to them silenced, then ringing",
    w("door.ring-flags", { ring: [], silence: ["d1"], thing: "ring", value: 0, tag: "a" }),
    w("door.ring-flags", { ring: ["d1"], silence: [], thing: "ring", value: 1, tag: "b" }),
  ],
  [
    "calls turned off, then on again",
    w("mailbox.rings-off", { off: true, thing: "rings-off", value: 1, tag: "a" }),
    w("mailbox.rings-off", { off: false, thing: "rings-off", value: 0, tag: "b" }),
  ],
  [
    "an account record put, then deleted",
    w("account-record.put", { record_id: "r1", thing: "record/r1", value: 1, tag: "a" }),
    w("account-record.delete", { record_id: "r1", thing: "record/r1", value: 0, tag: "b" }),
  ],
  [
    "the account's intro records published twice",
    w("directory.publish", { record: { form: "code" }, thing: "directory/me", value: 1, tag: "a" }),
    w("directory.publish", { record: { form: "code" }, thing: "directory/me", value: 2, tag: "b" }),
  ],
  [
    "a reaction added, then removed",
    w(
      "reaction.add",
      { message_id: "m1", conversation_id: "c1", thing: "m1/react", value: 1, tag: "a" },
      "c1",
    ),
    w(
      "reaction.remove",
      { message_id: "m1", conversation_id: "c1", thing: "m1/react", value: 0, tag: "b" },
      "c1",
    ),
  ],
];

describe("every state-setting op keeps its own history in order", () => {
  it.each(PAIRS)("%s", async (_name, older, newer) => {
    const a = await enqueue({ ...older, key: "k-a" });
    server.fail("k-a");
    await startFlusher();
    await until(() => rowOf(a).attempts === 1);
    const b = await enqueue({ ...newer, key: "k-b" });
    flusher!.kick();
    await sleep(40);
    expect(server.landed).toEqual([]);

    elapse(a);
    flusher!.kick();
    await until(() => statusOf(a) === "SYNCED" && statusOf(b) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["a", "b"]);
    // The newer write is the state.
    expect(server.state.get(String(newer.payload.thing))).toBe(newer.payload.value);
  });

  it("the table covers every ordered op", () => {
    const covered = new Set(PAIRS.flatMap(([, a, b]) => [a.op, b.op]));
    // The delivery plane's ops are no RPCs: their order is held below; nor is the group log's
    // append, held by its own case below.
    for (const op of ORDERED_OPS) {
      if (!isDeliveryOp(op) && op !== GROUP_LOG_APPEND_OP) expect(covered).toContain(op);
    }
  });

  it("a group's log changes go in order per group, and groups do not hold each other", () => {
    expect(orderKeyOf(GROUP_LOG_APPEND_OP, { conversation_id: "g1", intent_id: "a" })).toBe(
      "group-log:g1",
    );
    expect(orderKeyOf(GROUP_LOG_APPEND_OP, { conversation_id: "g2", intent_id: "b" })).toBe(
      "group-log:g2",
    );
    // MUTATION: a payload that names no group is refused at enqueue, never queued unordered.
    expect(() => orderKeyOf(GROUP_LOG_APPEND_OP, { intent_id: "c" })).toThrow(/conversation_id/);
    // A duty the device schedules on its own clock (a rekey, a key rotation) has a lane of its
    // own: it waits minutes or hours on purpose and never holds the person's changes.
    expect(
      orderKeyOf(GROUP_LOG_APPEND_OP, { conversation_id: "g1", intent_id: "d", lane: "duty" }),
    ).toBe("group-log-duty:g1");
  });
});

// -----------------------------------------------------------------------------
// The delivery plane
// -----------------------------------------------------------------------------

describe("the delivery plane's ops", () => {
  it("every dm.* and grp.* op is keyed or says why not, and none is both", () => {
    // MUTATION: a dm.* op added to DM_OPS with neither a family nor a reason.
    for (const op of DELIVERY_OPS) {
      expect(ORDERED_OPS.has(op) !== op in DM_UNORDERED).toBe(true);
    }
    for (const why of Object.values(DM_UNORDERED)) expect(why.length).toBeGreaterThan(10);
  });

  it("their keys are the spec's", () => {
    expect(orderKeyOf("dm.edit", { message_id: "m1" })).toBe("message-edit:m1");
    // An edit keeps one history whichever plane it travels: the group edit's key.
    expect(orderKeyOf("dm.edit", { message_id: "m1" })).toBe(
      orderKeyOf("message.edit", { message_id: "m1" }),
    );
    expect(orderKeyOf("dm.react", { message_id: "m1" })).toBe("reaction:m1");
    expect(orderKeyOf("dm.pin", { message_id: "m1" })).toBe("message-pin:m1");
    expect(orderKeyOf("dm.receipt", { conversation_id: "c1" })).toBe("receipt:c1");
    // One contact's lifecycle: request, accept, close share one key.
    for (const op of ["dm.request", "dm.accept", "dm.close"]) {
      expect(orderKeyOf(op, { peer_user_id: "bob" })).toBe("dm:bob");
    }
    expect(orderKeyOf("dm.send", { message_id: "m1" })).toBeNull();
    expect(orderKeyOf("account-record.put", { record_id: "r" })).toBe("record:r");
    // A peer in a revoke's key would name the pair: none.
    expect(orderKeyOf("door.revoke", { peer_user_id: "bob", door_ids: ["d1"] })).toBeNull();
    // The publisher's payload as it sends it: one record, no account; one key per form.
    expect(orderKeyOf("directory.publish", { record: { form: "code" } })).toBe(
      "directory-publish:code",
    );
    expect(orderKeyOf("directory.publish", { record: { form: "username" } })).toBe(
      "directory-publish:username",
    );
    expect(() => orderKeyOf("directory.publish", { records: [] })).toThrow(/names no record form/);
  });

  it("a control that sets a state at the peer is keyed per type and peer; every other is one act", () => {
    // MUTATION: privacy.exempt left out of the state types — an older exemption
    // retried after a newer one lands last at the peer.
    expect(orderKeyOf("dm.control", { type: "privacy.exempt", peer_user_id: "bob" })).toBe(
      "control:privacy.exempt:bob",
    );
    expect(orderKeyOf("dm.control", { type: "door.handover", peer_user_id: "bob" })).toBe(
      "control:door.handover:bob",
    );
    // MUTATION: profile.grant back among the one-act controls — a grant of an older
    // epoch retried after the rotation's grant lands last and the contact stops behind.
    for (const type of ["profile.grant", "profile.changed", "profile.keys"]) {
      expect(orderKeyOf("dm.control", { type, peer_user_id: "bob" })).toBe(`control:${type}:bob`);
    }
    expect(orderKeyOf("dm.control", { type: "profile.want", peer_user_id: "bob" })).toBeNull();
    for (const type of Object.keys(DM_CONTROL_UNORDERED)) {
      expect(orderKeyOf("dm.control", { type, peer_user_id: "bob" })).toBeNull();
    }
    // Every control type of the catalogue is in one of the two lists.
    for (const type of [
      "door.handover",
      "privacy.exempt",
      "profile.grant",
      "profile.want",
      "profile.changed",
      "profile.keys",
      "session.confirm",
      "retry.request",
      "retry.resend",
      "retry.decline",
      "tier.changed",
      "account.vanishing",
      "wallets.want",
      "wallets",
      "archive.keys",
    ]) {
      expect(DM_CONTROL_TYPES).toContain(type);
    }
    // A part of the history keys: a snapshot, absorbed in any order.
    expect(orderKeyOf("dm.control", { type: "archive.keys", peer_user_id: "me" })).toBeNull();
  });

  it("a newer edit of a DM message is not selected while the older one waits in backoff", async () => {
    const a = await enqueue({
      op: "dm.edit",
      key: "e-a",
      conversationId: "c1",
      payload: { message_id: "m1", conversation_id: "c1" },
    });
    await enqueue({
      op: "dm.edit",
      key: "e-b",
      conversationId: "c1",
      payload: { message_id: "m1", conversation_id: "c1" },
    });
    await outbox.scheduleRetry(a, new Date(Date.now() + 60_000).toISOString(), "transient");
    // MUTATION: the dm.* family dropped — the newer edit is selected ahead of the older.
    expect((await outbox.peekDue(10)).map(r => r.idempotency_key)).toEqual([]);
  });
});

describe("read receipts coalesce", () => {
  const receipt = (key: string, through: number) => ({
    op: "dm.receipt",
    idempotency_key: key,
    payload: { conversation_id: "c1", read_through: through },
    conversation_id: "c1",
  });

  it("a newer receipt replaces the one not sent yet, and waits the debounce", async () => {
    const later = new Date(Date.now() + 2_000).toISOString();
    const first = await f.db.runInTransaction(tx =>
      outbox.replacePending(tx, receipt("r-1", 10), later),
    );
    const second = await f.db.runInTransaction(tx =>
      outbox.replacePending(tx, receipt("r-2", 20), later),
    );
    // MUTATION: replacePending always enqueues — two receipts are sent for one scroll.
    expect(first.replaced).toBe(false);
    expect(second).toEqual({ outbox_id: first.outbox_id, replaced: true });
    const rows = f.raw.prepare(`SELECT payload, next_attempt_at FROM outbox`).all() as Array<{
      payload: string;
      next_attempt_at: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload).read_through).toBe(20);
    expect(rows[0].next_attempt_at).toBe(later);
    // Not due before the debounce.
    expect(await outbox.peekDue(10)).toEqual([]);
  });

  it("a receipt already planned or attempted is not replaced: the newer one is a row of its own", async () => {
    const now = new Date().toISOString();
    const first = await f.db.runInTransaction(tx =>
      outbox.replacePending(tx, receipt("r-1", 10), now),
    );
    f.raw.prepare(`UPDATE outbox SET attempts = 1 WHERE outbox_id = ?`).run(first.outbox_id);
    const second = await f.db.runInTransaction(tx =>
      outbox.replacePending(tx, receipt("r-2", 20), now),
    );
    // MUTATION: the attempts guard dropped — a receipt in flight changes under the send.
    expect(second.replaced).toBe(false);
    expect(second.outbox_id).not.toBe(first.outbox_id);
  });
});

// -----------------------------------------------------------------------------
// What is NOT held
// -----------------------------------------------------------------------------

describe("the hold is one thing's own history, not a wall across the lane", () => {
  const mute = (conv: string, tag: string) =>
    w(
      "conversation.update",
      { user_id: "me", conversation_id: conv, thing: `mute/${conv}`, value: 1, tag },
      conv,
    );

  it("another conversation's write of the same op is not held", async () => {
    const a = await enqueue({ ...mute("c1", "a"), key: "k-a" });
    server.fail("k-a");
    await startFlusher();
    await until(() => rowOf(a).attempts === 1);
    const other = await enqueue({ ...mute("c2", "b"), key: "k-b" });
    flusher!.kick();
    await until(() => statusOf(other) === "SYNCED");
    expect(server.landed).toEqual(["conversation.update#b"]);
    expect(statusOf(a)).toBe("PENDING");
  });

  it("another state of the SAME conversation is not held", async () => {
    const a = await enqueue({ ...mute("c1", "a"), key: "k-a" });
    server.fail("k-a");
    await startFlusher();
    await until(() => rowOf(a).attempts === 1);
    const pin = await enqueue({
      ...w(
        "conversation.privacy-exception-set",
        { user_id: "me", conversation_id: "c1", thing: "pin/c1", value: 1, tag: "p" },
        "c1",
      ),
      key: "k-p",
    });
    flusher!.kick();
    await until(() => statusOf(pin) === "SYNCED");
    expect(server.landed).toEqual(["conversation.privacy-exception-set#p"]);
  });

  it("an append-only write (a message) is not held behind a state write that is backing off", async () => {
    const a = await enqueue({ ...mute("c1", "a"), key: "k-a" });
    server.fail("k-a");
    await startFlusher();
    await until(() => rowOf(a).attempts === 1);
    const msg = await enqueue({
      op: "message.create",
      conversationId: "c1",
      payload: { user_id: "me", message_id: "m1", thing: "m1", value: "hi", tag: "m" },
      key: "m1",
    });
    flusher!.kick();
    await until(() => statusOf(msg) === "SYNCED");
    expect(server.landed).toEqual(["message.create#m"]);
  });

  it("another account's older write of the same key holds nothing", async () => {
    // The key is the thing a write sets, and two accounts on one device set two
    // different things.
    const theirs = new OutboxRepository(f.db as never, "them");
    await f.db.runInTransaction(tx =>
      theirs.enqueue(tx, {
        op: "conversation.update",
        idempotency_key: "theirs",
        conversation_id: "c1",
        payload: { user_id: "me", conversation_id: "c1", tag: "theirs" },
      }),
    );
    const mine = await enqueue({ ...mute("c1", "mine"), key: "k-mine" });
    await startFlusher();
    await until(() => statusOf(mine) === "SYNCED");
    expect(server.landed).toEqual(["conversation.update#mine"]);
  });

  it("an older write that already landed holds nothing", async () => {
    const a = await enqueue({ ...mute("c1", "a"), key: "k-a" });
    await startFlusher();
    await until(() => statusOf(a) === "SYNCED");
    const b = await enqueue({
      ...w(
        "conversation.update",
        { user_id: "me", conversation_id: "c1", thing: "mute/c1", value: 0, tag: "b" },
        "c1",
      ),
      key: "k-b",
    });
    flusher!.kick();
    await until(() => statusOf(b) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["a", "b"]);
  });
});

// -----------------------------------------------------------------------------
// The pair code waits on its budget without holding the settings
// -----------------------------------------------------------------------------

describe("the pair code has its own order key", () => {
  it("a write of the code is keyed `pair-code`, any other settings write `user-settings`", () => {
    expect(orderKeyOf("user-settings.rotate-stealth-code", { user_id: "me" })).toBe(
      PAIR_CODE_ORDER_KEY,
    );
    expect(
      orderKeyOf("user-settings.update", { user_id: "me", changes: { invite_code: null } }),
    ).toBe(PAIR_CODE_ORDER_KEY);
    expect(orderKeyOf("user-settings.update", { user_id: "me", changes: { theme: "dark" } })).toBe(
      "user-settings",
    );
    // A write naming the code beside other fields would set two values under one key.
    expect(() =>
      orderKeyOf("user-settings.update", {
        user_id: "me",
        changes: { invite_only_enabled: 0, invite_code: null },
      }),
    ).toThrow(/invite_code beside other fields/);
  });

  const budgetRefusal = () =>
    new RpcError({
      code: "RATE_LIMITED",
      message: "pair_code_budget",
      retryable: true,
      details: { reason: "pair_code_budget", retry_after: 1800 },
    });
  const rotate = (tag: string) =>
    w("user-settings.rotate-stealth-code", { user_id: "me", thing: "s/code", value: tag, tag });

  it("a rotation waiting on its budget does not hold a settings write queued after it, and holds a second rotation", async () => {
    const a = await enqueue({ ...rotate("a"), key: "k-a" });
    const accept = server.invoke;
    let refusing = true;
    server.invoke = async (op, payload, opts) => {
      if (refusing && opts?.idempotencyKey === "k-a") throw budgetRefusal();
      return accept(op, payload, opts);
    };
    await startFlusher();
    await until(() => rowOf(a).next_attempt_at !== null);
    const b = await enqueue({
      ...w("user-settings.update", {
        user_id: "me",
        changes: { theme: "dark" },
        thing: "s/theme",
        value: "dark",
        tag: "b",
      }),
      key: "k-b",
    });
    const c = await enqueue({ ...rotate("c"), key: "k-c" });
    flusher!.kick();
    await until(() => statusOf(b) === "SYNCED");
    await sleep(40);

    // MUTATION: the code keyed `user-settings` again — the theme waits the budget's half hour.
    expect(server.landed).toEqual(["user-settings.update#b"]);
    // The waiting rotation spent nothing; the second waits behind it, unsent.
    expect(rowOf(a)).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(Date.parse(rowOf(a).next_attempt_at!) - Date.now()).toBeGreaterThan(1_790_000);
    expect(rowOf(c)).toMatchObject({ status: "PENDING", attempts: 0 });

    // The wait passes: the first rotation goes, then the second, in order.
    refusing = false;
    elapse(a);
    flusher!.kick();
    await until(() => statusOf(a) === "SYNCED" && statusOf(c) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["b", "a", "c"]);
    expect(server.state.get("s/code")).toBe("c");
  });
});

// -----------------------------------------------------------------------------
// How the older write ends
// -----------------------------------------------------------------------------

describe("the newer write goes when the older one is SETTLED, and not before", () => {
  const set = (tag: string, value: string) =>
    w("user-settings.update", { user_id: "me", thing: "s/theme", value, tag });

  it("an older write the server refused for good releases the newer one", async () => {
    const a = await enqueue({ ...set("a", "dark"), key: "k-a" });
    const b = await enqueue({ ...set("b", "light"), key: "k-b" });
    // Refused: not retryable, so terminal — answered, and holding nothing.
    const refuse = server.invoke;
    server.invoke = async (op, payload, opts) => {
      if (opts?.idempotencyKey === "k-a") {
        throw new RpcError({ code: "VALIDATION_FAILED", message: "no", retryable: false });
      }
      return refuse(op, payload, opts);
    };
    await startFlusher();
    await until(() => statusOf(b) === "SYNCED");
    expect(rowOf(a)).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(server.landed).toEqual(["user-settings.update#b"]);
  });

  it("an older write PARKED for want of attempts holds the newer one until the boot that sends it again", async () => {
    const a = await enqueue({ ...set("a", "dark"), key: "k-a" });
    server.fail("k-a", 2);
    await startFlusher({ maxAttempts: 2 });
    await until(() => rowOf(a).attempts === 1);
    elapse(a);
    flusher!.kick();
    await until(() => statusOf(a) === "FAILED");
    expect(rowOf(a).terminal).toBe(0);

    const b = await enqueue({ ...set("b", "light"), key: "k-b" });
    flusher!.kick();
    await sleep(60);
    // MUTATION: the parked arm of the rule removed (status <> 'FAILED' only) —
    // the newer write lands now, and the boot revives the older one over it.
    expect(server.landed).toEqual([]);
    expect(statusOf(b)).toBe("PENDING");

    // The boot: the parked write is sent again, and the newer one behind it.
    await flusher!.stop();
    await flusher!.start();
    await until(() => statusOf(a) === "SYNCED" && statusOf(b) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["a", "b"]);
    expect(server.state.get("s/theme")).toBe("light");
  });

  it("a reconnect frees the older write's backoff, and both go in order", async () => {
    const a = await enqueue({ ...set("a", "dark"), key: "k-a" });
    server.fail("k-a");
    await startFlusher();
    await until(() => rowOf(a).attempts === 1);
    const b = await enqueue({ ...set("b", "light"), key: "k-b" });
    flusher!.kick();
    await sleep(40);
    expect(server.landed).toEqual([]);

    await outbox.clearBackoffForCurrentUser();
    flusher!.kick();
    await until(() => statusOf(b) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["a", "b"]);
  });
});

// -----------------------------------------------------------------------------
// A retried setting write must not put an older value back
// -----------------------------------------------------------------------------

describe("a retried setting write never puts an older value back", () => {
  it("the first write LANDS and its answer is lost; the user changes it again; the setting ends on the newer value", async () => {
    const on = w("user-settings.update", {
      user_id: "me",
      thing: "s/preview",
      value: 1,
      tag: "on",
    });
    const off = w("user-settings.update", {
      user_id: "me",
      thing: "s/preview",
      value: 0,
      tag: "off",
    });
    const a = await enqueue({ ...on, key: "k-on" });
    // Applied by the server, then the socket drops before the answer: the row
    // is retried, and (no dedup in this server) the retry writes it AGAIN.
    server.loseAnswerOf("k-on");
    await startFlusher();
    await until(() => rowOf(a).attempts === 1);
    const b = await enqueue({ ...off, key: "k-off" });
    flusher!.kick();
    await sleep(40);
    // MUTATION: the hold removed — `off` lands now, then the retried `on`
    // arrives after it and the setting ends ON (the older value, back).
    expect(server.landed).toEqual(["user-settings.update#on"]);

    elapse(a);
    flusher!.kick();
    await until(() => statusOf(a) === "SYNCED" && statusOf(b) === "SYNCED");
    expect(server.landed.map(l => l.split("#")[1])).toEqual(["on", "on", "off"]);
    expect(server.state.get("s/preview")).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// The drain
// -----------------------------------------------------------------------------

describe("a held write is not due", () => {
  it("the drain counts the older write when it is due and never the one behind it", async () => {
    const a = await enqueue({
      op: "conversation.update",
      key: "k-a",
      conversationId: "c1",
      payload: { user_id: "me", conversation_id: "c1", tag: "a" },
    });
    await enqueue({
      op: "conversation.update",
      key: "k-b",
      conversationId: "c1",
      payload: { user_id: "me", conversation_id: "c1", tag: "b" },
    });
    // Both queued, neither waiting: one is due. MUTATION: the clause removed
    // from countDueOrInflight — the drain counts 2 and waits for a row the
    // selector will not send.
    expect(await outbox.countDueOrInflight()).toBe(1);
    // The older backs off: nothing is due, and the newer one is not either.
    f.raw
      .prepare(`UPDATE outbox SET next_attempt_at = ? WHERE outbox_id = ?`)
      .run(new Date(Date.now() + 60_000).toISOString(), a);
    expect(await outbox.countDueOrInflight()).toBe(0);
    expect(await outbox.peekDue(50)).toEqual([]);
  });

  it("an older write IN FLIGHT holds the newer one: the selector does not hand it back", async () => {
    const a = await enqueue({
      op: "conversation.privacy-exception-set",
      key: "k-a",
      conversationId: "c1",
      payload: { user_id: "me", conversation_id: "c1" },
    });
    await enqueue({
      op: "conversation.privacy-exception-set",
      key: "k-b",
      conversationId: "c1",
      payload: { user_id: "me", conversation_id: "c1" },
    });
    expect((await outbox.claimForStart(a)).kind).toBe("claimed");
    // MUTATION: INFLIGHT dropped from the rule's status list — a pass that
    // starts while the older write is on the wire sends the newer one beside it.
    expect(await outbox.peekDue(50)).toEqual([]);
    // In flight counts as due work for the drain (the older one), the newer does not.
    expect(await outbox.countDueOrInflight()).toBe(1);
  });

  it("the selector hands back one write of a key at a time, the oldest", async () => {
    for (const k of ["1", "2", "3"]) {
      await enqueue({
        op: "profile.publish",
        key: `k-${k}`,
        payload: { user_id: "me", tag: k },
      });
    }
    const due = await outbox.peekDue(50);
    expect(due.map(r => r.idempotency_key)).toEqual(["k-1"]);
    const ofOps = await outbox.peekDueOfOps(["profile.publish"], 50);
    expect(ofOps.map(r => r.idempotency_key)).toEqual(["k-1"]);
  });
});

// -----------------------------------------------------------------------------
// The key
// -----------------------------------------------------------------------------

describe("the order key of a write", () => {
  it("is the same on both halves of a toggle and different for another thing", () => {
    const ban = orderKeyOf("group.ban", { conversation_id: "c1", user_id: "a" });
    expect(ban).toBe(orderKeyOf("group.unban", { conversation_id: "c1", user_id: "a" }));
    expect(ban).not.toBe(orderKeyOf("group.ban", { conversation_id: "c2", user_id: "a" }));
    expect(orderKeyOf("conversation.update", { conversation_id: "c1" })).not.toBe(
      orderKeyOf("conversation.privacy-exception-set", { conversation_id: "c1", user_id: "a" }),
    );
    expect(
      orderKeyOf("conversation.privacy-exception-set", { conversation_id: "c1", user_id: "a" }),
    ).not.toBe(
      orderKeyOf("conversation.privacy-exception-set", { conversation_id: "c1", user_id: "b" }),
    );
  });

  it("names no family for what moved to the account's records", () => {
    // MUTATION: a moved op left keyed — an op nobody sends any more, ordered.
    for (const op of [
      "conversation.mute",
      "conversation.unmute",
      "conversation.pin",
      "conversation.unpin",
      "conversation.background-set",
      "conversation.background-clear-all",
      "conversation.folder-set",
      "conversation.folder-delete",
      "conversation.folder-assign",
      "block.user",
      "block.user-remove",
    ]) {
      expect(ORDERED_OPS.has(op)).toBe(false);
    }
  });

  it("is null for a write that sets no state", () => {
    expect(orderKeyOf("message.create", { message_id: "m1" })).toBeNull();
    // Device mail sets nothing but a profile change notice and a grant.
    expect(orderKeyOf("device-mail.send", { kind: "profile.want", mail_id: "m" })).toBeNull();
    expect(orderKeyOf("device-mail.send", { kind: "profile.keys", mail_id: "m" })).toBeNull();
    expect(orderKeyOf("device-mail.send", { kind: "session.confirm", mail_id: "m" })).toBeNull();
    expect(
      orderKeyOf("device-mail.send", { kind: "profile.changed", recipient_device_id: "bob-1" }),
    ).toBe("profile-changed:bob-1");
    expect(
      orderKeyOf("device-mail.send", { kind: "profile.changed", recipient_device_id: "bob-2" }),
    ).not.toBe("profile-changed:bob-1");
    // MUTATION: the grant left out of the family — grants to one device are sent unordered.
    expect(
      orderKeyOf("device-mail.send", { kind: "profile.grant", recipient_device_id: "bob-1" }),
    ).toBe("profile-grant:bob-1");
    expect(
      orderKeyOf("device-mail.send", { kind: "profile.grant", recipient_device_id: "bob-2" }),
    ).not.toBe("profile-grant:bob-1");
    // A grant never waits for a notice to the same device: two facts, two keys.
    expect(
      orderKeyOf("device-mail.send", { kind: "profile.changed", recipient_device_id: "bob-1" }),
    ).not.toBe(
      orderKeyOf("device-mail.send", { kind: "profile.grant", recipient_device_id: "bob-1" }),
    );
    expect(orderKeyOf("receipt.cursor.update", { conversation_id: "c1" })).toBeNull();
    expect(orderKeyOf("message.delete", { message_id: "m1" })).toBeNull();
  });

  it("is stored on the row", async () => {
    const id = await enqueue({
      op: "conversation.update",
      key: "k",
      conversationId: "c1",
      payload: { user_id: "me", conversation_id: "c1" },
    });
    expect(
      (
        f.raw.prepare(`SELECT order_key FROM outbox WHERE outbox_id = ?`).get(id) as {
          order_key: string;
        }
      ).order_key,
    ).toBe(orderKeyOf("conversation.update", { conversation_id: "c1" }));
    const plain = await enqueue({
      op: "message.create",
      key: "m",
      payload: { user_id: "me", message_id: "m" },
    });
    expect(
      (
        f.raw.prepare(`SELECT order_key FROM outbox WHERE outbox_id = ?`).get(plain) as {
          order_key: null;
        }
      ).order_key,
    ).toBeNull();
  });

  it("a write that cannot name what it sets is refused at the enqueue, and nothing is queued", async () => {
    await expect(
      enqueue({
        op: "conversation.update",
        key: "k",
        conversationId: "c1",
        payload: { user_id: "me" },
      }),
    ).rejects.toThrow(/conversation\.update payload has no conversation_id/);
    expect((f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get() as { n: number }).n).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// The router's list
// -----------------------------------------------------------------------------

describe("the router's ordered writes are all accounted for", () => {
  // `runsInOrder` is the server's own list of the writes that change an earlier
  // write, kept synchronous so the socket preserves their order. It is only
  // useful if the outbox sends them in order, so every op on it is either keyed
  // here or named in UNORDERED with the reason. A state-setting op added to the
  // router and forgotten here fails this.
  const source = readFileSync(
    resolve(__dirname, "../../serverless/rpc-router/function.go"),
    "utf8",
  );
  const block = /var runsInOrder = map\[string\]bool\{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
  const routed = [...block.matchAll(/"([a-z][a-z.-]*)":\s*true/g)].map(m => m[1]);

  it("reads the list", () => {
    expect(routed.length).toBeGreaterThan(25);
    expect(routed).toContain("conversation.update");
  });

  it("every op on it is ordered or says why not", () => {
    const missing = routed.filter(op => !ORDERED_OPS.has(op) && !(op in UNORDERED));
    expect(missing).toEqual([]);
  });

  it("no op is both, and every exemption has a reason", () => {
    for (const op of ORDERED_OPS) expect(UNORDERED).not.toHaveProperty(op);
    for (const [op, why] of Object.entries(UNORDERED)) {
      expect(why.length).toBeGreaterThan(10);
      // On the router's list, or named by the list as left off it on purpose
      // (`door.revoke` commutes, so it is sent off the socket's order).
      // MUTATION: a stale exemption for an op the router never heard of passes.
      expect([op, routed.includes(op) || block.includes(`\`${op}\` is not here`)]).toEqual([
        op,
        true,
      ]);
    }
  });
});
