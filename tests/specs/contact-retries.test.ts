/**
 * Retries between contacts travel as deposits: asked of a
 * contact's devices by a `dm.control retry.request`, answered to the one device
 * that asked, landed and declined from the deposit with the same rules as the
 * server's queue minus the envelope step. The server's queue stays for a group
 * co-member who is not a contact, and for the group class.
 */
import nacl from "tweetnacl";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { MessageRetryRepository } from "@/data/repositories/MessageRetryRepository";
import { RetryRequestQueue, settleContactRetryRequest } from "@/infrastructure/sync/retryRequests";
import { RetryAnswerQueue } from "@/infrastructure/sync/retryAnswers";
import { DM_CONTROL_OP } from "@/infrastructure/delivery/doorKeeper";
import { landDeclineDeposit, landResendDeposit } from "@/core/use-cases/messages/landResends";
import { answerRetryDeposit } from "@/core/use-cases/messages/answerRetries";
import { signRetryRequestDeposit } from "@/core/use-cases/messages/signRetryRequest";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { rosterEntryFor } from "@/data/crypto/v2/roster";
import { decodeBoundBody, type BoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireSessionSuite } from "@/data/crypto/v2/cipherSuite";
import type { RetryRequestPayload } from "@/infrastructure/sync/retryRequests";

const V1 = "a".repeat(32);
const V2 = "b".repeat(32);
const NOW = "2026-11-09T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const SENT = "2026-11-09T09:00:00.000Z";

let f: LocalDbFixture;
let outbox: OutboxRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(() => f.close());

const rowsOf = (op: string) =>
  (
    f.raw.prepare(`SELECT payload FROM outbox WHERE op = ?`).all(op) as Array<{ payload: string }>
  ).map(r => JSON.parse(r.payload));

