/**
 * An archive payload a peer wrote that does not parse is ONE row's verdict,
 * never the pass's.
 *
 * `parseArchivePayload` threw, and `reopenWaitingArchive` opens every waiting
 * row in one loop: one malformed row stopped every row
 * of the pass behind it, on every pass, for good. The live apply threw the
 * same way out of the message's transaction.
 *
 * What must hold: the parser returns a named refusal (`archive-payload-
 * malformed`, or `unsupported-suite` for a suite this build cannot read); the
 * reopen records it as that row's final state and opens the rows around it;
 * the live apply answers it as a refused message by name; and the same bytes
 * get the same answer on every redelivery.
 *
 * RULE FOR THIS FILE: every case traces to the verdict contract in
 * `archiveEnvelope.ts` (`parseArchivePayload`) and `receiveArchiveMessage.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  lastRunBuildKey,
  reopenConversationsAwaitingKey,
  sweepUpdateRequiredAfterUpdate,
} from "@/infrastructure/sync/updateRequiredSweep";
import { shutFlagsFor } from "@/presentation/hooks/shutFlags";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { mintArchiveKey, sealArchiveMessage } from "@/data/crypto/v2/archiveKey";
import {
  ARCHIVE_ENCRYPTION_VERSION,
  encodeArchivePayload,
  parseArchivePayload,
} from "@/data/crypto/v2/archiveEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { groupOpenState } from "@/core/use-cases/messages/openVerdict";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { sealLayer } from "@/data/crypto/v2/sealedLayer";
import { padPlaintext } from "@/data/crypto/v2/padding";
import { encodeMessageBody } from "@/data/crypto/v2/messageBody";

const GROUP = "pub-1";
const VERSION = "0".repeat(32);
const KEY = mintArchiveKey({ groupId: GROUP, key: new Uint8Array(32).fill(1) });
const KEY_ID = toBase64(KEY.keyId);
const signer = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));

const bodyFor = (id: string, n: number) =>
  encodeBoundBody(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: "x",
      conversationId: GROUP,
      messageId: id,
      versionId: VERSION,
      purpose: "message",
      sentAtMs: n * 1000,
      addressed: [],
      rosterVersions: [],
    },
    { text: `words of ${id}` },
    requireKnownSuite,
  );

/** A real archive message from x, bound to its row. */
const goodPayload = (id: string, n: number) =>
  encodeArchivePayload(
    sealArchiveMessage({
      key: KEY,
      senderUserId: "x",
      senderDeviceId: "ios-x",
      plaintext: bodyFor(id, n),
      signingSecretKey: signer.secretKey,
      nonce: new Uint8Array(24).fill(n),
    }),
  );

/** A good payload with one field replaced (undefined: removed). */
function patched(field: string, value: unknown, base = goodPayload("m-x", 9)): string {
  const obj = JSON.parse(base) as Record<string, unknown>;
  if (value === undefined) delete obj[field];
  else obj[field] = value;
  return JSON.stringify(obj);
}

/** Sniffed as an archive message (type + v), sized wrong: the nonce is 23 bytes. */
const MALFORMED = patched("nonce", toBase64(new Uint8Array(23).fill(2)));

let db: TestDb;
let messages: MessageRepository;
let openState: MessageOpenStateRepository;

beforeEach(() => {
  db = makeTestDb();
  messages = new MessageRepository(db as never);
  openState = new MessageOpenStateRepository(db as never);
});
afterEach(() => db.close());

function store(id: string, n: number, payload: string): void {
  db.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         encryption_version, sent_at, version_id, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      GROUP,
      "x",
      payload,
      ARCHIVE_ENCRYPTION_VERSION,
      new Date(n * 1000).toISOString(),
      VERSION,
      n,
    );
}

const contentOf = (id: string) =>
  (
    db.raw.prepare(`SELECT encrypted_content FROM messages WHERE message_id = ?`).get(id) as {
      encrypted_content: string;
    }
  ).encrypted_content;

const verdictOf = (id: string) =>
  db.raw
    .prepare(`SELECT state, reason, detail FROM message_open_state WHERE message_id = ?`)
    .get(id) as { state: string; reason: string; detail: string } | undefined;

