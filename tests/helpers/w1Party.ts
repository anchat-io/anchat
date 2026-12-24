import type { Tier } from "@/features/subscription/types";
import type { SenderCredentialKeys } from "@/infrastructure/delivery/interfaces";
/**
 * One account with one device, as package C3 sees it: a real local
 * SQLite with the 0207 tables C3 reads, C4's records double, an outbox that
 * keeps what was queued, and a DoorKeeper whose `door.mint` answers like the server's.
 *
 * `deliver(from, to)` is the in-memory delivery double: it takes the
 * relation rows `from` queued and not yet delivered, plans each with C3's own
 * planner (as C1's scheduler would), and applies the event on `to`'s device
 * with the sender the certificate would name. A JSON codec stands in for C2's
 * catalogue: the planner's bytes are exactly what the applier is handed back.
 */
import { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError, type OutboxOpInput, type OutboxRow } from "@/infrastructure/sync/types";
import type { Tx } from "@/infrastructure/db";
import { DoorKeeper, type DoorKeeperDeps } from "@/infrastructure/delivery/doorKeeper";
import {
  registerContactDelivery,
  type ContactRetryDeps,
} from "@/infrastructure/delivery/contactDelivery";
import type {
  ControlRead,
  DepositApplier,
  DmEventType,
  DmRowPlanner,
} from "@/infrastructure/delivery/interfaces";
import { isPersonBlocked } from "@/core/use-cases/blocks/blockPerson";
import type { IncomingRequestDeps } from "@/core/use-cases/dm/requestDm";
import type { VanishedMembersPort } from "@/core/use-cases/dm/peerVanished";
import { makeTestDb, type TestDb } from "./sqlite";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { addW1Tables, RecordListDouble, RecordsDouble } from "./w1Relations";

/**
 * The contact batch sizes the router mints (`contactDoorCounts`, rpc-router
 * doors.go), read from the Go source: a double that minted any count let a
 * client asking 16 pass every test while the router refused it `door_batch`.
 */
const CONTACT_DOOR_COUNTS: ReadonlySet<number> = (() => {
  const go = readFileSync(join(__dirname, "../../serverless/rpc-router/doors.go"), "utf8");
  const body = go.match(/contactDoorCounts = map\[int\]bool\{([^}]*)\}/)?.[1];
  if (!body) throw new Error("rpc-router doors.go: contactDoorCounts not found");
  return new Set([...body.matchAll(/(\d+):\s*true/g)].map(m => Number(m[1])));
})();

/** The router's refusal of a batch it does not mint (`handleDoorMint`). */
function refusesBatch(kind: string, count: number): boolean {
  if (kind === "contact") return !CONTACT_DOOR_COUNTS.has(count);
  return !((kind === "intro" || kind === "qr") && count === 1);
}

export interface Queued extends OutboxOpInput {
  outbox_id: string;
  delivered: boolean;
}

const hex = (n: number, width = 32) => n.toString(16).padStart(width, "0");

let doorSerial = 0;

export interface Party {
  userId: string;
  deviceId: string;
  db: TestDb;
  records: RecordsDouble;
  queued: Queued[];
  doors: DoorKeeper;
  deps: IncomingRequestDeps & { vanishedMembers: VanishedMembersPort };
  planners: Map<string, DmRowPlanner>;
  appliers: Map<DmEventType, DepositApplier>;
  /** `serverAheadMs`: how far the server's clock runs ahead of this party's device clock. */
  clock: { now: number; serverAheadMs?: number; measured?: boolean };
  /** Every profile grant a relation asked to queue (`queueProfileGrant`), and whether its own code's. */
  profileGrantsAsked: Array<{ peerUserId: string; ownCode: boolean }>;
  ghostTrail: { on: boolean };
  mints: Array<{ kind: string; count: number }>;
  /** Every call the keeper made on its credential socket, answered or not. */
  rpcCalls: { n: number };
  verificationsEnded: string[];
  republished: { n: number };
  /** Every profile mail its device was handed (kind, bytes, the proved sender). */
  profileReceived: Array<{
    kind: string;
    bytes: Uint8Array;
    session: { userId: string; deviceId: string };
  }>;
  ops(op: string): Queued[];
  heldRosters: Map<string, { roster_blob: string; account_sig: string; cosig: string | null }>;
  /** The roster version of each peer this device holds verified: what its hand-overs tell. */
  heldRosterVersions: Map<string, number>;
  /** The devices each peer's held roster lists (absent: no roster held, nothing judged). */
  peerRosterDevices: Map<string, Set<string>>;
  /** PREMIUM when on, FREE when off: the tier its wallet answer is decided by. */
  paid: { on: boolean };
  /**
   * This account's tier as the contact rule reads it (`RequestDmDeps.ownTier`):
   * FREE unless a spec sets it; null is "not known on this device".
   */
  contactTier: { own: Tier | null };
  /** Whether this device answers its account's wallet wants (the primary's). */
  answerer: { on: boolean };
  /** Accounts whose tier this device was told to forget (`tier.changed`). */
  forgotTiers: string[];
  /** The exception rows the settings screens read (`privacy.exempt`). */
  privacyExceptions: ConversationPrivacyExceptionRepository;
}

