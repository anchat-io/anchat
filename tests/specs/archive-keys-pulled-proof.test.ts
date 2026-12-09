/**
 * A public (archive-model) group's share pull counts as `keys-pulled`, as a
 * private group's does. The purge of a retired signed
 * prekey waits for every group's mailbox to have been taken after the grace,
 * and an archive group never said so: every account in a public group logged
 * `spk.purge_not_proven missing keys-pulled:<group>` for good, and kept its
 * retired keys.
 *
 * Proven only when the pull completed and settled EVERY share it was served —
 * opened and stored, or refused for good — and written in the transaction that
 * settles them. A share it cannot open yet may be the bootstrap that still
 * needs the retired pair.
 */
import { sealLabelled, LABEL_ARCHIVE_KEY_SHARE } from "@/data/crypto/v2/boundPlaintext";
import { encodeArchiveKeyShare } from "@/core/use-cases/archive/answerArchiveWants";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { RetryBarrierRepository, SELF } from "@/data/repositories/MessageRetryRepository";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { SignedPrekeyKeeper } from "@/infrastructure/sync/SignedPrekeyKeeper";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

/** Each envelope's outcome, by the sealed bytes the server served. */
const mockOpen = jest.fn();
jest.mock("@/core/use-cases/messages/decryptDirectMessage", () => ({
  ...jest.requireActual("@/core/use-cases/messages/decryptDirectMessage"),
  openDirectEnvelope: (...args: unknown[]) => mockOpen(...args),
}));
// The sessions an open steps: their own spec. Here only whether one was stepped.
jest.mock("@/data/crypto/v2/sessionBatch", () => ({
  SessionBatch: class {
    private n = 0;
    record() {
      this.n += 1;
    }
    isEmpty() {
      return this.n === 0;
    }
    async commit() {
      return async () => {};
    }
  },
}));
// The purge's last step reads unopened messages under the device identity: its
// own spec (signed-prekey-keeper). Here, nothing names the pair.
jest.mock("@/data/crypto/v2/secretStore", () => ({
  ...jest.requireActual("@/data/crypto/v2/secretStore"),
  openDeviceIdentitySecret: () => ({
    x25519Priv: new Uint8Array(32),
    mlkemSeed: new Uint8Array(64),
  }),
}));

const GROUP = "pub-1";
const KEY = new Uint8Array(32).fill(1);
const KEY_ID = toBase64(archiveKeyId(KEY));

/** A share whose envelope opens as `kind` says (the mock reads it back). */
const shareRow = (kind: string, id = kind) => ({
  share_id: id,
  key_id: KEY_ID,
  sender_user_id: "zoe",
  sealed_share: toBase64(new TextEncoder().encode(kind)),
  created_at: 1,
});

let f: LocalDbFixture;
let barrier: RetryBarrierRepository;

beforeEach(async () => {
  f = await makeLocalDb();
  barrier = new RetryBarrierRepository(f.db as never);
  mockOpen.mockReset();
  mockOpen.mockImplementation(async (sealed: Uint8Array) => {
    const kind = new TextDecoder().decode(sealed);
    if (kind === "ok") {
      return {
        ok: true,
        suite: 1,
        plaintext: sealLabelled(
          LABEL_ARCHIVE_KEY_SHARE,
          encodeArchiveKeyShare(KEY_ID, KEY, null),
          1,
        ),
        session: { peerUserId: "zoe" },
      };
    }
    return { ok: false, reason: kind };
  });
});
afterEach(async () => {
  await f.close();
});

const keysPulled = async () => (await barrier.factsFor([GROUP])).get(`${GROUP}|keys-pulled`);

function adapter(opts: { shares?: unknown[]; fetchFails?: Error; saveFails?: Error }) {
  const invoked: string[] = [];
  /** The transaction each write was handed: the key's store and the marker. */
  const txs: { saved: unknown[]; noted: unknown[] } = { saved: [], noted: [] };
  const crypto = new GroupMessageCryptoAdapter(
    async () =>
      ({
        ownDeviceRegistration: async () => "registered",
        cryptoModelFor: async () => "archive",
        noteKeysPulled: async () => {
          throw new Error("an archive group is noted in its settling transaction, not after");
        },
        noteKeysPulledIn: (c: string, at: string, tx: never) => {
          txs.noted.push(tx);
          return barrier.note(c, "keys-pulled", at, tx);
        },
        selfUserId: "me",
        selfDeviceId: "ios-me",
        db: f.db,
        sessions: {},
        prekeySecrets: { deleteOneTimePrekey: async () => undefined },
        sealKeyBytes: () => "sealed-key",
        emitter: { emitImmediate: () => undefined },
        senderTrust: { after: () => undefined },
        archiveKeys: {
          save: async (_row: unknown, tx: unknown) => {
            txs.saved.push(tx);
            if (opts.saveFails) throw opts.saveFails;
          },
          missingKeyIds: async () => [],
          listForConversation: async () => [],
          find: async () => null,
          // An own device's key package left nothing here: its own specs.
          eraClaimsFor: async () => [],
          openSettled: async () => false,
        },
        messages: { listAwaitingGroupKey: async () => [] },
        queuedHandOvers: async () => [],
        wakeHandOvers: async () => 0,
        rpc: {
          invoke: async (op: string) => {
            invoked.push(op);
            if (op === "archivekey.fetch-shares") {
              if (opts.fetchFails) throw opts.fetchFails;
              return { shares: opts.shares ?? [], next_cursor: null };
            }
            if (op === "archivekey.wants") return { wants: [] };
            return {};
          },
        },
      }) as never,
  );
  // The chain the wants are judged on: its own specs.
  jest
    .spyOn(GroupMessageCryptoAdapter.prototype as never, "chainFor")
    .mockResolvedValue({ kind: "verified", members: [], hashes: [] } as never);
  return { crypto, invoked, txs };
}