function adapter(): GroupMessageCryptoAdapter {
  return new GroupMessageCryptoAdapter(
    async () =>
      ({
        ownDeviceRegistration: async () => "registered",
        cryptoModelFor: async () => "archive",
        selfUserId: "me",
        selfDeviceId: "ios-me",
        db: { runInTransaction: (fn: never) => db.runInTransaction(fn) },
        openKeyBytes: () => KEY.key,
        senderTrust: { after: () => undefined, request: () => undefined },
        archiveKeys: {
          find: async (_c: string, keyId: string) =>
            keyId === KEY_ID
              ? { key_id: keyId, sealed_key: "sealed", group_state_hash: null }
              : null,
        },
        signerPublicKey: async (userId: string) => (userId === "x" ? signer.publicKey : null),
        messages,
        openState,
        attachments: { upsertFromSync: async () => undefined },
        addressedDevices: { record: async () => undefined },
        direct: {
          sealForSelf: async (text: string) => `anc3:${text}`,
          sealAttachmentKey: async (hex: string) => `anc3:${hex}`,
        },
      }) as never,
  );
}

async function reopen(crypto: GroupMessageCryptoAdapter): Promise<number> {
  const internals = crypto as unknown as {
    config: () => Promise<unknown>;
    reopenWaitingArchive: (id: string, c: unknown, now: string) => Promise<number>;
  };
  return internals.reopenWaitingArchive.call(
    crypto,
    GROUP,
    await internals.config.call(crypto),
    "2026-11-20T10:00:00.000Z",
  );
}

describe("the parser answers a verdict, never a throw", () => {
  it("reads a good payload", () => {
    const parsed = parseArchivePayload(goodPayload("m-1", 1));
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["not JSON", "{not json"],
    ["not an object", "[1,2]"],
    ["another type", patched("type", "group")],
    ["another version", patched("v", 6)],
    ["no suite", patched("suite", undefined)],
    ["no group", patched("group_id", undefined)],
    ["no sender device", patched("sender_device_id", "")],
    ["key id of 31 bytes", patched("key_id", toBase64(new Uint8Array(31)))],
    ["key id that is not base64", patched("key_id", "!".repeat(44))],
    ["nonce of 23 bytes", MALFORMED],
    ["signature of 63 bytes", patched("signature", toBase64(new Uint8Array(63)))],
    ["no ciphertext", patched("ciphertext", "")],
  ])("%s is archive-payload-malformed", (_what, payload) => {
    // MUTATION: the old throwing parser — every case throws instead of answering.
    const parsed = parseArchivePayload(payload);
    expect(parsed).toMatchObject({ ok: false, reason: "archive-payload-malformed" });
  });

  it("a suite this build cannot read is its own fact, not malformed", () => {
    expect(parseArchivePayload(patched("suite", 42))).toMatchObject({
      ok: false,
      reason: "unsupported-suite",
      suite: 42,
    });
  });

  it("a session suite (2) is the writer's fault by name: malformed, wrong-scope", () => {
    // MUTATION: `parseArchivePayload` catching only `UnsupportedSuiteError` and
    //   `MissingSuiteError` (the merge) — `SuiteScopeError` is thrown out of the parser.
    const parsed = parseArchivePayload(patched("suite", 2));
    expect(parsed).toMatchObject({ ok: false, reason: "archive-payload-malformed" });
    expect(parsed.ok === false && parsed.detail).toContain("wrong-scope: ");
  });

  it("a malformed archive row is a refusal on screen, not a wait", () => {
    expect(groupOpenState("archive-payload-malformed")).toBe("refused");
  });
});

describe("the reopen pass: one malformed row between two good ones", () => {
  it("both good rows open, the bad one is named, on every pass", async () => {
    store("m-001", 1, goodPayload("m-001", 1));
    store("m-002", 2, MALFORMED);
    store("m-003", 3, goodPayload("m-003", 3));
    const crypto = adapter();

    // MUTATION: `parseArchivePayload` throwing again — the pass rejects at
    // m-002 and m-003 (and m-001's write, in the same turn) never lands.
    expect(await reopen(crypto)).toBe(2);
    expect(contentOf("m-001")).toBe("anc3:words of m-001");
    expect(contentOf("m-003")).toBe("anc3:words of m-003");
    expect(contentOf("m-002")).toBe(MALFORMED);
    expect(verdictOf("m-002")).toMatchObject({
      state: "refused",
      reason: "archive-payload-malformed",
    });
    expect(verdictOf("m-002")!.detail).toContain("nonce");

    // Redelivered: the same bytes, the same verdict, and the pass still runs.
    expect(await reopen(crypto)).toBe(0);
    expect(contentOf("m-002")).toBe(MALFORMED);
    expect(verdictOf("m-002")).toMatchObject({
      state: "refused",
      reason: "archive-payload-malformed",
    });
  });
});

