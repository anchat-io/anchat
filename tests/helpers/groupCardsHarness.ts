/**
 * One device's `GroupCards` service over REAL SQLite (the laned local database,
 * the real `GroupCardRepository`, `ProfileKeyRepository` and `OutboxRepository`),
 * and a server that models the two functions it calls.
 *
 * The seams are the ones the service owns: the network (`rpc`), the archive side
 * (`archive`, given by each spec), time (`sleep`), and what it asks of the rest
 * of the app (a profile read, a keyring write). Everything it DECIDES — what is
 * owed, what is settled, what is stored — runs against the database.
 */
import { GroupCardRepository } from "@/data/repositories/GroupCardRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import {
  GROUP_CARD_PUBLISH_OP,
  GROUP_CARD_RESOLVE_GATHER_MS,
  GROUP_CARDS_FETCH_OP,
  GroupCards,
  type GroupCardsDeps,
} from "@/infrastructure/profile/GroupCards";
import type { Tx } from "@/infrastructure/db";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { makeLanedTestDb, type LanedTestDb } from "./localDb";
import { fakeSealer } from "./profileFixture";

const T = "2026-11-02T12:00:00.000Z";

/** A row as the server holds and serves it. */
export interface ServerCard {
  archive_key_id: string;
  profile_epoch: number;
  sealed: string;
}

export interface CardCall {
  /** The account whose session made the call. */
  caller: string;
  op: string;
  payload: Record<string, unknown>;
  idempotencyKey: string | null;
}

const refusal = (
  code: "AUTH_FORBIDDEN" | "VALIDATION_FAILED" | "CONFLICT",
  reason: string,
  details: Record<string, unknown> = {},
) => new RpcError({ code, message: reason, retryable: false, details: { reason, ...details } });

/**
 * The server's two functions, with the rules a device depends on: members only;
 * a put is refused where the card may not stand (hidden, and shown by no write of
 * its own) and for an epoch that is not the account's current one; a write lands
 * only over exactly what the caller read.
 */
export function makeCardServer() {
  const at = (conversationId: string, userId: string) => `${conversationId}|${userId}`;
  const s = {
    /** One row per (group, member). */
    rows: new Map<string, ServerCard>(),
    /** `conversation|user` pairs the server does not hold as members. */
    notMembers: new Set<string>(),
    /** `conversation|user` pairs whose card may not stand (hidden, nothing written there). */
    hidden: new Set<string>(),
    /** Conversations that are not a group. */
    notGroups: new Set<string>(),
    /** The profile epoch the server holds per account; absent: whatever is put. */
    profileEpoch: new Map<string, number>(),
    calls: [] as CardCall[],
    /** Run before each `group-cards.fetch` is answered. */
    beforeFetch: null as null | ((call: CardCall) => void),
    /** Run before each `group-card.publish` is judged: another device got there first. */
    beforePublish: null as null | ((call: CardCall) => void),
    /** Thrown by the next call of an op, once each, in order. */
    failNext: new Map<string, unknown[]>(),
    /** Extra rows a fetch serves beside what was asked (a server that answers too much). */
    alsoServe: [] as Array<ServerCard & { user_id: string }>,
    row: (conversationId: string, userId: string) => s.rows.get(at(conversationId, userId)) ?? null,
    put: (conversationId: string, userId: string, card: ServerCard) =>
      void s.rows.set(at(conversationId, userId), card),
    of: (op: string) => s.calls.filter(c => c.op === op),
    /** The rpc of one account's session. */
    as: (caller: string): GroupCardsDeps["rpc"] => ({
      invoke: (async (
        op: string,
        payload: Record<string, unknown>,
        opts?: { idempotencyKey?: string },
      ) => {
        const call: CardCall = {
          caller,
          op,
          payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
          idempotencyKey: opts?.idempotencyKey ?? null,
        };
        s.calls.push(call);
        const scripted = s.failNext.get(op);
        if (scripted && scripted.length > 0) throw scripted.shift();
        const conversationId = payload.conversation_id as string;
        if (op === GROUP_CARDS_FETCH_OP) {
          s.beforeFetch?.(call);
          if (s.notMembers.has(at(conversationId, caller))) {
            throw refusal("AUTH_FORBIDDEN", "not_a_participant");
          }
          const cards = (payload.user_ids as string[]).flatMap(userId => {
            const row = s.rows.get(at(conversationId, userId));
            return row && !s.notMembers.has(at(conversationId, userId))
              ? [{ user_id: userId, ...row }]
              : [];
          });
          return { cards: [...cards, ...s.alsoServe] };
        }
        if (op === GROUP_CARD_PUBLISH_OP) {
          s.beforePublish?.(call);
          const key = at(conversationId, caller);
          if (payload.user_id !== caller) throw refusal("AUTH_FORBIDDEN", "not_the_caller");
          if (s.notMembers.has(key)) throw refusal("AUTH_FORBIDDEN", "not_a_participant");
          if (s.notGroups.has(conversationId)) throw refusal("VALIDATION_FAILED", "group_only");
          const card = payload.card as ServerCard | null;
          const expected = payload.expected as Omit<ServerCard, "sealed"> | null;
          if (card) {
            if (s.hidden.has(key)) throw refusal("CONFLICT", "card_hidden");
            const current = s.profileEpoch.get(caller);
            if (current !== undefined && card.profile_epoch !== current) {
              throw refusal("CONFLICT", "card_epoch", { current_epoch: current });
            }
          }
          const stored = s.rows.get(key) ?? null;
          const same =
            expected === null
              ? stored === null
              : stored !== null &&
                stored.archive_key_id === expected.archive_key_id &&
                stored.profile_epoch === expected.profile_epoch;
          if (!same) {
            throw refusal("CONFLICT", "card_changed", {
              current: stored
                ? { archive_key_id: stored.archive_key_id, profile_epoch: stored.profile_epoch }
                : null,
            });
          }
          if (card) s.rows.set(key, { ...card });
          else s.rows.delete(key);
          return { stored: card !== null };
        }
        throw new Error(`unscripted ${op}`);
      }) as never,
    }),
  };
  return s;
}

