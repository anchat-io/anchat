/**
 * Fakes for driving the real OutboxFlusher.
 *
 * The flusher is fully injectable — its `Deps` are an interface, and three of
 * the six members are structural types satisfied by a plain object. That is not
 * an accident: the file header says it is "testable with a fake client that
 * returns scripted responses". These helpers are that client.
 */
import type { IOutboxRepository, StartClaim } from "@/data/repositories/OutboxRepository";
import type { OutboxRow } from "@/infrastructure/sync/types";

/**
 * Claim a row and hand back the row as claimed, failing the test by name when the claim
 * answered anything else (`StartClaim`): a spec that needs the row needs the claim to win.
 */
export async function claimRow(
  outbox: Pick<IOutboxRepository, "claimForStart">,
  outboxId: string,
): Promise<OutboxRow> {
  const claim = await outbox.claimForStart(outboxId);
  if (claim.kind !== "claimed") throw new Error(`claim of ${outboxId} answered ${claim.kind}`);
  return claim.row;
}

export function makeRow(over: Partial<OutboxRow> = {}): OutboxRow {
  return {
    outbox_id: "ob-1",
    op: "message.create",
    idempotency_key: "idem-1",
    payload: JSON.stringify({ hello: "world" }),
    status: "PENDING",
    attempts: 0,
    last_attempt_at: null,
    next_attempt_at: null,
    failed_reason: null,
    conversation_id: "conv-1",
    parent_outbox_id: null,
    enqueued_at: new Date().toISOString(),
    synced_at: null,
    terminal: 0,
    order_key: null,
    ...over,
  } as OutboxRow;
}

type Call = { name: string; args: unknown[] };

/**
 * Recording outbox. Every mutation is captured so an assertion can read like
 * the invariant it protects: `outbox.named("deferRetry")` rather than a mock
 * matcher.
 */
export function makeOutbox(rows: OutboxRow[]) {
  const calls: Call[] = [];
  // What a refused claim answers; null while claims win.
  let claimRefusal: Exclude<StartClaim, { kind: "claimed" }> | null = null;
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      return Promise.resolve();
    };

  return {
    calls,
    named(name: string) {
      return calls.filter(c => c.name === name);
    },
    peekDue: async () => rows,
    peekDueOfOps: async (ops: readonly string[]) => rows.filter(r => ops.includes(r.op)),
    // The row as claimed (INFLIGHT, read back), i.e. this row is ours to send. A fake
    // returning nothing would read as a lost claim and silently skip every row.
    claimForStart: (...args: unknown[]): Promise<StartClaim> => {
      calls.push({ name: "claimForStart", args });
      const row = rows.find(r => r.outbox_id === args[0]);
      if (!row) return Promise.resolve({ kind: "gone" });
      if (claimRefusal) return Promise.resolve(claimRefusal);
      return Promise.resolve({ kind: "claimed", row: { ...row, status: "INFLIGHT" as const } });
    },
    /** Simulate the row being settled between the select and the claim. */
    loseClaims() {
      claimRefusal = { kind: "settled", status: "SYNCED" };
    },
    markSynced: rec("markSynced"),
    // Returns 1, like the real repository, because the flusher now reads
    // rowsAffected to tell "the UPDATE matched nothing" from "it matched and
    // committed" (the stuck FAILED row). A fake returning undefined would make
    // every test look like the pathological case.
    markFailed: (...args: unknown[]) => {
      calls.push({ name: "markFailed", args });
      return Promise.resolve(1);
    },
    // A row that ran out of attempts: its own call, because it is its own state.
    markParked: (...args: unknown[]) => {
      calls.push({ name: "markParked", args });
      return Promise.resolve(1);
    },
    // The fake outbox has one connection, so both answers agree by construction.
    // Present so the probe does not throw into its own catch on every failure
    // test, which would hide a real probe error behind expected noise.
    readStatusOnReadConnection: async () => "FAILED",
    readStatusOnWriteConnection: async () => "FAILED",
    scheduleRetry: rec("scheduleRetry"),
    deferRetry: rec("deferRetry"),
    resetToPending: rec("resetToPending"),
    // Both write the row the next peekDue hands back, as the table would.
    updatePayload: (id: string, payload: Record<string, unknown>) => {
      calls.push({ name: "updatePayload", args: [id, payload] });
      const row = rows.find(r => r.outbox_id === id);
      if (row) row.payload = JSON.stringify(payload);
      return Promise.resolve(row ? 1 : 0);
    },
    discard: (id: string) => {
      calls.push({ name: "discard", args: [id] });
      const at = rows.findIndex(r => r.outbox_id === id);
      if (at >= 0) rows.splice(at, 1);
      return Promise.resolve();
    },
    discardTree: (id: string) => {
      calls.push({ name: "discardTree", args: [id] });
      const at = rows.findIndex(r => r.outbox_id === id);
      if (at >= 0) rows.splice(at, 1);
      return Promise.resolve();
    },
    discardIf: async () => false,
    releaseWaiting: async (..._args: unknown[]) => ({ updated: 0 }),
    requeueWithPayload: (id: string, payload: Record<string, unknown>, reason: string) => {
      calls.push({ name: "requeueWithPayload", args: [id, payload, reason] });
      const row = rows.find(r => r.outbox_id === id);
      if (row) row.payload = JSON.stringify(payload);
      return Promise.resolve();
    },
    clearBackoffForCurrentUser: async () => ({ updated: 0 }),
    clearBackoffForRows: async () => ({ updated: 0 }),
    findById: async (id: string) => rows.find(r => r.outbox_id === id) ?? null,
    findByIdIn: async (id: string) => rows.find(r => r.outbox_id === id) ?? null,
    findByOpAndKey: async () => null,
    findByOpAndKeyIn: async () => null,
    markCancelled: rec("markCancelled"),
    // A link of this account's for the group, neither synced nor failed — read
    // off the rows as the table would hold them: a publish, or an admission
    // carrying its link.
    hasOwnChainLinkInFlight: async (conversationId: string) =>
      rows.some(
        r =>
          (r.op === "group-state.publish" ||
            r.op === "participant.add" ||
            r.op === "join-request.approve") &&
          r.conversation_id === conversationId &&
          (r.status === "PENDING" || r.status === "INFLIGHT"),
      ),
    countByStatus: async () => 0,
    countUnsettled: async () => 0,
    countDueOrInflight: async () => 0,
    msUntilNextRetry: async (): Promise<number | null> => null,
    // Nothing is waiting on a row unless a test says so.
    messageIdsWaitingOn: async (): Promise<string[]> => [],
    // No conversation is parked unless a test says so.
    conversationsWithParkedCreation: async (): Promise<string[]> => [],
    rehydrateInflightOnBoot: async () => ({ rehydrated: 0 }),
    pruneSynced: async () => ({ deleted: 0 }),
    deleteByConversationId: async () => ({ deleted: 0 }),
    enqueue: async () => ({ outbox_id: "x" }),
  };
}