describe("an archive payload naming a session suite is one row's verdict", () => {
  const SUITE_2_PAYLOAD = patched("suite", 2, goodPayload("m-002", 2));

  it("the reopen opens the rows around it and records it refused, on every pass", async () => {
    store("m-001", 1, goodPayload("m-001", 1));
    store("m-002", 2, SUITE_2_PAYLOAD);
    store("m-003", 3, goodPayload("m-003", 3));
    const crypto = adapter();
    // MUTATION: `SuiteScopeError` rethrown by the parser — the row is `reopen-failed`, a local
    //   fault, nothing recorded, and it is tried again at every pass for ever.
    expect(await reopen(crypto)).toBe(2);
    expect(contentOf("m-001")).toBe("anc3:words of m-001");
    expect(contentOf("m-003")).toBe("anc3:words of m-003");
    expect(verdictOf("m-002")).toMatchObject({
      state: "refused",
      reason: "archive-payload-malformed",
    });
    expect(verdictOf("m-002")!.detail).toContain("wrong-scope: ");
    expect(await reopen(crypto)).toBe(0);
    expect(verdictOf("m-002")).toMatchObject({
      state: "refused",
      reason: "archive-payload-malformed",
    });
  });

  it("the live open answers it, so the apply commits and the cursor moves", async () => {
    const crypto = adapter();
    const open = (id: string, n: number, payload: string) =>
      crypto.open({
        payload,
        conversationId: GROUP,
        senderUserId: "x",
        messageId: id,
        versionId: VERSION,
        sentAt: new Date(n * 1000).toISOString(),
        editedAt: null,
        nowIso: "2026-11-20T10:00:00.000Z",
        nowMs: Date.parse("2026-11-20T10:00:00.000Z"),
        tx: db.tx() as never,
      });
    // MUTATION: rethrown — `open` rejects with `SuiteScopeError` inside the apply's transaction,
    //   and every member's conversation cursor stays where it was, for good.
    await expect(open("m-002", 2, SUITE_2_PAYLOAD)).resolves.toMatchObject({
      ok: false,
      reason: "archive-payload-malformed",
      retryable: false,
    });
    await expect(open("m-003", 3, goodPayload("m-003", 3))).resolves.toMatchObject({ ok: true });
  });
});

describe("the live apply: a malformed row is a refused message by name", () => {
  const openOne = (crypto: GroupMessageCryptoAdapter, id: string, n: number, payload: string) =>
    crypto.open({
      payload,
      conversationId: GROUP,
      senderUserId: "x",
      messageId: id,
      versionId: VERSION,
      sentAt: new Date(n * 1000).toISOString(),
      editedAt: null,
      nowIso: "2026-11-20T10:00:00.000Z",
      nowMs: Date.parse("2026-11-20T10:00:00.000Z"),
      tx: db.tx() as never,
    });

  it("answers the refusal, and the next message opens; again on redelivery", async () => {
    const crypto = adapter();
    for (let round = 0; round < 2; round++) {
      // MUTATION: the old throwing parser — `open` rejects instead of answering.
      await expect(openOne(crypto, "m-002", 2, MALFORMED)).resolves.toMatchObject({
        ok: false,
        reason: "archive-payload-malformed",
        retryable: false,
      });
      await expect(openOne(crypto, "m-003", 3, goodPayload("m-003", 3))).resolves.toMatchObject({
        ok: true,
        text: "words of m-003",
      });
    }
  });
});

/**
 * A body this build is too old to read, sealed and signed by a member under the archive
 * key: the ENVELOPE is current, so only the body's reader can say it.
 */
const boundFields = (id: string, n: number, suite: number) =>
  canonicalBytes([
    "anchat-message-body-v2",
    suite,
    "x",
    GROUP,
    id,
    VERSION,
    "message",
    n * 1000,
    canonicalBytes([]),
    canonicalBytes([]),
    encodeMessageBody({ text: `words of ${id}` }),
  ]);
const signedArchive = (plaintext: Uint8Array, n: number) =>
  encodeArchivePayload(
    sealArchiveMessage({
      key: KEY,
      senderUserId: "x",
      senderDeviceId: "ios-x",
      plaintext,
      signingSecretKey: signer.secretKey,
      nonce: new Uint8Array(24).fill(n),
    }),
  );
/** The body names suite 42. */
const suite42 = (id: string, n: number) =>
  signedArchive(sealLayer(boundFields(id, n, 42), "content"), n);