export type CardServer = ReturnType<typeof makeCardServer>;

export interface CardsDevice {
  self: string;
  deviceId: string;
  db: LanedTestDb;
  cards: GroupCardRepository;
  keys: ProfileKeyRepository;
  outbox: OutboxRepository;
  service: GroupCards;
  /** Every profile read the service asked for. */
  profileReads: Array<{ ids: string[]; reason: string }>;
  /** How many times a sealed key (the profile root among them) was opened. */
  sealerOpens: { count: number };
  /** How many times a keyring write was queued. */
  keyring: { queued: number; fail: Error | null };
  running: { value: boolean };
  acts: { value: boolean };
  /** Every wait the service began: how long, and the hand that ends it. */
  sleeps: Array<{ ms: number; release: () => void }>;
  /** Await every job the service started that can end. */
  settle: () => Promise<void>;
  // -- fixtures --------------------------------------------------------------
  /** This account's own row; `ghostTrail` hides it everywhere it made no exception. */
  user: (ghostTrail?: boolean) => void;
  setGhostTrail: (on: boolean) => void;
  group: (
    conversationId: string,
    over?: Partial<{ type: string; cryptoModel: string; exempt: boolean; member: boolean }>,
  ) => void;
  member: (conversationId: string, userId: string, over?: Partial<{ leftAt: string }>) => void;
  leave: (conversationId: string) => void;
  setExempt: (conversationId: string, on: boolean) => void;
  holdKey: (conversationId: string, keyId: string, createdAt?: string) => void;
  giveRoot: (epoch: number, root?: Uint8Array) => Promise<void>;
  dropRoot: () => void;
  // -- what it holds -----------------------------------------------------------
  /** The publish rows still waiting, oldest first. */
  pending: () => OutboxRow[];
  publishRows: () => Array<{ status: string; payload: unknown; conversation_id: string | null }>;
  ledger: () => Array<{
    conversation_id: string;
    visible: number;
    profile_epoch: number;
    newest_key_id: string | null;
  }>;
  /**
   * Send the oldest waiting row as the flusher does: `publish`, and the row
   * settled once it resolved. A row whose send threw stays waiting.
   */
  send: () => ReturnType<GroupCards["publish"]>;
  close: () => Promise<void>;
}

