/**
 * A send on its way carries what it needs of the history: the plaintext of its own copy, of its
 * files' keys and of its planned event, kept in memory by the sealed form it handed on
 * (`sendCapsules.ts`). The opens answer from there first, so a vault closed under a send (the
 * screen off right after the tap, the app gone behind) stops nothing; the history key itself is
 * gone at once.
 *
 * Each section states the mutation it catches. The REAL vault (over a key in memory), the REAL
 * DM crypto adapter, the REAL caps step, the REAL scheduler seal, the REAL outbox repository over
 * SQLite and the REAL outbox guard (its flusher and the OS's background time fakes).
 */
import { randomBytes } from "node:crypto";

const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
  set(next: string) {
    this.currentState = next;
    for (const fn of [...this.listeners]) fn(next);
  },
};
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));
const mockBackground = {
  refuse: false,
  begins: 0,
  expiredListeners: new Set<(id: string) => void>(),
};
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    if (mockBackground.refuse) throw Object.assign(new Error("denied"), { code: "E_BG_DENIED" });
    mockBackground.begins += 1;
    return `bg-${mockBackground.begins}`;
  },
  endBackgroundTime: () => undefined,
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: (cb: (id: string) => void) => {
    mockBackground.expiredListeners.add(cb);
    return () => mockBackground.expiredListeners.delete(cb);
  },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { openHistoryVault } from "../helpers/historyVault";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { HistoryLockedError, type HistoryVault } from "@/data/crypto/v2/historyVault";