describe("asking a contact (the requester)", () => {
  const note = (
    q: RetryRequestQueue,
    items: string[],
    retryClass: "session" | "group" = "session",
  ) =>
    f.db.runInTransaction(tx =>
      q.note(tx, {
        conversationId: "dm",
        senderUserId: "bob",
        retryClass,
        items: items.map(m => ({ message_id: m, version_id: V1 })),
        userActionAt: null,
      }),
    );

  it("is a dm.control to every device of theirs, merged while unplanned, never the server's op", async () => {
    const q = new RetryRequestQueue(outbox, async () => "delivery");
    await note(q, ["m1"]);
    await note(q, ["m2"]);
    // MUTATION: the plane not asked — the request goes to the server's queue,
    // naming the pair.
    const rows = rowsOf(DM_CONTROL_OP);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "retry.request", peer_user_id: "bob", own_copy: false });
    // No device named: which of theirs sealed the message is not on the row.
    expect(rows[0].to_device_id).toBeUndefined();
    expect(rows[0].body.items.map((i: { message_id: string }) => i.message_id)).toEqual([
      "m1",
      "m2",
    ]);
  });

  it("never grows a row already planned: its event is fixed on it", async () => {
    const q = new RetryRequestQueue(outbox, async () => "delivery");
    await note(q, ["m1"]);
    const { outbox_id, payload } = f.raw.prepare(`SELECT outbox_id, payload FROM outbox`).get() as {
      outbox_id: string;
      payload: string;
    };
    f.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE outbox_id = ?`)
      .run(JSON.stringify({ ...JSON.parse(payload), planned: { event_id: "x" } }), outbox_id);
    await note(q, ["m2"]);
    // MUTATION: merged into the planned row — m2 is recorded as asked and
    // never deposited.
    expect(rowsOf(DM_CONTROL_OP)).toHaveLength(2);
  });

  it("sends the group class to the author's pair door as grp.control, never the server's queue", async () => {
    const q = new RetryRequestQueue(outbox, async () => "delivery");
    await note(q, ["m1"], "group");
    // MUTATION: the group class read as `account` — a chain step's key is asked
    // of a queue that no longer exists.
    expect(rowsOf(DM_CONTROL_OP)).toEqual([]);
    const rows = rowsOf("grp.control");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "retry.request", peer_user_id: "bob", own_copy: false });
  });

  it("refuses a group request for an account-plane sender by name", async () => {
    const q = new RetryRequestQueue(outbox, async () => "account");
    await expect(note(q, ["m1"], "group")).rejects.toThrow(/retry-on-account-plane/);
  });

  it("a request every device refused is refused for good; out of attempts, held", async () => {
    const calls: unknown[] = [];
    const retries = {
      refuse: async (...a: unknown[]) => (calls.push(["refuse", ...a.slice(0, 2)]), 1),
      hold: async (...a: unknown[]) => (calls.push(["hold", ...a.slice(0, 2)]), 1),
    };
    for (const outcome of ["sent", "refused", "parked"] as const) {
      await settleContactRetryRequest("r1", outcome, retries as never, NOW, {} as never);
    }
    expect(calls).toEqual([
      ["refuse", "r1", "unroutable"],
      ["hold", "r1", "attempts"],
    ]);
  });
});

describe("answering a contact (the sender's device)", () => {
  it("queues a resend to that one device, its body under this device's seal", async () => {
    const q = new RetryAnswerQueue(outbox, { seal: async b => `sealed:${b.length}` });
    await f.db.runInTransaction(tx =>
      q.resendToContact(tx, "dm", {
        message_id: "m1",
        version_id: V1,
        requester_user_id: "alice",
        requester_device_id: "pixel-a",
        plaintext: new TextEncoder().encode("secret text"),
      }),
    );
    const [row] = rowsOf(DM_CONTROL_OP);
    expect(row).toMatchObject({
      type: "retry.resend",
      peer_user_id: "alice",
      to_device_id: "pixel-a",
    });
    expect(row.body.self_sealed).toBe("sealed:11");
    expect(JSON.stringify(row)).not.toContain("secret text");
  });

  it("merges declines per device and word", async () => {
    const q = new RetryAnswerQueue(outbox, { seal: async () => "s" });
    const item = (m: string, device = "pixel-a") => ({
      message_id: m,
      version_id: V1,
      requester_device_id: device,
      requester_user_id: "alice",
    });
    await f.db.runInTransaction(async tx => {
      await q.declineToContact(tx, "dm", "unavailable", item("m1"));
      await q.declineToContact(tx, "dm", "unavailable", item("m2"));
      await q.declineToContact(tx, "dm", "superseded", item("m3"));
      await q.declineToContact(tx, "dm", "unavailable", item("m4", "tablet-a"));
    });
    const got = rowsOf(DM_CONTROL_OP)
      .map(
        r =>
          `${r.to_device_id}:${r.body.reason}:${r.body.items.map((i: { message_id: string }) => i.message_id).join(",")}`,
      )
      .sort();
    // MUTATION: merged across devices — one device told what another asked.
    expect(got).toEqual([
      "pixel-a:superseded:m3",
      "pixel-a:unavailable:m1,m2",
      "tablet-a:unavailable:m4",
    ]);
  });
});

// ── The request's judgement, in the pipeline's transaction ──

function device() {
  const kp = nacl.sign.keyPair();
  const credential = {
    suite: CURRENT_SUITE.id,
    userId: "alice",
    deviceId: "pixel-a",
    ed25519Pub: kp.publicKey,
    x25519Pub: nacl.randomBytes(32),
    mlkemPub: nacl.randomBytes(1184),
    deliveryKeysHash: nacl.randomBytes(32),
    createdAt: "2026-11-01T00:00:00.000Z",
    expiresAt: "2027-02-01T00:00:00.000Z",
    accountSig: nacl.randomBytes(64),
  };
  return { kp, credential, entry: rosterEntryFor(credential) };
}

async function signedInner(
  d: ReturnType<typeof device>,
  over: Partial<RetryRequestPayload> = {},
  requestedAt = NOW,
) {
  return signRetryRequestDeposit(
    {
      request_id: "c".repeat(32),
      conversation_id: "dm",
      sender_user_id: "bob",
      class: "session",
      items: [{ message_id: "m1", version_id: V1 }],
      user_action_at: null,
      ...over,
    },
    {
      userId: "alice",
      loadDevice: async () => ({
        deviceId: "pixel-a",
        secretKey: d.kp.secretKey,
        suite: CURRENT_SUITE.id,
      }),
      loadCredentialBytes: async () => encodeCredential(d.credential),
      requestedAtIso: () => requestedAt,
      deviceNowMs: () => NOW_MS,
    },
  );
}

function answerer(
  d: ReturnType<typeof device>,
  w: Partial<{ addressed: string[]; activeSession: string | null; blocked: boolean }> = {},
) {
  const calls = {
    resends: [] as Array<{ plaintext: Uint8Array; requester_device_id: string }>,
    declines: [] as unknown[],
    retired: 0,
    records: [] as unknown[],
  };
  const deps = {
    selfUserId: "bob",
    selfDeviceId: "iphone-b",
    serverNowMs: () => NOW_MS,
    heldRoster: async () => ({ devices: [d.entry], rosterVersion: 3 }),
    blockedWith: async () => w.blocked ?? false,
    presenceShared: async () => true,
    isMember: async () => true,
    conversationType: async () => "DIRECT",
    isConversationClosed: async () => false,
    messages: {
      findForAnswer: async (id: string) => ({
        message_id: id,
        conversation_id: "dm",
        sender_id: "bob",
        version_id: V1,
        encrypted_content: "anc3:own",
        sent_at: SENT,
        edited_at: null,
        deleted_at: null,
      }),
    },
    addressedFor: async () =>
      (w.addressed ?? ["pixel-a"]).map(id => ({ deviceId: id, sessionId: "s-1" })),
    openOwn: async () => ({ text: "hello again" }),
    answers: {
      answered: async () => false,
      record: async (r: unknown) => void calls.records.push(r),
      mayResetSession: async () => true,
      recordReset: async () => {},
    },
    activeSessionId: async () => (w.activeSession === undefined ? "s-1" : w.activeSession),
    retireSession: async () => void calls.retired++,
    queue: {
      resendToContact: async (
        _tx: unknown,
        _c: string,
        a: { plaintext: Uint8Array; requester_device_id: string },
      ) => void calls.resends.push(a),
      declineToContact: async (...a: unknown[]) => void calls.declines.push(a),
    },
  };
  return { deps: deps as never, calls };
}

const sender = { userId: "alice", deviceId: "pixel-a" };
/** The credential the deposit's certificate proved (`OpenedDmEvent.senderCredential`). */
const proven = (d: ReturnType<typeof device>) => ({
  deviceId: d.credential.deviceId,
  suite: d.credential.suite,
  ed25519Pub: d.credential.ed25519Pub,
  x25519Pub: d.credential.x25519Pub,
  mlkemPub: d.credential.mlkemPub,
});

describe("judging a contact's request that came as a deposit", () => {
  it("answers the device that asked with the bound body again, a resend's purpose", async () => {
    const d = device();
    const a = answerer(d);
    const out = await answerRetryDeposit(
      {} as never,
      { inner: await signedInner(d), sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      a.deps,
    );
    expect(out).toMatchObject({ kind: "judged", resent: 1, declined: 0 });
    const bound = decodeBoundBody(a.calls.resends[0].plaintext, requireSessionSuite);
    expect(bound.fields).toMatchObject({
      messageId: "m1",
      versionId: V1,
      purpose: "resend-message",
      addressed: ["pixel-a"],
    });
    expect(bound.body.text).toBe("hello again");
    expect(a.calls.resends[0].requester_device_id).toBe("pixel-a");
  });

  it("believes only the device the certificate proved, its signature and its roster entry", async () => {
    const d = device();
    // MUTATION: the request's own device id believed — a device asks in another's name.
    let out = await answerRetryDeposit(
      {} as never,
      {
        inner: await signedInner(d),
        sender: { userId: "alice", deviceId: "tablet-a" },
        senderCredential: proven(d),
      },
      { nowIso: NOW, nowMs: NOW_MS },
      answerer(d).deps,
    );
    expect(out).toEqual({ kind: "not-answered", why: "not-its-device" });
    // A signature by another key.
    const other = device();
    const forged = await signedInner({ ...d, kp: other.kp });
    const a = answerer(d);
    out = await answerRetryDeposit(
      {} as never,
      { inner: forged, sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      a.deps,
    );
    expect(out).toMatchObject({ kind: "refused", why: "signature" });
    expect(a.calls.resends).toEqual([]);
    // A credential the held roster does not list.
    const b = answerer(other);
    out = await answerRetryDeposit(
      {} as never,
      { inner: await signedInner(d), sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      b.deps,
    );
    expect(out).toMatchObject({ kind: "refused", why: "credential:not-listed" });
  });

  it("names the requesting credential by its keys' hash, never its keys, and refuses one it does not hold", async () => {
    const d = device();
    const inner = await signedInner(d);
    const wire = JSON.parse(new TextDecoder().decode(inner)) as Record<string, unknown>;
    // MUTATION (the keys carried again): ML-KEM's 1184 bytes, a request no control holds.
    expect(wire.credential).toBeUndefined();
    expect(typeof wire.keys_hash).toBe("string");
    // No credential proved by the certificate, or another than the hash names: by name.
    let out = await answerRetryDeposit(
      {} as never,
      { inner, sender },
      { nowIso: NOW, nowMs: NOW_MS },
      answerer(d).deps,
    );
    expect(out).toMatchObject({ kind: "refused", why: "credential-unknown" });
    out = await answerRetryDeposit(
      {} as never,
      { inner, sender, senderCredential: proven(device()) },
      { nowIso: NOW, nowMs: NOW_MS },
      answerer(d).deps,
    );
    expect(out).toMatchObject({ kind: "refused", why: "credential-unknown" });
    // An older request that carried the keys is not one.
    const older = new TextEncoder().encode(JSON.stringify({ ...wire, credential: "AAAA" }));
    out = await answerRetryDeposit(
      {} as never,
      { inner: older, sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      answerer(d).deps,
    );
    expect(out).toEqual({ kind: "not-answered", why: "malformed" });
  });

  it("is refused past its age", async () => {
    const d = device();
    const out = await answerRetryDeposit(
      {} as never,
      {
        inner: await signedInner(d, {}, "2026-11-05T09:00:00.000Z"),
        sender,
        senderCredential: proven(d),
      },
      { nowIso: NOW, nowMs: NOW_MS },
      answerer(d).deps,
    );
    expect(out).toMatchObject({ kind: "refused", why: "too-old" });
  });

  it("answers nothing, not even a decline, under a block", async () => {
    const d = device();
    const a = answerer(d, { blocked: true });
    const out = await answerRetryDeposit(
      {} as never,
      { inner: await signedInner(d), sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      a.deps,
    );
    expect(out).toEqual({ kind: "not-answered", why: "blocked" });
    expect(a.calls.declines).toEqual([]);
  });

  it("declines a device the message was never sealed to", async () => {
    const d = device();
    const a = answerer(d, { addressed: ["tablet-a"] });
    const out = await answerRetryDeposit(
      {} as never,
      { inner: await signedInner(d, { class: "address" }), sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      a.deps,
    );
    expect(out).toMatchObject({ kind: "judged", resent: 0, declined: 1 });
    expect(a.calls.resends).toEqual([]);
  });

  it("retires the broken session it went on, so the seal starts a handshake", async () => {
    const d = device();
    const a = answerer(d);
    await answerRetryDeposit(
      {} as never,
      { inner: await signedInner(d), sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      a.deps,
    );
    // MUTATION: no retire — the answer goes on the session the asker cannot read.
    expect(a.calls.retired).toBe(1);
    const moved = answerer(d, { activeSession: "s-2" });
    await answerRetryDeposit(
      {} as never,
      { inner: await signedInner(d), sender, senderCredential: proven(d) },
      { nowIso: NOW, nowMs: NOW_MS },
      moved.deps,
    );
    // Replaced since: the one it sends on now is already a new one.
    expect(moved.calls.retired).toBe(0);
  });
});

// ── Landing what a contact's device sent back ──

function world(
  over: Partial<{ retryState: string | null; senderId: string; closed: boolean }> = {},
) {
  const calls = { replaced: [] as unknown[], answered: [] as unknown[], declined: [] as unknown[] };
  const deps = {
    selfDeviceId: "pixel-a",
    messages: {
      findForLanding: async (id: string) => ({
        message_id: id,
        conversation_id: "dm",
        sender_id: over.senderId ?? "bob",
        encrypted_content: '{"type":"direct","v":5,"to":{}}',
        metadata: null,
        sent_at: SENT,
        server_seq: 5,
        server_timestamp: 0,
        version_id: V1,
        edited_at: null,
        deleted_at: null,
      }),
      advanceToResentVersion: async () => true,
      replaceContent: async (...a: unknown[]) => (calls.replaced.push(a), true),
    },
    retries: {
      retryState: async () => (over.retryState === undefined ? "accepted" : over.retryState),
      isShut: async () => true,
      pendingVersion: async () => null,
      markAnswered: async (...a: unknown[]) => void calls.answered.push(a),
      markDeclinedBySender: async (...a: unknown[]) => void calls.declined.push(a),
    },
    directCrypto: {
      sealForSelf: async (t: string) => `anc3:${t}`,
      sealAttachmentKey: async (h: string) => `anc3:${h}`,
    },
    writeDeps: {
      attachments: {},
      openState: { clear: async () => {} },
      deliveryAcks: { note: async () => {} },
      addressedDevices: { record: async () => {} },
    },
    isConversationClosed: async () => over.closed ?? false,
  };
  return { deps: deps as never, calls };
}

function bound(over: Partial<BoundBody["fields"]> = {}): BoundBody {
  return {
    fields: {
      suite: CURRENT_SUITE.id,
      senderUserId: "bob",
      conversationId: "dm",
      messageId: "m-1",
      versionId: V1,
      purpose: "resend-message",
      sentAtMs: Date.parse(SENT),
      addressed: ["pixel-a"],
      rosterVersions: [{ userId: "alice", version: 3 }],
      ...over,
    } as BoundBody["fields"],
    body: { text: "again" } as BoundBody["body"],
  };
}

describe("landing a resend deposit", () => {
  const tx = {
    emit: () => {},
    get: async () => ({ c: 1 }),
    getAll: async () => [],
    execute: async () => ({ rowsAffected: 0 }),
  } as never;
  const bobs = { userId: "bob", deviceId: "iphone-b" };

  it("writes the body onto the shut row and closes the retry", async () => {
    const w = world();
    expect(
      await landResendDeposit(tx, { bound: bound(), sender: bobs }, { nowIso: NOW }, w.deps),
    ).toEqual({ kind: "landed" });
    expect(w.calls.replaced).toHaveLength(1);
    expect(w.calls.answered).toHaveLength(1);
  });

  it("lands nothing not asked for, not the row's sender's, nor a message read as its resend", async () => {
    // MUTATION: the landing's checks skipped — a contact's device writes into a
    // row it did not author, or a message replays as a resend.
    expect(
      await landResendDeposit(
        tx,
        { bound: bound(), sender: bobs },
        { nowIso: NOW },
        world({ retryState: null }).deps,
      ),
    ).toEqual({ kind: "dropped", why: "not-asked" });
    expect(
      await landResendDeposit(
        tx,
        { bound: bound(), sender: { userId: "mallory", deviceId: "x" } },
        { nowIso: NOW },
        world().deps,
      ),
    ).toEqual({ kind: "dropped", why: "not-its-sender" });
    expect(
      await landResendDeposit(
        tx,
        { bound: bound({ purpose: "message" }), sender: bobs },
        { nowIso: NOW },
        world().deps,
      ),
    ).toEqual({ kind: "dropped", why: "bound:purpose" });
    expect(
      await landResendDeposit(
        tx,
        { bound: bound({ versionId: V2 }), sender: bobs },
        { nowIso: NOW },
        world().deps,
      ),
    ).toEqual({ kind: "dropped", why: "not-shut" });
    expect(
      await landResendDeposit(
        tx,
        { bound: bound({ addressed: ["tablet-a"] }), sender: bobs },
        { nowIso: NOW },
        world().deps,
      ),
    ).toEqual({ kind: "dropped", why: "bound:addressed" });
  });

  it("closes a retry with the sender's word, only from the row's own sender", async () => {
    const w = world();
    const body = {
      conversation_id: "dm",
      reason: "unavailable",
      items: [{ message_id: "m-1", version_id: V1 }],
    };
    expect(await landDeclineDeposit(tx, body, { userId: "mallory" }, { nowIso: NOW }, w.deps)).toBe(
      0,
    );
    expect(await landDeclineDeposit(tx, body, { userId: "bob" }, { nowIso: NOW }, w.deps)).toBe(1);
    expect(w.calls.declined).toEqual([["m-1", V1, "unavailable", NOW, tx]]);
  });
});