describe("an archive group's share pull proves keys-pulled", () => {
  it("after a pull that opened and stored every share", async () => {
    const before = new Date().toISOString();
    const h = adapter({ shares: [shareRow("ok")] });
    await h.crypto.reconcile(GROUP);
    // MUTATION: the archive branch writes no marker (the bug) — the purge waits for ever.
    expect(await keysPulled()).toBeDefined();
    // When the pull BEGAN, as a private group's: before its fetch.
    expect((await keysPulled())! >= before).toBe(true);
    expect(h.invoked).toContain("archivekey.ack-shares");
    // MUTATION: the marker written in a transaction of its own after the keys'
    // commit — a device that dies between the two proves nothing it stored, or
    // (the other order) proves what it never stored.
    expect(h.txs.noted).toHaveLength(1);
    expect(h.txs.noted[0]).toBe(h.txs.saved[0]);
  });

  it("after a pull of an empty mailbox, and of shares refused for good", async () => {
    await adapter({ shares: [] }).crypto.reconcile(GROUP);
    expect(await keysPulled()).toBeDefined();

    await f.db.execute(`DELETE FROM retry_barrier`);
    await adapter({ shares: [shareRow("replayed")] }).crypto.reconcile(GROUP);
    expect(await keysPulled()).toBeDefined();
  });

  it("not while a share cannot be opened yet, and it says why", async () => {
    const info = jest.spyOn(logger, "info");
    await adapter({ shares: [shareRow("ok"), shareRow("no-session", "s2")] }).crypto.reconcile(
      GROUP,
    );
    // MUTATION: settled judged on the acknowledged shares only, or the waiting
    // share ignored — the pair a pending bootstrap needs could be deleted.
    expect(await keysPulled()).toBeUndefined();
    expect(info).toHaveBeenCalledWith("archiveCrypto.keys_not_settled", {
      conversationId: GROUP,
      waiting: 1,
      reasons: "no-session",
    });
    info.mockRestore();
  });

  it("not on a failed pull", async () => {
    const err = new Error("socket closed");
    await expect(adapter({ fetchFails: err }).crypto.reconcile(GROUP)).rejects.toBe(err);
    expect(await keysPulled()).toBeUndefined();
  });

  it("not when the transaction that settles the shares rolls back", async () => {
    const err = new Error("disk full");
    await expect(
      adapter({ shares: [shareRow("ok")], saveFails: err }).crypto.reconcile(GROUP),
    ).rejects.toBe(err);
    // MUTATION: the marker written after (or apart from) the settling commit
    // survives the failure and proves a pull whose keys were never stored.
    expect(await keysPulled()).toBeUndefined();
  });
});

describe("the purge proceeds for an account in a public group", () => {
  it("deletes the retired pair once the public group's pull has proven itself", async () => {
    const h = adapter({ shares: [shareRow("ok")] });
    const SERVER_NOW = Date.now();
    const purged: string[] = [];
    const keeper = new SignedPrekeyKeeper({
      db: {
        runInTransaction: (fn: (tx: never) => Promise<unknown>) =>
          f.db.runInTransaction(fn as never),
      },
      prekeySecrets: {
        listRetiredSignedPrekeys: async () => [
          { key_id: "spk-1", retired_at: new Date(SERVER_NOW - 48 * 3_600_000).toISOString() },
        ],
        findOne: async () => ({ sealed_secret: "sealed" }),
      },
      marks: {
        purge: async (_u: string, _d: string, spkId: string) => {
          purged.push(spkId);
          return true;
        },
      },
      outbox: {},
      unopened: { listOpenable: async () => [] },
      heldHandshakes: async () => ({ names: new Set<string>(), unknown: 0 }),
      barrier,
      rpc: { invoke: async () => ({}) },
      clock: { nowMs: () => SERVER_NOW, measuredWithin: () => true },
      policy: { graceMs: 24 * 3_600_000 },
      signedTimeQuantumMs: 24 * 3_600_000,
      identity: async () => ({ userId: "me", deviceId: "ios-me", wrapKey: new Uint8Array(32) }),
      activeGroupIds: async () => [GROUP],
      drains: {
        fullSync: () => barrier.note(SELF, "synced", new Date().toISOString()),
        drainMailbox: () => barrier.note(SELF, "mailbox-drained", new Date().toISOString()),
        pullShares: async (id: string) => {
          await h.crypto.reconcile(id);
        },
      },
      membershipRefused: () => undefined,
      schedule: () => undefined,
      isRunning: () => true,
    } as never);

    // MUTATION: no archive marker — `not-proven`, missing keys-pulled:pub-1.
    expect(await keeper.purgeIfProven()).toEqual({
      kind: "purged",
      spkIds: ["spk-1"],
      kept: [],
    });
    expect(purged).toEqual(["spk-1"]);
  });
});