export type FakeOutbox = ReturnType<typeof makeOutbox>;
export type Invoke = (op: string, payload: Record<string, unknown>) => Promise<unknown>;

export function makeDeps(outbox: FakeOutbox, invoke: Invoke) {
  const emitted: { topic: string; payload?: unknown; immediate?: boolean }[] = [];
  return {
    emitted,
    deps: {
      outbox,
      // Only a delivery-plane row asks; a test that queues one says how.
      deliveries: {
        run: async (): Promise<void> => {
          throw new Error("deliveries.run called by a test that queued no dm.* row");
        },
        stop: async (): Promise<void> => {},
      },
      // Only an account record row asks; a test that queues one says how.
      accountRecords: {
        send: async (): Promise<unknown> => {
          throw new Error("accountRecords.send called by a test that queued no account record");
        },
      },
      // Nothing is counted unless a test says so (`spentNothing`).
      sentCallCount: () => 0,
      rpc: {
        invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        // start() seeds its connection-restored tracking from this.
        getConnectionState: () => "connected",
      },
      emitter: {
        emit: (topic: string, payload?: unknown) => emitted.push({ topic, payload }),
        emitImmediate: (topic: string, payload?: unknown) =>
          emitted.push({ topic, payload, immediate: true }),
        emitMany: () => {},
        on: () => () => {},
        beginBatch: () => {},
        endBatch: () => {},
        runCoalesced: async (fn: () => Promise<unknown>) => fn(),
      },
      db: {
        runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({ execute: async () => {}, emit: () => {} }),
      },
      messageRepo: {
        restoreLocal: async () => {},
        eraseConfirmedDeletes: async () => {},
        // A message answered for good, recorded for a test to read.
        failed: [] as { messageId: string; reason: string }[],
        async markFailed(messageId: string, reason: string) {
          this.failed.push({ messageId, reason });
        },
        // A message whose send ran out of attempts.
        parked: [] as string[],
        async markParked(messageId: string) {
          this.parked.push(messageId);
        },
      },
      // A block op's ack settles its pair; recorded so a test can
      // see what was applied and in which transaction.
      blockRepo: {
        applied: [] as { method: string; pair: unknown; tx: unknown }[],
        async stampOwn(pair: unknown, tx: unknown) {
          this.applied.push({ method: "stampOwn", pair, tx });
        },
        async applyEnded(pair: unknown, tx: unknown) {
          this.applied.push({ method: "applyEnded", pair, tx });
        },
      },
      roomRepo: { confirmDeleted: async () => {} },
      selfDeviceId: async () => "ios-this",
      // Admitted: a device waiting for approval holds every write.
      outboxHold: () => "none" as const,
      appRefused: () => false,
      // Nothing signs unless a test says so.
      signDeparture: async (_conversationId: string): Promise<unknown> => ({
        kind: "unsigned",
        reason: "test",
      }),
      rebaseGroupStateLink: async (_payload: unknown): Promise<unknown> => ({
        kind: "nothing",
        reason: "test",
      }),
      // Only an archive key hand-over row asks; a test that sends one says how.
      recordJoinRequestAdmins: async (): Promise<void> => {},
      // A pair-code write's ack: a test that checks the code's seq wires the real one (pairCodeAck.ts).
      settlePairCodeWrite: async (): Promise<void> => {},
      // A sealed profile mail that stands: its bytes go out.
      mootOfSealedProfileMail: async () => null,
      // Profile mail is owed to its recipient unless a test says otherwise.
      profileMailCarried: async () => true,
      prepareProfileMail: async (): Promise<unknown> => {
        throw new Error("prepareProfileMail called by a test that queued no profile mail");
      },
      forgetProfileGrant: async (): Promise<void> => {
        throw new Error("forgetProfileGrant called by a test that queued no profile mail");
      },
      profileMailRefused: async (): Promise<void> => {
        throw new Error("profileMailRefused called by a test that queued no profile mail");
      },
      prepareSessionConfirm: async (): Promise<unknown> => {
        throw new Error("prepareSessionConfirm called by a test that queued no confirm");
      },
      prepareArchiveHandOver: async (): Promise<unknown> => {
        throw new Error("prepareArchiveHandOver called by a test that queued no hand-over");
      },
      // Only a minted key's hand-over closed with its refused parent asks.
      discardUnsentArchiveKey: async (): Promise<unknown> => {
        throw new Error(
          "discardUnsentArchiveKey called by a test that closed no minted key's hand-over",
        );
      },
      // Only a message queued unsealed asks; a test that sends one says how.
      sealQueuedSend: async (): Promise<unknown> => {
        throw new Error("sealQueuedSend called by a test that queued no unsealed message");
      },
      // Only an attachment.upload row asks; a test that sends one says how.
      runQueuedUpload: async (): Promise<unknown> => {
        throw new Error("runQueuedUpload called by a test that queued no upload");
      },
      failQueuedUpload: async (): Promise<unknown> => {
        throw new Error("failQueuedUpload called by a test that queued no upload");
      },
      // Only an avatar.upload row asks; a test that sends one says how.
      runAvatarUpload: async (): Promise<unknown> => {
        throw new Error("runAvatarUpload called by a test that queued no avatar upload");
      },
      failAvatarUpload: async (): Promise<unknown> => {
        throw new Error("failAvatarUpload called by a test that queued no avatar upload");
      },
      // Only an admission asking to be signed asks; a test that sends one says how.
      // An acknowledged admission's link kept locally: nothing to keep here.
      recordOwnAdmissionLink: async (): Promise<unknown> => ({
        kind: "skipped",
        reason: "no-account",
      }),
      signAdmission: async (): Promise<unknown> => {
        throw new Error("signAdmission called by a test that queued no signed admission");
      },
      // A promotion, a demotion or a transfer is never sent without its link: a
      // stand-in link, for a test about something else that queues one.
      signRoleChange: async (conversationId: string): Promise<unknown> => ({
        kind: "signed",
        link: {
          conversation_id: conversationId,
          seq: 1,
          link_blob: "{}",
          author_sig: "sig",
          created_at: "2026-01-01T00:00:00.000Z",
        },
      }),
      // Only a signed prekey's publish asks; a test that sends one says how.
      settlePrekeysPublished: async (): Promise<unknown> => {
        throw new Error("settlePrekeysPublished called by a test that sent no signed prekey");
      },
      // Only a profile publish asks; a test that sends one says how.
      publishKeyring: async (): Promise<unknown> => {
        throw new Error("publishKeyring called by a test that sent no keyring.publish");
      },
      publishGroupCard: async (): Promise<unknown> => {
        throw new Error("publishGroupCard called by a test that sent no group-card.publish");
      },
      linkArchiveKeys: async (): Promise<unknown> => {
        throw new Error("linkArchiveKeys called by a test that sent no archivekey.link");
      },
      sendAccountRecord: async (): Promise<unknown> => {
        throw new Error("sendAccountRecord called by a test that sent no account record");
      },
      publishProfile: async (): Promise<unknown> => {
        throw new Error("publishProfile called by a test that sent no profile.publish");
      },
      // Only a write the server refused as stale converges; a test that
      // scripts one says how.
      convergeStaleWrite: async (): Promise<void> => {
        throw new Error("convergeStaleWrite called by a test that scripted no stale write");
      },
      // Only a refusal that hands the value back asks; a test that scripts one
      // says how.
      restoreRefused: async (): Promise<void> => {
        throw new Error("restoreRefused called by a test that scripted no restoring refusal");
      },
    },
  };
}
