/**
 * Ghost Trail sends no change notice as device mail.
 *
 * A change notice (`profile.changed`) to an account on the account plane goes as device
 * mail, and the server refuses every one for good while the sender is incognito
 * (`device-mail-send`: AUTH_FORBIDDEN `presence_not_shared`). A new account that turned
 * Ghost Trail on at signup and then asked to join a public group queued one to each of the
 * group's admin devices at its first publish, and each came back refused and was logged
 * as a failure. Now none is queued while incognito; one queued before Ghost Trail was
 * turned on is dropped before it is sealed; one sealed already and refused is discarded
 * quietly. With Ghost Trail off nothing changes.
 *
 * Real SQLite, the real ProfileDistribution, profile mail and OutboxFlusher; the network
 * and the pairwise crypto are scripted. MUTATION lines say what breaks each.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { MAIL_KIND_PROFILE_CHANGED, MAIL_KIND_PROFILE_GRANT } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import {
  PROFILE_MAIL_OP,
  isMootRefusedChangeNotice,
  mailPayload,
  prepareProfileMail,
  type PrepareProfileMailDeps,
  type ProfileMailRequest,
} from "@/infrastructure/profile/profileMail";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";

beforeAll(() => {
  runRngHealthCheck();
});

const ADMIN = "admin";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(5);
}

// -----------------------------------------------------------------------------
// queueing: the landing of a publish
// -----------------------------------------------------------------------------

describe("a publish that lands while Ghost Trail is on queues no change notice as device mail", () => {
  let h: Harness;
  beforeEach(async () => {
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      jest.spyOn(console, m).mockImplementation(() => undefined);
    }
    h = await makeHarness();
  });
  afterEach(() => {
    h.db.close();
    jest.restoreAllMocks();
  });

  const notices = () =>
    h
      .mail()
      .filter(m => m.kind === MAIL_KIND_PROFILE_CHANGED)
      .map(m => [m.recipientUserId, m.recipientDeviceId])
      .sort();

  /**
   * A new account: no contact, a join request waiting in a public group, the group's
   * admin granted the card on the request (the account's own act).
   */
  async function askedToJoin(): Promise<void> {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", ADMIN, { isPublic: true });
    member(h, "pub", ADMIN);
    member(h, "pub", SELF, "PENDING");
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET requested_by = user_id WHERE conversation_id = 'pub' AND user_id = ?`,
      )
      .run(SELF);
    h.setDevices(ADMIN, ["admin-1", "admin-2"]);
    await h.db.runInTransaction(tx => h.keys.replaceJoinAdmins("pub", [ADMIN], tx));
    await h.dist.reconcile([{ automatic: true }]);
    expect((await h.keys.listGrantedOut(1)).map(g => g.recipientDeviceId).sort()).toEqual([
      "admin-1",
      "admin-2",
    ]);
  }

  /** What the landing of version `version` does: the notices, in the landing's transaction. */
  const land = (version: number, unasked: Array<{ userId: string; deviceId: string }> = []) =>
    h.db.runInTransaction(tx =>
      h.dist.queueChangeNotices(tx, { userId: SELF, epoch: 1, version }, unasked),
    );

  it("a new account that turned Ghost Trail on at signup queues none to the admins it asked", async () => {
    // MUTATION: the account plane's incognito check dropped — four `profile.changed` rows the
    //   server refuses, each logged as a failure.
    h.incognito.value = true;
    await askedToJoin();
    const info = jest.spyOn(logger, "info");
    await land(5, [
      { userId: ADMIN, deviceId: "admin-1" },
      { userId: ADMIN, deviceId: "admin-2" },
    ]);
    expect(notices()).toEqual([]);
    // The landing's count says what it queued: every one was refused, none queued.
    // MUTATION: a refusal counted as queued — the line says `queued: 2` for rows that do not exist.
    const counted = info.mock.calls.filter(c => c[0] === "profile.change_notices_queued");
    expect(counted.map(c => c[1])).toEqual([
      { epoch: 1, version: 5, queued: 0, coalesced: 0, not_queued: 2 },
    ]);
  });

  it("Ghost Trail turned on just before the publish lands: none either", async () => {
    // The flag is read where the notice is queued, in the landing's transaction, not when the
    // grants went out.
    await askedToJoin();
    h.incognito.value = true;
    await land(2);
    expect(notices()).toEqual([]);
  });

  it("with Ghost Trail off the admins are told, as before", async () => {
    // MUTATION: the check made unconditional — a requester's admins never hear of its edits.
    await askedToJoin();
    await land(2);
    expect(notices()).toEqual([
      [ADMIN, "admin-1"],
      [ADMIN, "admin-2"],
    ]);
  });
});

// -----------------------------------------------------------------------------
// sealing: a notice queued before Ghost Trail was turned on
// -----------------------------------------------------------------------------

describe("a change notice queued before Ghost Trail was turned on is dropped before it is sealed", () => {
  const request: ProfileMailRequest = {
    mailId: "m-1",
    recipientUserId: ADMIN,
    recipientDeviceId: "admin-1",
    intent: { kind: MAIL_KIND_PROFILE_CHANGED, epoch: 1 },
  };
  const unsealable = (incognito: boolean, sealed: string[]): PrepareProfileMailDeps =>
    ({
      selfUserId: SELF,
      selfDeviceId: async () => "me-1",
      keys: { getOwnFresh: async () => null },
      // A friend: the account asked them. Ghost Trail drops the device mail all the same.
      audienceOf: async () => ({
        userId: ADMIN,
        tier: PROFILE_TIER_CARD,
        acceptedDirect: false,
        askedByOwner: true,
        coMember: false,
        blocked: false,
      }),
      pairCode: async () => ({ code: "", seq: 0 }),
      isIncognito: async () => incognito,
      directCrypto: {
        deviceTarget: async () => {
          sealed.push("deviceTarget");
          return { target: null };
        },
      },
      db: { runInTransaction: async () => undefined },
      deviceNowMs: () => 0,
    }) as unknown as PrepareProfileMailDeps;

  it("moot `incognito` while Ghost Trail is on, even to a friend; nothing is sealed", async () => {
    // MUTATION: the seal-time check left to the friend rule — the row is sealed and refused.
    const touched: string[] = [];
    const out = await prepareProfileMail(request, async () => undefined, unsealable(true, touched));
    expect(out).toEqual({ kind: "moot", reason: "incognito" });
    expect(touched).toEqual([]);
  });

  it("with Ghost Trail off the friend's notice is not moot for it", async () => {
    // No root here, so it ends `nothing-to-send` before any session is read — not `incognito`.
    const out = await prepareProfileMail(request, async () => undefined, unsealable(false, []));
    expect(out).toEqual({ kind: "moot", reason: "nothing-to-send" });
  });
});

// -----------------------------------------------------------------------------
// sending: the server's refusal of one sealed already
// -----------------------------------------------------------------------------

describe("a change notice the server refuses while incognito is discarded quietly", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  let flusher: OutboxFlusher | null = null;
  let emitted: { topic: string; payload?: unknown }[] = [];
  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, "me");
    jest.spyOn(logger, "warn").mockImplementation(() => {});
    jest.spyOn(logger, "info").mockImplementation(() => {});
    jest.spyOn(logger, "debug").mockImplementation(() => {});
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
    jest.restoreAllMocks();
  });

  const rowOf = (id: string) =>
    f.raw.prepare(`SELECT status, terminal FROM outbox WHERE outbox_id = ?`).get(id) as
      { status: string; terminal: number } | undefined;
  const calls = (fn: unknown, name: string) =>
    (fn as jest.Mock).mock.calls.filter(c => c[0] === name);
  const refusal = (reason: string) =>
    new RpcError({
      code: "AUTH_FORBIDDEN" as never,
      message: "AUTH_FORBIDDEN",
      retryable: false,
      details: { reason },
    });

  const sealedRow = (intent: ProfileMailRequest["intent"]) => ({
    ...mailPayload({ mailId: "m-1", recipientUserId: ADMIN, recipientDeviceId: "admin-1", intent }),
    envelope: "AAAA",
  });
  const NOTICE = sealedRow({ kind: MAIL_KIND_PROFILE_CHANGED, epoch: 1 });

  async function enqueue(payload: Record<string, unknown>): Promise<string> {
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: PROFILE_MAIL_OP,
        idempotency_key: `k-${Math.random()}`,
        payload,
      }),
    );
    return outbox_id;
  }

  function startFlusher(err: Error) {
    const made = makeDeps(makeOutbox([]), async () => ({}));
    emitted = made.emitted;
    flusher = OutboxFlusher.create(
      {
        ...made.deps,
        outbox,
        rpc: {
          invoke: async () => {
            throw err;
          },
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
        signRetryRequest: async () => ({}),
        db: f.db,
        forgetProfileGrant: async () => {},
        profileMailRefused: async () => {},
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    return flusher.start();
  }

  it("`presence_not_shared` on a `profile.changed` row: the row goes, said at info, no failure", async () => {
    // MUTATION: the branch removed — the row is refused for good, logged at WARN, and
    //   `outbox_op_failed` raised for mail nothing depends on.
    const id = await enqueue(NOTICE);
    await startFlusher(refusal("presence_not_shared"));
    // The row goes, then the close is logged: wait for both, never for the first alone.
    await until(
      () => rowOf(id) === undefined && calls(logger.info, "outbox.profile_mail_moot").length > 0,
    );
    expect(rowOf(id)).toBeUndefined();
    const moot = calls(logger.info, "outbox.profile_mail_moot");
    expect(moot).toHaveLength(1);
    expect(moot[0][1]).toMatchObject({
      kind: MAIL_KIND_PROFILE_CHANGED,
      reason: "incognito",
      answeredBy: "server",
    });
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
  });

  it("any other refusal of a change notice stays a refusal", async () => {
    // MUTATION: the reason not read — every refusal of a notice is swallowed.
    const id = await enqueue(NOTICE);
    await startFlusher(refusal("blocked"));
    await until(() => rowOf(id)?.status === "FAILED");
    expect(rowOf(id)).toMatchObject({ status: "FAILED", terminal: 1 });
  });

  it("only that kind and that reason are moot", () => {
    // MUTATION: the kind not read — a grant refused for presence is discarded as moot.
    const row = (payload: Record<string, unknown>) => ({
      op: PROFILE_MAIL_OP,
      payload: JSON.stringify(payload),
    });
    const grant = sealedRow({
      kind: MAIL_KIND_PROFILE_GRANT,
      epoch: 1,
      tier: PROFILE_TIER_CARD,
      recordedAt: "t",
    });
    expect(isMootRefusedChangeNotice(row(NOTICE), refusal("presence_not_shared"))).toBe(true);
    expect(isMootRefusedChangeNotice(row(grant), refusal("presence_not_shared"))).toBe(false);
    expect(isMootRefusedChangeNotice(row(NOTICE), refusal("no_shared_conversation"))).toBe(false);
    expect(
      isMootRefusedChangeNotice(
        { op: "dm.control", payload: JSON.stringify(NOTICE) },
        refusal("presence_not_shared"),
      ),
    ).toBe(false);
    expect(isMootRefusedChangeNotice(row(NOTICE), new Error("presence_not_shared"))).toBe(false);
  });
});
