/**
 * The group index asks for nothing (the six words are never asked for a
 * group), and an owner's entry brings its owner key back after every device is lost.
 *
 *   - a full index (`GROUP_INDEX_FULL`) refuses a put by name: the put stays owed, nothing is
 *     thrown, nothing is recorded to ask about;
 *   - the next recovery (the way back's two moments: `R` opened by the words keeps the index
 *     keys, then they are read back) prunes it — dead logs, duplicates, entries that do not open
 *     under the index's key, never a live log — and the owed put goes again;
 *   - the owner's entry carries the group's owner root, sealed to `index_kem`: what the
 *     recovering device reads back derives the log's owner key.
 *
 * Real: `R` (a vault the production `prepareRecoveryVault` sealed), the index, the store over
 * real SQLite, the TS double of the index functions.
 */
import { glogRecoveryKeys, randomBytes } from "@/data/crypto/core";
import { indexIdOf, sealIndexEntry } from "@/data/crypto/v2/glogMember";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  confirmRecoveryVault,
  prepareRecoveryVault,
} from "@/core/use-cases/deviceAdmission/genesis";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import {
  deriveGroupKeys,
  keepWayBackKeys,
  readWayBackKeys,
} from "@/infrastructure/grouplog/groupKeys";
import {
  GROUP_INDEX_MAX_ENTRIES,
  GroupLogIndex,
  INDEX_PUT_DELAY_MAX_MS,
} from "@/infrastructure/grouplog/GroupLogIndex";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { ownerRootAmong } from "@/infrastructure/grouplog/ownerKeys";
import { probeIndexedLog } from "@/infrastructure/grouplog/wiring";
import { fastKdf, recoveryServer } from "../helpers/recoveryServer";
import { CONV, World } from "../helpers/groupLogWorld";
import { makeTestDb } from "../helpers/sqlite";

beforeAll(() => runRngHealthCheck());

const DAY = 86_400_000;
const SEED = new Uint8Array(64).fill(0x5e);
const NOW = "2026-11-15T10:00:00.000Z";

/** A confirmed vault for `userId`, put by the production code; `R`'s seed as signup opened it. */
async function vaultOf(userId: string) {
  const server = recoveryServer();
  const kdf = fastKdf();
  const db = makeTestDb();
  const admission = new OwnDeviceAdmissionRepository(db);
  await admission.put(
    {
      user_id: userId,
      device_id: "d1",
      path: "genesis",
      status: "needs-words",
      sealed_nonce_d: null,
      commit_value: null,
      request_payload: null,
      recovery_pub: null,
      expires_at_ms: null,
      execute_after_ms: null,
      created_at: NOW,
      updated_at: NOW,
    },
    db.tx() as never,
  );
  let R: Uint8Array | null = null;
  const prepared = await prepareRecoveryVault(
    { userId, seed: SEED, nowIso: NOW },
    {
      rpc: { invoke: server.invoke } as never,
      kdf,
      db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
      admission,
    },
  );
  db.close();
  // What R derives is recorded at the confirm, once the vault is final.
  await confirmRecoveryVault(
    { prepared },
    {
      rpc: { invoke: server.invoke } as never,
      groupKeys: { recoveryKeyOpen: async (seed: Uint8Array) => void (R = seed.slice()) },
      profileEscrow: { recoveryKeyOpen: async () => undefined },
    },
  );
  return { R: R! };
}