import {
  DirectMessageCryptoAdapter,
  type DirectMessageCryptoConfig,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { ownCopyWithCaps } from "@/core/use-cases/attachments/capsIntoSend";
import { plannedEventsKept } from "@/infrastructure/delivery/wireDelivery";
import { OutboxRepository, closeUnsentRelationRows } from "@/data/repositories/OutboxRepository";
import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import type { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import {
  forgetAllSendCapsules,
  keepSendCapsule,
  releaseTapCapsules,
  releaseTapCapsulesWhen,
  sendCapsuleOf,
  sendCapsuleTimeHeld,
  sendCapsulesHeld,
} from "@/shared/sendCapsules";

let vault: HistoryVault;
let adapter: DirectMessageCryptoAdapter;

beforeAll(() => runRngHealthCheck());

beforeEach(async () => {
  forgetAllSendCapsules();
  // A process in front: whatever an earlier spec left behind is not this one's.
  sendCapsuleTimeHeld();
  vault = await openHistoryVault(new Uint8Array(randomBytes(32)));
  adapter = new DirectMessageCryptoAdapter(
    async () => ({ history: vault }) as unknown as DirectMessageCryptoConfig,
  );
});

afterEach(() => forgetAllSendCapsules());

describe("a send's own copy opens with the vault closed", () => {
  it("the tap's copy, sealed for the send, opens after the lock; another copy waits for the unlock", async () => {
    const forSend = await adapter.sealForSelf("on its way", undefined, undefined, { tap: true });
    const kept = await adapter.sealForSelf("only kept");
    vault.lock();
    // MUTATION: `openOwn` not answered from the capsule — the send waits for the unlock.
    expect((await adapter.openOwn(forSend)).text).toBe("on its way");
    // Only what a send hands on: the rest of the history stays closed.
    await expect(adapter.openOwn(kept)).rejects.toBeInstanceOf(HistoryLockedError);
  });

  it("each read is a copy: one caller's zeroing leaves the next read whole", async () => {
    const sealed = await adapter.sealForSelf("twice", undefined, undefined, {});
    sendCapsuleOf(sealed)!.fill(0);
    vault.lock();
    expect((await adapter.openOwn(sealed)).text).toBe("twice");
  });
});

describe("an attachment's send across a close", () => {
  it("the file keys and the caps step complete with the vault closed", async () => {
    const forSend = { tag: "att-1", tap: true };
    const key = await adapter.sealAttachmentKey("aa".repeat(32), forSend);
    const thumb = await adapter.sealAttachmentKey("bb".repeat(32), forSend);
    const copy = await adapter.sealForSelf(
      "photo",
      undefined,
      { "att-1": { key: "aa".repeat(32), thumbnailKey: "bb".repeat(32) } },
      { tap: true },
    );
    releaseTapCapsules([key, thumb, copy], true);
    vault.lock();
    expect(await adapter.openAttachmentKey(key)).toBe("aa".repeat(32));
    expect(await adapter.openAttachmentKey(thumb)).toBe("bb".repeat(32));
    // The upload's completion puts the caps into the copy, with the vault closed, and the send
    // opens the copy it made.
    // MUTATION: the caps step's seal not kept for the send — the send waits for the unlock.
    const withCaps = await ownCopyWithCaps(copy, new Map([["att-1", { caps: ["cap1.mac"] }]]), {
      openOwnCopy: sealed => adapter.openOwn(sealed),
      sealOwnCopy: body =>
        adapter.sealForSelf(body.text, body.linkPreview, body.attachmentKeys, {}),
    });
    expect((await adapter.openOwn(withCaps)).attachmentKeys?.["att-1"]).toMatchObject({
      key: "aa".repeat(32),
      caps: ["cap1.mac"],
    });
  });

  it("the composition root seals the caps' copy for the send (source)", () => {
    const root = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    ) as string;
    expect(root).toMatch(
      /sealOwnCopy: body =>\s*directCrypto\.sealForSelf\(body\.text, body\.linkPreview, body\.attachmentKeys, \{\}\)/,
    );
  });
});

describe("a delivery retried across a close", () => {
  it("the planned event opens on every pass from memory, vault or not", async () => {
    const ownSeal = plannedEventsKept({
      seal: async bytes => vault.seal(bytes),
      open: async sealed => vault.open(sealed, "kept delivery"),
    });
    const sealed = await ownSeal.seal(new TextEncoder().encode("planned event"));
    // The first pass fails on the network; the vault closes; the retry opens it again.
    vault.lock();
    // MUTATION: the planned event not kept — the retry waits for the unlock.
    expect(new TextDecoder().decode(await ownSeal.open(sealed))).toBe("planned event");
    expect(new TextDecoder().decode(await ownSeal.open(sealed))).toBe("planned event");
  });
});

describe("a capsule goes when its row settles", () => {
  let db: TestDb;
  let repo: OutboxRepository;
  const enqueue = async (payload: Record<string, unknown>, op = "dm.send") =>
    (
      await repo.enqueue(db.tx() as never, {
        op,
        idempotency_key: `k-${Math.random()}`,
        payload,
        conversation_id: "conv-1",
      })
    ).outbox_id;

  beforeEach(() => {
    db = makeTestDb();
    repo = new OutboxRepository(db as never, "user-1");
  });
  afterEach(() => db.close());

  it("sent: the row's sealed forms go, another send's stay", async () => {
    keepSendCapsule("anc3:mine", new TextEncoder().encode("mine"));
    keepSendCapsule("anc3:other", new TextEncoder().encode("other"));
    const id = await enqueue({ message_id: "m1", self_sealed: "anc3:mine" });
    await enqueue({ message_id: "m2", self_sealed: "anc3:other" });
    // MUTATION: no forget on `markSynced` — the plaintext outlives the send.
    await repo.markSynced(id);
    expect(sendCapsuleOf("anc3:mine")).toBeUndefined();
    expect(sendCapsuleOf("anc3:other")).toBeDefined();
  });

  it("refused for good: the planned event on the row goes", async () => {
    keepSendCapsule("anc3:planned", new TextEncoder().encode("event"));
    const id = await enqueue({ planned: { body_sealed: "anc3:planned" } });
    // MUTATION: no forget on `markFailed`.
    await repo.markFailed(id, "SEND_REFUSED: no");
    expect(sendCapsulesHeld()).toBe(0);
  });

  it("an upload settled: its files' keys go by their attachment ids", async () => {
    keepSendCapsule("anc3:key", new TextEncoder().encode("k"), { tag: "att-9" });
    keepSendCapsule("anc3:copy", new TextEncoder().encode("c"));
    const id = await enqueue({ message_id: "m9", files: [{ attachment_id: "att-9" }] }, "x.upload");
    await repo.markSynced(id);
    expect(sendCapsuleOf("anc3:key")).toBeUndefined();
    // The message's own copy is its send's, not its upload's.
    expect(sendCapsuleOf("anc3:copy")).toBeDefined();
  });

  it("a relation's rows closed for good: theirs go", async () => {
    keepSendCapsule("anc3:req", new TextEncoder().encode("r"));
    await enqueue({ peer_user_id: "bob", planned: { body_sealed: "anc3:req" } }, "dm.request");
    await db.runInTransaction(async tx => {
      await closeUnsentRelationRows(tx as never, {
        userId: "user-1",
        peerUserId: "bob",
        conversationId: "conv-1",
        handovers: false,
        why: "replaced",
      });
    });
    expect(sendCapsulesHeld()).toBe(0);
  });

  it("nothing kept: a settle reads nothing more", async () => {
    const id = await enqueue({ message_id: "m3", self_sealed: "anc3:x" });
    const reads = jest.spyOn(db, "getAll");
    await repo.markSynced(id);
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("a capsule goes when the background time the process runs on ends", () => {
  let guard: OutboxLifecycleGuard;
  let drainDue: jest.Mock;
  const flusher = () =>
    ({
      onQueued: () => () => undefined,
      kick: () => undefined,
      checkConnection: () => undefined,
      drainDue,
    }) as unknown as OutboxFlusher;
  const leave = () => mockAppState.set("background");
  const settle = () => new Promise(r => setTimeout(r, 20));

  beforeEach(() => {
    mockAppState.currentState = "active";
    mockAppState.listeners.clear();
    mockBackground.refuse = false;
    mockBackground.begins = 0;
    mockBackground.expiredListeners.clear();
    drainDue = jest.fn(async () => ({ drained: true, due: 0, waiting: 0, stopped: false }));
    guard = new OutboxLifecycleGuard(flusher());
    guard.start();
  });
  afterEach(() => guard.stop());

  it("the drains' time given back behind: the sends' capsules go, a running tap's stay", async () => {
    keepSendCapsule("anc3:sent-behind", new TextEncoder().encode("s"));
    keepSendCapsule("anc3:tap", new TextEncoder().encode("t"), { tap: true });
    leave();
    await settle();
    // MUTATION: capsules kept past the background time.
    expect(sendCapsuleOf("anc3:sent-behind")).toBeUndefined();
    // The tap holds the same plaintext itself, and writes its message from it.
    expect(sendCapsuleOf("anc3:tap")).toBeDefined();
    releaseTapCapsules(["anc3:tap"], true);
  });

  it("a tap that writes after the time ended behind: what it made goes as it settles", async () => {
    // The tap seals its files' keys, then the app leaves and its time is given back.
    keepSendCapsule("anc3:key-late", new TextEncoder().encode("k"), { tap: true });
    leave();
    await settle();
    expect(sendCapsuleOf("anc3:key-late")).toBeDefined();
    // The message is written behind, no time held: nothing would drop the key before its upload
    // settles at the return.
    // MUTATION: released as written by clearing the flag alone — the key sits through the lock.
    releaseTapCapsules(["anc3:key-late"], true);
    expect(sendCapsuleOf("anc3:key-late")).toBeUndefined();
  });

  it("time held again, or the app back in front: a written tap's capsules stay", async () => {
    leave();
    await settle();
    // Back in front: kept again.
    mockAppState.set("active");
    keepSendCapsule("anc3:front-tap", new TextEncoder().encode("f"), { tap: true });
    releaseTapCapsules(["anc3:front-tap"], true);
    expect(sendCapsuleOf("anc3:front-tap")).toBeDefined();
    // Behind again with a round holding time: kept for that round.
    let finish!: () => void;
    drainDue.mockImplementation(
      () =>
        new Promise(r => {
          finish = () => r({ drained: true, due: 0, waiting: 0, stopped: false });
        }),
    );
    leave();
    await settle();
    keepSendCapsule("anc3:in-time", new TextEncoder().encode("t"), { tap: true });
    releaseTapCapsules(["anc3:in-time"], true);
    expect(sendCapsuleOf("anc3:in-time")).toBeDefined();
    finish();
  });

  it("the OS's expiry: they go at once", async () => {
    let finish!: () => void;
    drainDue.mockImplementation(
      () =>
        new Promise(r => {
          finish = () => r({ drained: true, due: 0, waiting: 0, stopped: false });
        }),
    );
    leave();
    await settle();
    keepSendCapsule("anc3:mid", new TextEncoder().encode("m"));
    for (const cb of [...mockBackground.expiredListeners]) cb("bg-1");
    expect(sendCapsuleOf("anc3:mid")).toBeUndefined();
    finish();
  });

  it("no time from the OS: they go", async () => {
    mockBackground.refuse = true;
    keepSendCapsule("anc3:no-time", new TextEncoder().encode("n"));
    leave();
    await settle();
    expect(sendCapsulesHeld()).toBe(0);
  });

  it("back in front before the time ended: nothing goes", async () => {
    let finish!: () => void;
    drainDue.mockImplementation(
      () =>
        new Promise(r => {
          finish = () => r({ drained: true, due: 0, waiting: 0, stopped: false });
        }),
    );
    keepSendCapsule("anc3:front", new TextEncoder().encode("f"));
    leave();
    await settle();
    mockAppState.set("active");
    finish();
    await settle();
    expect(sendCapsuleOf("anc3:front")).toBeDefined();
  });
});

describe("a tap releases what it made", () => {
  it("written: kept for its rows; not written: gone at once", async () => {
    keepSendCapsule("anc3:ok", new TextEncoder().encode("ok"), { tap: true });
    keepSendCapsule("anc3:no", new TextEncoder().encode("no"), { tap: true });
    await releaseTapCapsulesWhen(Promise.resolve(), ["anc3:ok"]);
    // MUTATION: a failed write keeps its plaintext — no row will ever settle it.
    await expect(
      releaseTapCapsulesWhen(Promise.reject(new Error("refused")), ["anc3:no"]),
    ).rejects.toThrow("refused");
    expect(sendCapsuleOf("anc3:ok")).toBeDefined();
    expect(sendCapsuleOf("anc3:no")).toBeUndefined();
  });

  it("the message write releases its copy with its transaction (source)", () => {
    const read = (p: string) =>
      require("node:fs").readFileSync(
        require("node:path").join(__dirname, "../../src", p),
        "utf8",
      ) as string;
    const send = read("core/use-cases/messages/sendMessage.ts");
    expect(send).toMatch(/keysForBody,\s*\{ tap: true \},\s*\);/);
    expect(send).toMatch(
      /\}, SEND_TEXT_TX\);[^]*?await releaseTapCapsulesWhen\(persisted, \[selfSealed\]\);/,
    );
    const edit = read("core/use-cases/messages/editMessage.ts");
    expect(edit).toMatch(/await releaseTapCapsulesWhen\(written, \[selfSealed\]\);/);
    const hook = read("features/chats/hooks/useSendWithAttachments.ts");
    expect(hook).toMatch(/const forSend = \{ tag: sealed\.id, tap: true \};/);
    expect(hook).toMatch(/releaseTapCapsules\(heldKeys, written\);/);
  });
});
