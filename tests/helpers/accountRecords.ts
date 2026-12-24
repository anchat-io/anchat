/**
 * The account records over a real LocalDb: the real AccountRecordSync,
 * repository and projections; the seed and the transport are the test's.
 *
 * `account_records_local` and `contacts` are created here exactly as the app's schema has
 * them, because local migration 0207 (which creates them) is C1's package: when it lands,
 * `ensureRecordTables` finds them and creates nothing.
 */
import { flagHandedDoors, raiseHandedDoorsOnUnblock } from "@/core/use-cases/blocks/blockCalls";
import { queueRingFlags } from "@/infrastructure/delivery/doorKeeper";
import { MAILBOX_RINGS_OFF_OP } from "@/core/use-cases/settings";
import { generateUUID } from "@/shared/uuid";
import type { LocalDbFixture } from "./localDb";
import { AccountRecordRepository } from "@/data/repositories/AccountRecordRepository";
import { ConversationBackgroundRepository } from "@/data/repositories/ConversationBackgroundRepository";
import { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import {
  ConversationMuteRepository,
  ConversationPinRepository,
} from "@/data/repositories/ConversationMutePinRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { AccountRecordSync } from "@/infrastructure/records/AccountRecordSync";
import { seedRecordsRoot } from "@/infrastructure/records/recordsRoot";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { Tx } from "@/infrastructure/db";

export function ensureRecordTables(f: LocalDbFixture): void {
  f.raw.exec(`
    CREATE TABLE IF NOT EXISTS account_records_local (
      record_id TEXT PRIMARY KEY,
      kind      TEXT NOT NULL,
      key       TEXT NOT NULL,
      epoch     INTEGER NOT NULL,
      version   INTEGER NOT NULL,
      set_at    INTEGER NOT NULL,
      body      TEXT NOT NULL,
      deleted   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contacts (
      peer_user_id    TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      generation      INTEGER NOT NULL,
      state           TEXT NOT NULL,
      updated_ms      INTEGER NOT NULL
    );
  `);
}

/** A fixed 64-byte seed (a device's SeedStorage seed is 64 bytes). */
export const TEST_SEED = new Uint8Array(64).map((_, i) => (i * 7 + 3) & 0xff);

export interface RecordsHarness {
  sync: AccountRecordSync;
  repo: AccountRecordRepository;
  outbox: OutboxRepository;
  /** The topics' cursors (the records topic's is moved by a listing after a gap). */
  syncState: SyncStateRepository;
  /** Every job the sync started, awaited. */
  settle(): Promise<void>;
  /** Seed reads so far (each `withRoot`). */
  seedReads(): number;
}

export function makeRecords(
  f: LocalDbFixture,
  opts: {
    userId: string;
    deviceId?: string;
    seed?: Uint8Array;
    rpc?: Pick<RpcClient, "invoke">;
    now?: () => number;
    isPrimary?: boolean;
    ownPoolLanded?: (tx: Tx) => Promise<void>;
    onCurrent?: () => void;
    /** The cursor writer, when a spec makes it fail. */
    syncState?: Pick<SyncStateRepository, "setLastSeq">;
  },
): RecordsHarness {
  ensureRecordTables(f);
  const repo = new AccountRecordRepository(f.db as never);
  const outbox = new OutboxRepository(f.db as never, opts.userId);
  const syncState = new SyncStateRepository(f.db as never);
  const jobs: Promise<void>[] = [];
  let reads = 0;
  const seed = opts.seed ?? TEST_SEED;
  const sync = new AccountRecordSync({
    selfUserId: () => opts.userId,
    ownDeviceId: async () => opts.deviceId ?? "device-a",
    isPrimary: async () => opts.isPrimary ?? false,
    db: f.db,
    syncState: opts.syncState ?? syncState,
    repo,
    projections: {
      muteRepo: new ConversationMuteRepository(f.db as never),
      pinRepo: new ConversationPinRepository(f.db as never),
      folderRepo: new ConversationFolderRepository(),
      backgroundRepo: new ConversationBackgroundRepository(f.db as never),
      privacyExceptions: new ConversationPrivacyExceptionRepository(f.db as never),
      // Another device's call block laid here silences the doors handed to that person:
      // the ring-flag op it queues is what this helper's specs read off the outbox.
      silenceDoorsHandedTo: (tx, peerUserId) =>
        flagHandedDoors(tx, peerUserId, false, {
          doors: { queueRingFlagsFor: (via, doors, o) => queueRingFlags(via, outbox, doors, o) },
          now: Date.now,
        }),
      // Another device's unblock over a block held here raises them again (N6's mirror).
      raiseDoorsHandedTo: (tx, peerUserId) =>
        raiseHandedDoorsOnUnblock(tx, peerUserId, {
          doors: { queueRingFlagsFor: (via, doors, o) => queueRingFlags(via, outbox, doors, o) },
          now: Date.now,
        }),
      // Another device's calls-off laid over a different value: the mailboxes told again.
      queueRingsOff: async (tx, off) => {
        await outbox.enqueue(tx, {
          op: MAILBOX_RINGS_OFF_OP,
          idempotency_key: generateUUID(),
          payload: { off },
        });
      },
    },
    outbox,
    rpc: opts.rpc ?? {
      invoke: async (op: string) => {
        throw new Error(`no transport in this test (${op})`);
      },
    },
    root: seedRecordsRoot(
      () => "root-1",
      async () => {
        reads++;
        return seed.slice();
      },
    ),
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
    ...(opts.ownPoolLanded ? { ownPoolLanded: opts.ownPoolLanded } : {}),
    ...(opts.onCurrent ? { onCurrent: opts.onCurrent } : {}),
    now: opts.now,
  });
  return {
    sync,
    repo,
    outbox,
    syncState,
    async settle() {
      while (jobs.length > 0) await Promise.all(jobs.splice(0));
    },
    seedReads: () => reads,
  };
}