/** The body's sealed layer carries extension type 99. */
const extension99 = (id: string, n: number) =>
  signedArchive(
    padPlaintext(
      canonicalBytes([
        canonicalBytes([new TextEncoder().encode("99"), new Uint8Array([1])]),
        boundFields(id, n, CURRENT_SUITE.id),
      ]),
      "content",
    ),
    n,
  );

describe("a body this build cannot read is one row's verdict", () => {
  it.each([
    ["a body naming suite 42", suite42, "unsupported-suite", "suite 42"],
    ["a sealed extension of type 99", extension99, "unsupported-extension", "sealed extension 99"],
  ] as const)(
    "%s: the reopen opens the rows around it and names it",
    async (_n, make, reason, detail) => {
      store("m-001", 1, goodPayload("m-001", 1));
      store("m-002", 2, make("m-002", 2));
      store("m-003", 3, goodPayload("m-003", 3));
      const crypto = adapter();
      // MUTATION: `readGroupBody` rethrowing it — the pass rejects and no row is written.
      expect(await reopen(crypto)).toBe(2);
      expect(contentOf("m-001")).toBe("anc3:words of m-001");
      expect(contentOf("m-003")).toBe("anc3:words of m-003");
      // Its own state, apart from a refusal: drawn as
      // "Update the app to read this message", never "Unable to decrypt".
      // MUTATION: `groupOpenState` folding it into `refused` — the state reads "refused".
      expect(verdictOf("m-002")).toEqual({ state: "update-required", reason, detail });
      // The same bytes on the next pass: the same verdict, and the pass still runs.
      expect(await reopen(crypto)).toBe(0);
      expect(verdictOf("m-002")).toEqual({ state: "update-required", reason, detail });
    },
  );

  it.each([
    ["a body naming suite 42", suite42, "unsupported-suite"],
    ["a sealed extension of type 99", extension99, "unsupported-extension"],
  ] as const)(
    "%s: the live open answers it, so the apply commits and the cursor moves",
    async (_n, make, reason) => {
      const crypto = adapter();
      const open = (id: string, n: number, payload: string) =>
        crypto.open({
          payload,
          conversationId: GROUP,
          senderUserId: "x",
          messageId: id,
          versionId: VERSION,
          sentAt: new Date(n * 1000).toISOString(),
          editedAt: null,
          nowIso: "2026-11-20T10:00:00.000Z",
          nowMs: Date.parse("2026-11-20T10:00:00.000Z"),
          tx: db.tx() as never,
        });
      // MUTATION: rethrown — `open` rejects inside the apply's transaction, and SyncEngine leaves
      //   the conversation's cursor where it was, for every member, for good.
      await expect(open("m-002", 2, make("m-002", 2))).resolves.toMatchObject({
        ok: false,
        reason,
        retryable: false,
      });
      // Kept apart from a malformed body AND from a refusal: its own state.
      expect(groupOpenState(reason)).toBe("update-required");
      await expect(open("m-003", 3, goodPayload("m-003", 3))).resolves.toMatchObject({ ok: true });
    },
  );

  it("a row filed under another account than its signer is refused before any lookup", async () => {
    // Signed by x, filed under y: refused by name, never `unknown-signer` for y.
    db.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
           encryption_version, sent_at, version_id, server_seq)
         VALUES ('m-009', ?, 'y', ?, ?, ?, ?, 9)`,
      )
      .run(
        GROUP,
        goodPayload("m-009", 9),
        ARCHIVE_ENCRYPTION_VERSION,
        new Date(9000).toISOString(),
        VERSION,
      );
    expect(await reopen(adapter())).toBe(0);
    expect(verdictOf("m-009")).toMatchObject({ state: "refused", reason: "sender-mismatch" });
  });
});

describe("after an app update, update-required rows are asked again", () => {
  const ME = "me";
  /** One boot of the account, as CompositionRoot runs it once the device acts. */
  const boot = async (runningBuild: string | null, reopenOne: (id: string) => Promise<void>) => {
    const requested: string[] = [];
    await sweepUpdateRequiredAfterUpdate({ userId: ME, runningBuild, db: db as never });
    await reopenConversationsAwaitingKey(
      { messages, requestReopen: id => requested.push(id) },
      "boot",
    );
    for (const id of requested) await reopenOne(id);
    return requested;
  };
  /** The reconcile the pass queues: here, the archive reopen of that conversation. */
  const reopenWith = (crypto: GroupMessageCryptoAdapter) => async (id: string) => {
    expect(id).toBe(GROUP);
    await reopen(crypto);
  };
  /** Offline: the queued reconcile goes to the network and fails; nothing is opened. */
  const offline = async () => {
    throw new Error("offline");
  };
  const judgedByOldBuild = (id: string, detail: string) =>
    db.runInTransaction(tx =>
      openState.record(
        {
          messageId: id,
          versionId: VERSION,
          state: "update-required",
          reason: "unsupported-suite",
          detail,
        },
        tx as never,
      ),
    );
  /**
   * The old build's leftovers: both rows `update-required`, drawn "Update the app".
   * This build reads m-002 (a suite the old one lacked); m-001 names a suite this
   * build does not know either.
   */
  const leftByOldBuild = async () => {
    await AsyncStorage.setItem(lastRunBuildKey(ME), "1");
    store("m-001", 1, suite42("m-001", 1));
    store("m-002", 2, goodPayload("m-002", 2));
    await judgedByOldBuild("m-001", "suite 42");
    await judgedByOldBuild("m-002", "suite 2");
    expect(shutFlagsFor(false, "update-required")).toEqual({ decrypt_unsupported: true });
  };
  const opensAsThisBuildCan = () => {
    expect(contentOf("m-002")).toBe("anc3:words of m-002");
    expect(verdictOf("m-002")).toBeUndefined();
    // Still unreadable here: `update-required` again, by name.
    expect(verdictOf("m-001")).toEqual({
      state: "update-required",
      reason: "unsupported-suite",
      detail: "suite 42",
    });
  };

  beforeEach(async () => {
    await AsyncStorage.removeItem(lastRunBuildKey(ME));
  });

  it("the updated build's boot sweeps and reopens", async () => {
    await leftByOldBuild();
    // MUTATION: no sweep (its UPDATE removed) — m-002 stays "Update the app".
    expect(await boot("2", reopenWith(adapter()))).toEqual([GROUP]);
    expect(await AsyncStorage.getItem(lastRunBuildKey(ME))).toBe("2");
    opensAsThisBuildCan();
  });

  it("killed after the sweep, before the pass: the next boot reopens", async () => {
    await leftByOldBuild();
    await sweepUpdateRequiredAfterUpdate({ userId: ME, runningBuild: "2", db: db as never });
    expect(verdictOf("m-002")?.state).toBe("awaiting-key");
    // (killed here: the pass never ran, and the build is stored)
    // MUTATION: the boot pass removed (or the reopen kept only in memory) — nothing is
    //   requested, and the rows wait for good: their keys are here already.
    expect(await boot("2", reopenWith(adapter()))).toEqual([GROUP]);
    opensAsThisBuildCan();
  });

  it("offline at the first boot after the update: the reconnect reopens", async () => {
    await leftByOldBuild();
    await expect(boot("2", offline)).rejects.toThrow("offline");
    expect(verdictOf("m-002")?.state).toBe("awaiting-key");
    const requested: string[] = [];
    await reopenConversationsAwaitingKey(
      { messages, requestReopen: id => requested.push(id) },
      "reconnect",
    );
    expect(requested).toEqual([GROUP]);
    await reopenWith(adapter())(GROUP);
    opensAsThisBuildCan();
    // Nothing waits any more: the next connection asks nothing.
    expect(await messages.listConversationsWithRowsAwaitingKey()).toEqual([]);
  });

  it("the same build sweeps nothing; a binary with no build is said and sweeps nothing", async () => {
    await AsyncStorage.setItem(lastRunBuildKey(ME), "2");
    store("m-001", 1, suite42("m-001", 1));
    await reopen(adapter());
    await expect(
      sweepUpdateRequiredAfterUpdate({ userId: ME, runningBuild: "2", db: db as never }),
    ).resolves.toEqual({ kind: "same-build" });
    await expect(
      sweepUpdateRequiredAfterUpdate({ userId: ME, runningBuild: null, db: db as never }),
    ).resolves.toEqual({ kind: "build-unknown" });
    expect(verdictOf("m-001")?.state).toBe("update-required");
  });

  it("is wired at every boot once the device acts, and at every reconnect", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    const boot = root.slice(root.indexOf('"messages.update_sweep",'));
    expect(boot).toContain("runningBuild: Application.nativeBuildVersion ?? null,");
    expect(boot.indexOf("await sweepUpdateRequiredAfterUpdate(")).toBeLessThan(
      boot.indexOf('await awaitingKeyPass("boot");'),
    );
    expect(root).toContain('() => awaitingKeyPass("reconnect"),');
    expect(root).toContain("awaitingKeyReconnect: unwireAwaitingKeyReconnect,");
  });
});