/** The test's own seal: reversible and visibly not the plaintext. */
export const testOwnSeal = {
  seal: async (bytes: Uint8Array) => `sealed:${Buffer.from(bytes).toString("base64")}`,
  open: async (sealed: string) => {
    if (!sealed.startsWith("sealed:")) throw new Error("not sealed by this device");
    return new Uint8Array(Buffer.from(sealed.slice(7), "base64"));
  },
};

export function makeParty(
  userId: string,
  /**
   * `deviceId`: another device of the same account (a recovery's new phone), `dev-<user>` else.
   * `outboxTable`: each queued row is also written to the device's own `outbox` table, as the
   * real repository writes it, so what reads the outbox (an unsent accept or cancel, a relation's
   * rows closed by an end) reads what was queued; delivered rows are SYNCED there and a row an end
   * closed for good is not delivered. Off: the table stays empty, as the older specs expect.
   */
  opts: {
    primary?: boolean;
    nowMs?: number;
    deviceId?: string;
    outboxTable?: boolean;
    /** A device that is not the primary: whether its account records are current. */
    recordsCurrent?: boolean;
    /** The contacts this device has something waiting on a door of. */
    wantsDoor?: (peerUserId: string) => boolean;
    /** Whether more intro tokens than the reserve are held. */
    introTokensSpare?: boolean;
    /** The keeper's gate: when the next fill runs, the stack's wait and its closing. */
    gate?: Pick<DoorKeeperDeps, "fillDueInMs" | "connected" | "wait" | "closing">;
    /** Every `door.mint` waits for this before it answers (a fill held in flight). */
    mintHeld?: () => Promise<void>;
  } = {},
): Party {
  const db = makeTestDb();
  addW1Tables(db.raw);
  const clock: { now: number; serverAheadMs?: number; measured?: boolean } = {
    now: opts.nowMs ?? Date.UTC(2026, 10, 8, 12),
  };
  const records = new RecordsDouble(userId, () => clock.now);
  const queued: Queued[] = [];
  const mints: Array<{ kind: string; count: number }> = [];
  const ghostTrail = { on: false };
  const republished = { n: 0 };
  const outbox = {
    async enqueue(tx: Tx, op: OutboxOpInput) {
      const outbox_id = `ob-${userId}-${queued.length + 1}`;
      queued.push({ ...op, outbox_id, delivered: false });
      if (!opts.outboxTable) return { outbox_id };
      await tx.execute(
        `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, conversation_id,
                             parent_outbox_id, enqueued_at, user_id)
         VALUES (?, ?, ?, ?, 'PENDING', ?, ?, '', ?)`,
        [
          outbox_id,
          op.op,
          op.idempotency_key,
          JSON.stringify(op.payload),
          op.conversation_id ?? null,
          op.parent_outbox_id ?? null,
          userId,
        ],
      );
      return { outbox_id };
    },
  };
  const rpcCalls = { n: 0 };
  const rpc = {
    async invoke<Res>(op: string, payload: Record<string, unknown>): Promise<Res> {
      rpcCalls.n += 1;
      if (op !== "door.mint") throw new Error(`unexpected rpc ${op}`);
      await opts.mintHeld?.();
      const count = payload.count as number;
      if (refusesBatch(payload.kind as string, count)) {
        throw new RpcError({
          code: "VALIDATION_FAILED",
          message: "door_batch",
          retryable: false,
          details: { reason: "door_batch" },
        });
      }
      mints.push({ kind: payload.kind as string, count });
      // As the server's: a friend code's door lives ten minutes, every other door a week, from
      // the server's own minute.
      const serverMin = Math.floor((clock.now + (clock.serverAheadMs ?? 0)) / 60_000);
      const expires = serverMin + (payload.kind === "qr" ? 10 : 7 * 24 * 60);
      const doors = Array.from({ length: count }, () => {
        const n = ++doorSerial;
        return { door_id: hex(n), token: `tok-${userId}-${n}`, expires_min: expires };
      });
      return { doors } as Res;
    },
  };
  const deviceId = opts.deviceId ?? `dev-${userId}`;
  const doors = new DoorKeeper({
    db: db as never,
    records,
    recordList: new RecordListDouble(db as never),
    rpc,
    outbox,
    selfUserId: userId,
    deviceId,
    isPrimary: async () => opts.primary ?? true,
    recordsCurrent: () => opts.recordsCurrent ?? false,
    wantsDoor: async peerUserId => opts.wantsDoor?.(peerUserId) ?? false,
    introTokensSpare: async () => opts.introTokensSpare ?? true,
    ghostTrailOn: async _tx => ghostTrail.on,
    republishDirectory: async () => {
      republished.n++;
    },
    // The party's records root, for its ring keys: one per account, fixed.
    // One device per party: its own roster lists it alone.
    ownDeviceIds: async () => new Set([deviceId]),
    ownStanding: async () => ({ primary: opts.primary ?? true, ownDeviceIds: new Set([deviceId]) }),
    heldPeerRosterVersion: async (peer: string) => heldRosterVersions.get(peer) ?? null,
    peerRosterDeviceIds: async (peer: string) => peerRosterDevices.get(peer) ?? null,
    recordsRoot: {
      withRoot: async work => work(new Uint8Array(32).fill(userId.length % 251)),
    },
    timing: { doorEpochMs: 3 * 24 * 3600 * 1000 },
    now: () => clock.now,
    serverNowMs: () => clock.now + (clock.serverAheadMs ?? 0),
    serverTimeMeasured: () => clock.measured !== false,
    ...opts.gate,
  });
  const verificationsEnded: string[] = [];
  const paid = { on: true };
  const contactTier: { own: Tier | null } = { own: "FREE" };
  const answerer = { on: true };
  // The contacts' verified rosters this device holds (C3's `HeldRosters`): a
  // spec puts one in with `heldRosters.set`.
  const heldRosterVersions = new Map<string, number>();
  const peerRosterDevices = new Map<string, Set<string>>();
  const heldRosters = new Map<
    string,
    { roster_blob: string; account_sig: string; cosig: string | null }
  >();
  const rosters = { heldRoster: async (u: string) => heldRosters.get(u) ?? null };
  const profileGrantsAsked: Array<{ peerUserId: string; ownCode: boolean }> = [];
  const deps: IncomingRequestDeps & { vanishedMembers: VanishedMembersPort } = {
    db: db as never,
    // A party follows no private group (group-vanished-member covers them): no group anchors a
    // vanish, and no removal is queued.
    vanishedMembers: {
      judgeViaGroups: async () => ({ kind: "unverifiable", reason: "no group head lists them" }),
      queueVanishedRemovals: async () => 0,
    },
    records,
    outbox,
    doors,
    selfUserId: userId,
    now: () => clock.now,
    isBlocked: (tx, peer) => isPersonBlocked(tx, peer),
    ownTier: async () => contactTier.own,
    queueProfileGrant: async (_tx, peerUserId, _parent, grantOpts) => {
      profileGrantsAsked.push({ peerUserId, ownCode: grantOpts?.ownCode === true });
    },
    peerTrust: {
      // No identity is pinned in a party: a friend QR's shown side records no
      // verification here (friend-qr-both-sides covers that path).
      findAccountIdentity: async () => null,
      findRoster: async () => null,
      recordVerification: async () => {
        throw new Error("w1Party: no identity is pinned, so no verification is recorded");
      },
      endVerification: async peer => {
        verificationsEnded.push(peer);
      },
    },
    friendVerification: {
      selfIdentity: async () => null,
      nowIso: () => new Date(clock.now).toISOString(),
    },
  };
  const retryNotWired = new Proxy({} as ContactRetryDeps, {
    get: (_t, key) => {
      throw new Error(`w1Party: retry.${String(key)} is not wired in this party`);
    },
  });
  const planners = new Map<string, DmRowPlanner>();
  const appliers = new Map<DmEventType, DepositApplier>();
  const enc = new TextEncoder();
  const profileReceived: Party["profileReceived"] = [];
  const forgotTiers: string[] = [];
  const privacyExceptions = new ConversationPrivacyExceptionRepository(db as never);
  registerContactDelivery(
    {
      registerDmOp: (op, p) => planners.set(op, p),
      registerDmEvent: (t, a) => appliers.set(t, a),
    },
    {
      ...deps,
      codec: {
        encode: (_t, body) => enc.encode(JSON.stringify(body)),
        encodeBytes: (_t, e) =>
          enc.encode(
            JSON.stringify({
              __bytes: Buffer.from(e.inner).toString("base64"),
              event_id: e.eventId,
            }),
          ),
      },
      doors,
      ownSeal: testOwnSeal,
      // An unlocked phone: its history is readable.
      historyOpen: () => true,
      rosters,
      wallets: {
        tier: async () => (paid.on ? "PREMIUM" : "FREE"),
        answersForAccount: async () => answerer.on,
      },
      privacyExceptions,
      forgetTier: (u: string) => void forgotTiers.push(u),
      // Retries between contacts have their own spec (contact-retries); a
      // party that reaches them here is a test that forgot to wire them.
      retry: retryNotWired,
      profile: {
        receive: async input => {
          profileReceived.push({ kind: input.kind, bytes: input.bytes, session: input.session });
          return { after: () => undefined };
        },
        // This party keeps no grant or want records: a refused profile row has none to take.
        mailRefused: async () => undefined,
        // Nor an own hand-over to wait for: a settled ask has nothing to record.
        mailSent: async () => undefined,
        handoverRefused: async () => undefined,
        receiveHandoverGroups: async () => "applied" as const,
        receiveHandoverTaken: async () => "moot" as const,
      },
    },
  );
  return {
    userId,
    deviceId,
    db,
    records,
    queued,
    doors,
    deps,
    planners,
    appliers,
    clock,
    profileGrantsAsked,
    ghostTrail,
    mints,
    rpcCalls,
    verificationsEnded,
    republished,
    profileReceived,
    ops: op => queued.filter(q => q.op === op),
    heldRosters,
    heldRosterVersions,
    peerRosterDevices,
    paid,
    contactTier,
    answerer,
    forgotTiers,
    privacyExceptions,
  };
}

