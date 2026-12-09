/**
 * One device's REAL archive adapter (`GroupMessageCryptoAdapter`) over real SQLite
 * (the laned local database, the real `ArchiveKeyRepository` and
 * `OutboxRepository`), with real keys, real links and real signatures, and a
 * server that models the two link functions.
 *
 * The seams are the network (`rpc`), the membership chain (given by the spec as
 * the verdict the adapter would reach: verifying a chain has its own specs), and
 * the parts of a reconcile that are not about links (an empty mailbox, no wants
 * to answer, the reopen counted and not run).
 */
import { ed25519KeyPairFromSeed } from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { mintArchiveKey, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import { ARCHIVE_KEY_LINK_SEALED_BYTES } from "@/data/crypto/v2/archiveKeyLink";
import {
  ARCHIVE_KEY_LINK_OP,
  ARCHIVE_KEY_LINKS_OP,
} from "@/core/use-cases/archive/archiveKeyLinks";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { makeLanedTestDb, type LanedTestDb } from "./localDb";

export const GROUP = "0f4e1c9a-2b7d-4c1e-9a55-0c2f6f3f8a11";
const T = "2026-11-02T12:00:00.000Z";

/** An account: its id and the key pair its links are signed with. */
export interface Account {
  userId: string;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function account(userId: string, seed: number): Account {
  const pair = ed25519KeyPairFromSeed(new Uint8Array(32).fill(seed));
  return { userId, publicKey: pair.publicKey, secretKey: pair.secretKey };
}

/** The archive key whose 32 bytes are all `fill`. */
export const archiveKey = (fill: number, conversationId = GROUP): ArchiveKey =>
  mintArchiveKey({ groupId: conversationId, key: new Uint8Array(32).fill(fill) });
export const idOf = (key: ArchiveKey) => toBase64(key.keyId);

/** The hash of the membership state at position `at` of the spec's chain. */
export const stateHash = (at: number) => new Uint8Array(32).fill(100 + at);
export const stateId = (at: number) => toBase64(stateHash(at));

/** A verified chain, from its members at each state, oldest first. */
export function chainOf(...membersAt: Account[][]) {
  const states = membersAt.map(state =>
    state.map(a => ({ userId: a.userId, accountPublicKey: a.publicKey })),
  );
  return {
    kind: "verified" as const,
    head: stateHash(states.length - 1),
    hashes: states.map((_, at) => stateHash(at)),
    membersAt: states,
    members: states[states.length - 1],
    headAuthorUserId: states[0][0].userId,
  };
}

export interface LinkRow {
  seq: number;
  conversation_id: string;
  key_id: string;
  prev_key_id: string;
  user_id: string;
  sealed: string;
}

export interface LinkCall {
  caller: string;
  op: string;
  payload: Record<string, unknown>;
  idempotencyKey: string | null;
}

const refusal = (code: "AUTH_FORBIDDEN" | "VALIDATION_FAILED" | "RATE_LIMITED", reason: string) =>
  new RpcError({ code, message: reason, retryable: false, details: { reason } });

const isKeyId = (value: unknown): value is string =>
  typeof value === "string" && value.length === 44 && fromBase64(value).length === 32;

/**
 * The server's two link functions, with the rules a device depends on: members
 * only; a write of 1 to 8 links of the exact shape, one row per (pair, writer),
 * within the writer's budget; a read of the links sealed under up to 50 keys, in
 * the order they were filed, in pages.
 */
export function makeLinkServer() {
  const s = {
    rows: [] as LinkRow[],
    calls: [] as LinkCall[],
    /** Accounts the server does not hold as members. */
    notMembers: new Set<string>(),
    /** The rows one account may still file; absent = no bound reached. */
    budget: new Map<string, number>(),
    /** Rows a read serves per page. */
    pageSize: 400,
    /** Errors thrown by the next calls of an op, first in first out. */
    failNext: new Map<string, unknown[]>(),
    nextSeq: 1,
    /** File a row as the server would have stored it, whoever wrote it. */
    put(row: Omit<LinkRow, "seq" | "conversation_id"> & { conversation_id?: string }): LinkRow {
      const stored = { conversation_id: GROUP, ...row, seq: s.nextSeq++ };
      s.rows.push(stored);
      return stored;
    },
    of: (op: string) => s.calls.filter(call => call.op === op),
    as: (caller: string) => ({
      invoke: async (
        op: string,
        payload: unknown,
        opts?: { idempotencyKey?: string },
      ): Promise<unknown> => {
        const body = payload as Record<string, unknown>;
        s.calls.push({ caller, op, payload: body, idempotencyKey: opts?.idempotencyKey ?? null });
        const failing = s.failNext.get(op);
        if (failing && failing.length > 0) throw failing.shift();
        if (op === ARCHIVE_KEY_LINKS_OP) return s.read(caller, body);
        if (op === ARCHIVE_KEY_LINK_OP) return s.write(caller, body);
        // The rest of a reconcile: an empty mailbox, nothing to answer.
        if (op === "archivekey.fetch-shares") return { shares: [], next_cursor: null };
        if (op === "archivekey.wants") return { wants: [] };
        return {};
      },
    }),
    read(caller: string, body: Record<string, unknown>) {
      const keyIds = body.key_ids;
      if (!Array.isArray(keyIds) || keyIds.length < 1 || keyIds.length > 50) {
        throw refusal("VALIDATION_FAILED", "key_ids_required");
      }
      if (!keyIds.every(isKeyId)) throw refusal("VALIDATION_FAILED", "key_id_malformed");
      if (s.notMembers.has(caller)) throw refusal("AUTH_FORBIDDEN", "not_a_participant");
      const after = typeof body.after_seq === "number" ? body.after_seq : 0;
      const matching = s.rows
        .filter(
          row =>
            row.conversation_id === body.conversation_id &&
            keyIds.includes(row.key_id) &&
            row.seq > after,
        )
        .sort((a, b) => a.seq - b.seq);
      const page = matching.slice(0, s.pageSize);
      const links = page.map(({ seq, key_id, prev_key_id, sealed }) => ({
        seq,
        key_id,
        prev_key_id,
        sealed,
      }));
      return matching.length > page.length
        ? { links, more: true, next_seq: page[page.length - 1].seq }
        : { links };
    },
    write(caller: string, body: Record<string, unknown>) {
      const links = body.links as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(links) || links.length < 1 || links.length > 8) {
        throw refusal("VALIDATION_FAILED", "links_required");
      }
      if (typeof body.nonce !== "string" || body.nonce === "") {
        throw refusal("VALIDATION_FAILED", "nonce_required");
      }
      for (const link of links) {
        if (!isKeyId(link.key_id) || !isKeyId(link.prev_key_id)) {
          throw refusal("VALIDATION_FAILED", "link_key_malformed");
        }
        if (link.key_id === link.prev_key_id) throw refusal("VALIDATION_FAILED", "link_same_key");
        if (
          typeof link.sealed !== "string" ||
          link.sealed.length !== 652 ||
          link.sealed.includes("=") ||
          fromBase64(link.sealed).length !== ARCHIVE_KEY_LINK_SEALED_BYTES
        ) {
          throw refusal("VALIDATION_FAILED", "link_sealed_malformed");
        }
      }
      if (s.notMembers.has(caller)) throw refusal("AUTH_FORBIDDEN", "not_a_participant");
      const left = s.budget.get(caller);
      if (left !== undefined && left < links.length) throw refusal("RATE_LIMITED", "link_budget");
      if (left !== undefined) s.budget.set(caller, left - links.length);
      for (const link of links) {
        const same = s.rows.find(
          row =>
            row.conversation_id === body.conversation_id &&
            row.key_id === link.key_id &&
            row.prev_key_id === link.prev_key_id &&
            row.user_id === caller,
        );
        if (same) same.sealed = link.sealed as string;
        else {
          s.put({
            conversation_id: body.conversation_id as string,
            key_id: link.key_id as string,
            prev_key_id: link.prev_key_id as string,
            user_id: caller,
            sealed: link.sealed as string,
          });
        }
      }
      return { stored: links.length };
    },
  };
  return s;
}

export type LinkServer = ReturnType<typeof makeLinkServer>;

/** A message row that waits for a key, as the reconcile lists it. */
const waitingRow = (keyId: string, at: number, senderId: string) => ({
  message_id: `m-${at}`,
  conversation_id: GROUP,
  sender_id: senderId,
  encrypted_content: JSON.stringify({ type: "archive", v: 7, key_id: keyId }),
});

export interface LinksDevice {
  self: Account;
  deviceId: string;
  db: LanedTestDb;
  keys: ArchiveKeyRepository;
  outbox: OutboxRepository;
  crypto: GroupMessageCryptoAdapter;
  /** What the adapter reads as the chain: a verdict, replaceable by the spec. */
  chain: { verdict: unknown; asked: number };
  /** Every `emitImmediate` of the adapter. */
  emits: Array<{ topic: string; payload: unknown }>;
  /** The account key handed to each sealing, to see it zeroed. */
  signingKeys: Uint8Array[];
  locked: { error: Error | null };
  /** Messages still shut, by the key each names. */
  waiting: Array<{ keyId: string; senderId: string }>;
  reopens: { count: number; fail: Error | null };
  /** Hold a key, with the membership state it was minted for (null: unknown). */
  hold: (key: ArchiveKey, state: number | null, createdAt?: string) => Promise<void>;
  held: () => Array<{ key_id: string; group_state_hash: string | null }>;
  ledger: () => Array<{ key_id: string; prev_key_id: string }>;
  linkRows: () => OutboxRow[];
  close: () => Promise<void>;
}

export async function makeLinksDevice(opts: {
  self: Account;
  server: LinkServer;
  chain: unknown;
  conversationId?: string;
}): Promise<LinksDevice> {
  const db = await makeLanedTestDb();
  const keys = new ArchiveKeyRepository(db);
  const outbox = new OutboxRepository(db, opts.self.userId);
  const deviceId = `dev-${opts.self.userId}-1`;
  const conversationId = opts.conversationId ?? GROUP;
  const chain: LinksDevice["chain"] = { verdict: opts.chain, asked: 0 };
  const emits: LinksDevice["emits"] = [];
  const signingKeys: Uint8Array[] = [];
  const locked: LinksDevice["locked"] = { error: null };
  const waiting: LinksDevice["waiting"] = [];
  const reopens: LinksDevice["reopens"] = { count: 0, fail: null };
  let fresh = 0;

  const crypto = new GroupMessageCryptoAdapter(
    async () =>
      ({
        selfUserId: opts.self.userId,
        selfDeviceId: deviceId,
        selfAccountPublicKey: opts.self.publicKey,
        archiveKeys: keys,
        db,
        rpc: opts.server.as(opts.self.userId),
        // Stored as they are: the wrap of a stored key has its own specs.
        sealKeyBytes: (key: Uint8Array) => toBase64(key),
        openKeyBytes: (sealed: string) => fromBase64(sealed),
        accountSigningSecretKey: async () => {
          if (locked.error) throw locked.error;
          const copy = new Uint8Array(opts.self.secretKey);
          signingKeys.push(copy);
          return copy;
        },
        // Distinct per call, and nothing a spec depends on.
        freshBytes: (length: number) => new Uint8Array(length).fill(++fresh % 251),
        emitter: {
          emitImmediate: (topic: string, payload: unknown) => void emits.push({ topic, payload }),
        },
        rooms: { getParentGroupId: async () => null },
        // The rest of a reconcile, none of it about links.
        ownDeviceRegistration: async () => "registered",
        cryptoModelFor: async () => "archive",
        noteKeysPulled: async () => undefined,
        noteKeysPulledIn: async () => undefined,
        sessions: {},
        prekeySecrets: { deleteOneTimePrekey: async () => undefined },
        senderTrust: { after: () => undefined, request: () => undefined },
        // Every author pinned: the signers a reconcile asks for have their own spec.
        signerPublicKey: async () => new Uint8Array(32),
        queuedHandOvers: async () => [],
        wakeHandOvers: async () => 0,
        messages: {
          listAwaitingGroupKey: async () =>
            waiting.map((row, at) => waitingRow(row.keyId, at, row.senderId)),
        },
      }) as never,
  );
  const internals = crypto as unknown as Record<string, unknown>;
  internals.chainFor = async () => {
    chain.asked += 1;
    return chain.verdict;
  };
  // Opening a message has its own specs: here, only that the reopen was run.
  internals.reopenWaitingArchive = async () => {
    reopens.count += 1;
    if (reopens.fail) throw reopens.fail;
    return 0;
  };

  return {
    self: opts.self,
    deviceId,
    db,
    keys,
    outbox,
    crypto,
    chain,
    emits,
    signingKeys,
    locked,
    waiting,
    reopens,
    hold: (key, state, createdAt = T) =>
      db.runInTransaction(tx =>
        keys.save(
          {
            conversation_id: conversationId,
            key_id: idOf(key),
            sealed_key: toBase64(key.key),
            created_at: createdAt,
            group_state_hash: state === null ? null : stateId(state),
          },
          tx,
        ),
      ),
    held: () =>
      db.raw
        .prepare(
          `SELECT key_id, group_state_hash FROM archive_keys WHERE conversation_id = ? ORDER BY key_id`,
        )
        .all(conversationId) as ReturnType<LinksDevice["held"]>,
    ledger: () =>
      db.raw
        .prepare(
          `SELECT key_id, prev_key_id FROM archive_key_links_out
            WHERE conversation_id = ? ORDER BY key_id, prev_key_id`,
        )
        .all(conversationId) as ReturnType<LinksDevice["ledger"]>,
    linkRows: () =>
      db.raw
        .prepare(`SELECT * FROM outbox WHERE op = ? ORDER BY rowid`)
        .all(ARCHIVE_KEY_LINK_OP) as unknown as OutboxRow[],
    close: () => db.close(),
  };
}