export async function makeCardsDevice(opts: {
  self: string;
  deviceId?: string;
  rpc: GroupCardsDeps["rpc"];
  archive: GroupCardsDeps["archive"];
  /**
   * `auto` (the default) ends the gather window at once and holds every other
   * wait until the spec releases it; `manual` holds every wait.
   */
  sleeps?: "auto" | "manual";
}): Promise<CardsDevice> {
  const db = await makeLanedTestDb();
  const cards = new GroupCardRepository(db);
  const sealerOpens = { count: 0 };
  const keys = new ProfileKeyRepository(db, {
    seal: fakeSealer.seal,
    open: sealed => {
      sealerOpens.count += 1;
      return fakeSealer.open(sealed);
    },
  });
  const outbox = new OutboxRepository(db, opts.self);
  const deviceId = opts.deviceId ?? `dev-${opts.self}-1`;
  const profileReads: CardsDevice["profileReads"] = [];
  const keyring: CardsDevice["keyring"] = { queued: 0, fail: null };
  const running = { value: true };
  const acts = { value: true };
  const sleeps: CardsDevice["sleeps"] = [];
  const jobs: Promise<void>[] = [];
  const failures: unknown[] = [];

  const service = new GroupCards({
    selfUserId: () => opts.self,
    selfDeviceId: async () => deviceId,
    acts: () => acts.value,
    rpc: opts.rpc,
    db,
    cards,
    keys,
    outbox,
    archive: opts.archive,
    queueKeyring: async (tx: Tx) => {
      if (keyring.fail) throw keyring.fail;
      // A row of its own in the caller's transaction: it commits or rolls back with the key.
      await tx.execute(
        `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, enqueued_at, user_id)
         VALUES (?, 'keyring.publish', ?, '{}', ?, ?)`,
        [`keyring-${keyring.queued}`, `keyring-${keyring.queued}`, T, opts.self],
      );
      keyring.queued += 1;
    },
    profileSync: {
      request: (ids: readonly string[], reason: string) =>
        void profileReads.push({ ids: [...ids], reason }),
    } as never,
    run: (_label, work, onFailure) => {
      // As the stack's own lifetime: a job handed over while it is ending never starts.
      if (!running.value) return;
      jobs.push(
        work().catch(err => {
          failures.push(err);
          onFailure(err);
        }),
      );
    },
    isRunning: () => running.value,
    sleep: ms =>
      new Promise<void>(resolve => {
        if (opts.sleeps !== "manual" && ms === GROUP_CARD_RESOLVE_GATHER_MS) {
          setImmediate(resolve);
          return;
        }
        sleeps.push({ ms, release: resolve });
      }),
    now: () => Date.parse(T),
  });

  const participant = (conversationId: string, userId: string) => `${conversationId}:${userId}`;
  const device: CardsDevice = {
    self: opts.self,
    deviceId,
    db,
    cards,
    keys,
    outbox,
    service,
    profileReads,
    sealerOpens,
    keyring,
    running,
    acts,
    sleeps,
    settle: async () => {
      while (jobs.length > 0) await jobs.shift();
      if (failures.length > 0) throw failures.shift();
    },
    user: (ghostTrail = false) => {
      db.raw
        .prepare(
          `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, ?, ?, ?)`,
        )
        .run(opts.self, ghostTrail ? 1 : 0, T, T);
    },
    setGhostTrail: on => {
      db.raw
        .prepare(`UPDATE users SET ghost_trail_enabled = ? WHERE user_id = ?`)
        .run(on ? 1 : 0, opts.self);
    },
    group: (conversationId, over = {}) => {
      db.raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public, crypto_model)
           VALUES (?, ?, 'someone', ?, ?, 1, ?)`,
        )
        .run(conversationId, over.type ?? "GROUP", T, T, over.cryptoModel ?? "archive");
      if (over.member !== false) {
        db.raw
          .prepare(
            `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, ghost_trail_exempt)
             VALUES (?, ?, ?, 'ACCEPTED', ?, ?)`,
          )
          .run(
            participant(conversationId, opts.self),
            conversationId,
            opts.self,
            T,
            over.exempt ? 1 : 0,
          );
      }
    },
    member: (conversationId, userId, over = {}) => {
      db.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, left_at)
           VALUES (?, ?, ?, 'ACCEPTED', ?, ?)`,
        )
        .run(participant(conversationId, userId), conversationId, userId, T, over.leftAt ?? null);
    },
    leave: conversationId => {
      db.raw
        .prepare(
          `UPDATE conversation_participants SET left_at = ? WHERE conversation_id = ? AND user_id = ?`,
        )
        .run(T, conversationId, opts.self);
    },
    setExempt: (conversationId, on) => {
      db.raw
        .prepare(
          `UPDATE conversation_participants SET ghost_trail_exempt = ? WHERE conversation_id = ? AND user_id = ?`,
        )
        .run(on ? 1 : 0, conversationId, opts.self);
    },
    holdKey: (conversationId, keyId, createdAt = T) => {
      db.raw
        .prepare(
          `INSERT INTO archive_keys (conversation_id, key_id, sealed_key, created_at) VALUES (?, ?, 'sealed', ?)`,
        )
        .run(conversationId, keyId, createdAt);
    },
    giveRoot: async (epoch, root = new Uint8Array(32).fill(7)) => {
      await db.runInTransaction(tx =>
        keys.saveOwn({ userId: opts.self, epoch, root, version: 1, dirty: false }, tx),
      );
    },
    dropRoot: () => {
      db.raw.prepare(`DELETE FROM profile_own WHERE user_id = ?`).run(opts.self);
    },
    pending: () =>
      db.raw
        .prepare(`SELECT * FROM outbox WHERE op = ? AND status = 'PENDING' ORDER BY rowid`)
        .all(GROUP_CARD_PUBLISH_OP) as unknown as OutboxRow[],
    publishRows: () =>
      (
        db.raw
          .prepare(
            `SELECT status, payload, conversation_id FROM outbox WHERE op = ? ORDER BY rowid`,
          )
          .all(GROUP_CARD_PUBLISH_OP) as Array<{
          status: string;
          payload: string;
          conversation_id: string | null;
        }>
      ).map(r => ({ ...r, payload: JSON.parse(r.payload) as unknown })),
    ledger: () =>
      db.raw.prepare(`SELECT * FROM group_cards_out ORDER BY conversation_id`).all() as ReturnType<
        CardsDevice["ledger"]
      >,
    send: async () => {
      const row = device.pending()[0];
      if (!row) throw new Error("harness: no publish row is waiting");
      const outcome = await service.publish(row);
      db.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(row.outbox_id);
      return outcome;
    },
    close: () => db.close(),
  };
  return device;
}