const toRow = (q: Queued, userId: string): OutboxRow =>
  ({
    outbox_id: q.outbox_id,
    op: q.op,
    idempotency_key: q.idempotency_key,
    payload: JSON.stringify(q.payload),
    status: "PENDING",
    attempts: 0,
    last_attempt_at: null,
    next_attempt_at: null,
    failed_reason: null,
    conversation_id: q.conversation_id ?? null,
    parent_outbox_id: q.parent_outbox_id ?? null,
    enqueued_at: "",
    synced_at: null,
    user_id: userId,
    order_key: null,
    terminal: 0,
  }) as OutboxRow;

/**
 * The test codec read back: a JSON control as its fields, a byte-framed control
 * as C2's decode hands it (`inner`, `plaintext`), and a kept-label control
 * (the confirm) as its plaintext.
 */
function decodeTestBody(dec: TextDecoder, type: DmEventType, bytes: Uint8Array): ControlRead {
  const read = (over: Partial<ControlRead>): ControlRead => ({
    type: type as ControlRead["type"],
    eventId: null,
    conversationId: null,
    fields: null,
    inner: null,
    plaintext: bytes,
    suite: 1,
    ...over,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(dec.decode(bytes));
  } catch {
    return read({});
  }
  const p = parsed as { __bytes?: string; event_id?: string; conversation_id?: string };
  if (typeof p.__bytes === "string") {
    return read({
      eventId: p.event_id ?? null,
      inner: new Uint8Array(Buffer.from(p.__bytes, "base64")),
    });
  }
  return read({
    eventId: p.event_id ?? null,
    conversationId: p.conversation_id ?? null,
    fields: parsed as Record<string, unknown>,
  });
}

/** Deliver every undelivered relation row `from` queued for `to`; returns how many landed. */
export async function deliver(
  from: Party,
  to: Party,
  /**
   * The credential the deposit's certificate would have been verified under
   * (`OpenedDmEvent.senderCredential`): what a control naming its keys by hash is judged with.
   */
  senderCredential?: SenderCredentialKeys,
): Promise<number> {
  const dec = new TextDecoder();
  let n = 0;
  for (const q of from.queued) {
    if (q.delivered || !from.planners.has(q.op)) continue;
    if ((q.payload as { peer_user_id?: string }).peer_user_id !== to.userId) continue;
    q.delivered = true;
    // A row an end closed for good (`closeUnsentRelationRows`) is never sent.
    const held = from.db.raw
      .prepare(`SELECT status, terminal FROM outbox WHERE outbox_id = ?`)
      .get(q.outbox_id) as { status: string; terminal: number } | undefined;
    if (held?.status === "FAILED" && held.terminal === 1) continue;
    markSent(from, q);
    const row = toRow(q, from.userId);
    const plan = await from.db.runInTransaction(tx =>
      from.planners.get(q.op)!.plan(row, tx as never),
    );
    // The helper drives DM parties: a plan of this plane is a DM event.
    const applier = to.appliers.get(plan.event.type as never);
    if (!applier) throw new Error(`no applier for ${plan.event.type}`);
    // A requester's cancel goes through the door the scheduler would give it
    // (`pairwiseDoorFor`): a contact door when one is held, else the request's own door, as 0x05.
    const cancelDoor =
      plan.event.type === "dm.cancel"
        ? await from.doors.openDoorFor(to.userId, { firstContact: true, cancelsOwnRequest: true })
        : null;
    if (plan.event.type === "dm.cancel" && !cancelDoor) {
      throw new Error("deliver: no door for the cancel");
    }
    const viaStranger = cancelDoor?.kind === "intro" || cancelDoor?.kind === "qr";
    await to.db.runInTransaction(tx =>
      applier.apply(
        {
          type: plan.event.type,
          eventId: plan.event.eventId,
          body: decodeTestBody(dec, plan.event.type as never, plan.event.body),
          sender: { userId: from.userId, deviceId: from.deviceId },
          ...(senderCredential ? { senderCredential } : {}),
          depositedMin: Math.floor(to.clock.now / 60_000),
          mailboxSeq: n + 1,
          // The kind the transport would have carried it as: a request is
          // a first contact; the placement rule itself is C1's spec's.
          depositKind:
            plan.event.type === "dm.request" || viaStranger
              ? DEPOSIT_KIND.INTRO_HANDSHAKE
              : DEPOSIT_KIND.RATCHET,
          // The door the scheduler would have deposited it through (`openDoorFor`): a scan's
          // request through the scanned QR door, any other request through the intro door.
          doorKind:
            cancelDoor !== null
              ? viaStranger
                ? (cancelDoor.kind as "intro" | "qr")
                : "contact"
              : doorKindOf(plan.event.type, q.payload),
        },
        tx as never,
      ),
    );
    n++;
  }
  return n;
}

/** `q` left the device (delivered, or lost on the way): SYNCED in its outbox table. */
export function markSent(p: Party, q: Queued): void {
  q.delivered = true;
  p.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(q.outbox_id);
}

/** The door kind `mailbox.pull` would state for a delivered row. */
function doorKindOf(type: string, payload: unknown): "contact" | "intro" | "qr" {
  if (type !== "dm.request") return "contact";
  const body = (payload as { body?: { friend_secret?: unknown } }).body;
  return body?.friend_secret !== undefined ? "qr" : "intro";
}

/** Give a party its pool and its call grant key, as go-live would. */
export async function goLive(p: Party): Promise<void> {
  await p.doors.ensurePool();
  await p.doors.rotateIntroIfDue();
}

export const contactState = (p: Party, peer: string) =>
  p.db.raw
    .prepare(`SELECT state, conversation_id FROM contacts WHERE peer_user_id = ?`)
    .get(peer) as { state: string; conversation_id: string } | undefined;

export const conversationRow = (p: Party, id: string) =>
  p.db.raw
    .prepare(
      `SELECT status, seq_domain, conversation_type FROM conversations WHERE conversation_id = ?`,
    )
    .get(id) as { status: string; seq_domain: string; conversation_type: string } | undefined;

export const wiped = (p: Party, id: string) =>
  !!p.db.raw.prepare(`SELECT 1 FROM conversation_wipes WHERE conversation_id = ?`).get(id);