describe("the group index asks nothing", () => {
  it("keeps a refused put owed, prunes at the next recovery, and gives the owner its root back", async () => {
    // MUTATION: `runDue` not catching GROUP_INDEX_FULL — the daily step throws and the put is
    // owed for ever; the prune's probe calling a live log dead — the live entry is pruned; the
    // entry sealed without the owner root — the recovering owner has no key to rejoin with.
    const w = new World();
    await w.create();
    await w.quiesce();
    const own = w.devices.get("own")!;
    const vault = await vaultOf(own.account);
    const derived = deriveGroupKeys(vault.R, own.account).index;
    let counter = 0;
    const index = new GroupLogIndex({
      store: own.store,
      transport: w.double,
      keys: () => derived,
      nowMs: () => w.clock,
      // A fresh counter for each signed call (the server refuses a replayed one).
      random: () => (counter = (counter + 0.1373) % 1),
    });
    const tokens = {
      writeTokens: async (n: number) => w.double.issue(n),
      readToken: async () => w.double.issue(1)[0],
    };

    // The index fills (puts of sessions over days): the live log's owner entry and copies of
    // it, logs that no longer exist, and junk sealed to another key.
    const indexId = indexIdOf(derived.indexSignPub);
    const other = glogRecoveryKeys(randomBytes(32)).indexKem;
    const entries: Uint8Array[] = [];
    for (let i = 0; i < 40; i++)
      entries.push(
        sealIndexEntry(indexId, derived.indexKemPub, {
          logId: w.logId!,
          conversationId: CONV,
          ownerRoot: w.ownerRoot,
        }),
      );
    for (let i = 0; i < 100; i++)
      entries.push(
        sealIndexEntry(indexId, derived.indexKemPub, {
          logId: randomBytes(32),
          conversationId: `dead-${i}`,
          ownerRoot: null,
        }),
      );
    while (entries.length < GROUP_INDEX_MAX_ENTRIES)
      entries.push(
        sealIndexEntry(
          indexId,
          { x25519: other.x25519Public, mlkem: other.mlkemPublic },
          { logId: randomBytes(32), conversationId: "junk", ownerRoot: null },
        ),
      );
    for (let i = 0; i < entries.length; i++) {
      if (i % 16 === 0) w.tick(DAY);
      await w.double.indexPut({
        indexId,
        entry: entries[i],
        claim: i === 0 ? { indexSignPub: derived.indexSignPub, sig: derived.claimSig } : undefined,
      });
    }

    // The put owed for the live log is refused: still owed, nothing thrown, nothing asked.
    w.tick(DAY);
    await own.db.runInTransaction(tx => index.queue(w.logId!, tx));
    w.tick(INDEX_PUT_DELAY_MAX_MS);
    expect(await index.runDue(own.db)).toBe(0);
    const owed = () => own.db.runInTransaction(tx => own.store.dueIndexPuts(w.clock, tx));
    expect(await owed()).toHaveLength(1);

    // A recovery: `R` opened by the words keeps the way back's keys (moment 1), read back once
    // the device is active (moment 2), and the full index is pruned with them.
    let kept: Uint8Array | null = null;
    const wayBack = {
      read: async () => kept,
      write: async (b: Uint8Array) => void (kept = b.slice()),
      remove: async () => void (kept = null),
    };
    await keepWayBackKeys(wayBack, vault.R, w.clock);
    const keys = (await readWayBackKeys(wayBack))!;
    w.tick(DAY);
    const pruned = await index.prune(
      keys.indexSign,
      keys.indexKem,
      logId => probeIndexedLog({ transport: w.double, tokens }, logId),
      { wayBack: true, notMember: () => false, onlyWhenFull: true },
    );
    // 39 copies of the live log's entry, 100 dead logs, 116 that do not open.
    expect(pruned).toBe(GROUP_INDEX_MAX_ENTRIES - 1);
    expect(await index.runDue(own.db)).toBe(1);
    expect(await owed()).toHaveLength(0);

    // The owner's entry carries the owner root: a device with nothing but `R` reads it back, and
    // it derives the owner key the log names.
    const listed = await index.read(keys.indexSign, keys.indexKem);
    expect(listed.map(e => e.conversationId)).toEqual([CONV]);
    expect(listed[0].ownerRoots).toHaveLength(1);
    const s = await own.db.runInTransaction(tx => own.store.load(CONV, tx));
    expect(ownerRootAmong(listed[0].ownerRoots, w.logId!, s!.ownerPub!)).toEqual(w.ownerRoot);

    // Held by a fresh device's store, it is the owner key that store answers.
    const fresh = makeTestDb();
    try {
      const store = new GroupLogStore();
      await fresh.runInTransaction(async tx => {
        for (const root of listed[0].ownerRoots) await store.putOwnerRoot(CONV, root, tx);
      });
      const roots = await fresh.runInTransaction(tx => store.ownerRoots(CONV, tx));
      expect(ownerRootAmong(roots, w.logId!, s!.ownerPub!)).toEqual(w.ownerRoot);
    } finally {
      fresh.close();
    }
  });
});
