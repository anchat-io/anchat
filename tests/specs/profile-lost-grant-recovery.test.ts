/**
 * A lost profile grant is recovered, and the profile mail is judged with the
 * device id resolved before its transaction — on the laned LocalDb, with the real
 * repositories and the real outbox flusher.
 *
 * The audit's chain: a want was recorded for ever, so a device whose grant was lost never asked
 * again; on the owner's side a grant record outlived a mail that was moot or refused for good,
 * and a G2 record was written before the distribution that carried it was sealed — every one of
 * them said "the device holds the key" for a key it never got. And the outbox keeps a settled
 * row's idempotency key for days, so a grant or a want queued again under the same key was
 * silently ignored. What holds now:
 *   - a want is asked again once the last ask is older than `WANT_REANSWER_AFTER_MS`;
 *   - the owner's re-answer of a want is a NEW row (the record's time is in its key);
 *   - a grant row closed undelivered (moot, refused for good) forgets its record in the
 *     transaction that settles it, and the next reconcile grants again;
 *   - a G2 offer records nothing until the send commits (profile-grant-sender-key.test.ts holds
 *     the sealed-only half).
 */
import {
  MAIL_KIND_PROFILE_CHANGED,
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_WANT,
  encodeProfileChanged,
  encodeProfileGrant,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { WANT_REANSWER_AFTER_MS } from "@/infrastructure/profile/ProfileDistribution";
import { profileMailOfClosedRow, readProfileMail } from "@/infrastructure/profile/profileMail";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import {
  SELF,
  SELF_DEVICE,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

let h: Harness;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  h = await makeHarness();
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await h.db.close();
  jest.restoreAllMocks();
});

const AUTO = [{ automatic: true as const }];
const key = (n: number) => new Uint8Array(32).fill(n);

function dm(peer: string, devices: string[]) {
  conversation(h, `d-${peer}`, "DIRECT", SELF);
  member(h, `d-${peer}`, SELF);
  member(h, `d-${peer}`, peer);
  h.setDevices(peer, devices);
}

const ofKind = (kind: string) => h.mail().filter(m => m.kind === kind);
const grantsOut = () =>
  h.db.raw
    .prepare(`SELECT epoch, recipient_device_id, tier FROM profile_grants_out ORDER BY rowid`)
    .all() as Array<{ epoch: number; recipient_device_id: string; tier: number }>;

async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (let i = 0; i < ms / 5 && !check(); i++) await new Promise(r => setTimeout(r, 5));
}

describe("a want is asked again past the window the owner answers in", () => {
  const missing = () =>
    h.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });

  it("once per window, and again after it — a new row each time, never one the outbox ignores", async () => {
    h.setDevices("bob", ["bob-1"]);
    missing();
    await h.settle();
    expect(ofKind(MAIL_KIND_PROFILE_WANT)).toHaveLength(1);
    // Inside the window: still being answered.
    h.clock.ms += WANT_REANSWER_AFTER_MS - 1;
    missing();
    await h.settle();
    expect(ofKind(MAIL_KIND_PROFILE_WANT)).toHaveLength(1);
    // Past it: the grant it asked for may have been lost — asked again.
    h.clock.ms += 2;
    missing();
    await h.settle();
    // MUTATION: the want's idempotency key without its time — the outbox ignores the second row
    // (INSERT OR IGNORE on a key it still holds) and this stays 1; `wantedRecently` always true
    // — the record never expires and this stays 1.
    expect(ofKind(MAIL_KIND_PROFILE_WANT)).toHaveLength(2);
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBe(
      new Date(h.clock.ms).toISOString(),
    );
  });
});

describe("the owner's re-answer of a want is a new grant row", () => {
  it("a want past the hour is answered by a row the outbox sends, beside the settled first one", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    expect(ofKind(MAIL_KIND_PROFILE_GRANT)).toHaveLength(1);
    // The first grant went out and was lost on the way.
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    h.clock.ms += WANT_REANSWER_AFTER_MS + 1;
    const bytes = encodeProfileWant({
      requesterUserId: "bob",
      requesterDeviceId: "bob-1",
      ownerUserId: SELF,
      tierWanted: PROFILE_TIER_FULL,
      epochHeld: 0,
    });
    const r = await h.db.runInTransaction(tx =>
      h.dist.receive({
        kind: MAIL_KIND_PROFILE_WANT,
        bytes,
        session: h.session("bob", "bob-1"),
        selfDeviceId: SELF_DEVICE,
        tx,
      }),
    );
    r.after();
    await h.settle();
    // MUTATION: the grant's idempotency key without its record's time — the reconcile records a
    // new grant and the outbox drops its row: one row, and bob never gets the key.
    const grants = ofKind(MAIL_KIND_PROFILE_GRANT);
    expect(grants).toHaveLength(2);
    expect(grants[1].profile.recorded_at).toBe(new Date(h.clock.ms).toISOString());
  });
});

describe("a grant row closed undelivered forgets its record, in the transaction that closes it", () => {
  function startFlusher(over: Record<string, unknown>) {
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox: h.outbox,
        db: h.db,
        forgetProfileGrant: (request: never, tx: never) => h.dist.forgetGrant(request, tx),
        profileMailRefused: (mail: never, tx: never) => h.dist.mailRefused(mail, tx),
        ...over,
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    return flusher.start();
  }
  const rowStatus = () =>
    h.db.raw
      .prepare(`SELECT status, terminal FROM outbox WHERE op = 'device-mail.send'`)
      .all() as Array<{
      status: string;
      terminal: number;
    }>;

  it("moot: the row goes, the record goes with it, and the next reconcile grants again", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    expect(grantsOut()).toHaveLength(1);
    const invoke = jest.fn(async () => ({}));
    await startFlusher({
      rpc: {
        invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      prepareProfileMail: async () => ({ kind: "moot", reason: "device-gone" }),
    });
    flusher!.kick();
    // The test database is ONE connection, which sees its own uncommitted writes: polled for the
    // row alone, the check can land between the close's discard and its forget, inside the
    // transaction (the full verify's load hit it). Waited for the close's end — both facts.
    await until(() => rowStatus().length === 0 && grantsOut().length === 0);
    expect(rowStatus()).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    // MUTATION: `forgetProfileGrant` dropped from the moot branch — the record stays, the next
    // reconcile owes nothing, and bob's device never gets the key.
    expect(grantsOut()).toEqual([]);
    await h.dist.reconcile(AUTO);
    expect(grantsOut()).toHaveLength(1);
  });

  it("refused for good: FAILED, and the record forgotten in the same transaction", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    const [row] = h.db.raw
      .prepare(`SELECT payload FROM outbox WHERE op = 'device-mail.send'`)
      .all() as Array<{ payload: string }>;
    const { request } = readProfileMail(JSON.parse(row.payload));
    await startFlusher({
      rpc: {
        invoke: async () => {
          throw new RpcError({ code: "VALIDATION_FAILED", message: "no", retryable: false });
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      prepareProfileMail: async () => ({
        kind: "sealed",
        wire: {
          mail_id: request.mailId,
          recipient_user_id: "bob",
          recipient_device_id: "bob-1",
          kind: MAIL_KIND_PROFILE_GRANT,
          envelope: "AAAA",
        },
      }),
    });
    flusher!.kick();
    // Both facts, for the reason the moot case gives (one connection sees its open transaction).
    await until(() => rowStatus()[0]?.status === "FAILED" && grantsOut().length === 0);
    expect(rowStatus()).toEqual([{ status: "FAILED", terminal: 1 }]);
    // MUTATION: `markRefused` back to a bare `markFailed` — the record outlives its mail.
    expect(grantsOut()).toEqual([]);
  });

  it("a row of an OLDER record forgets nothing: the record a later answer wrote stands", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    const old = readProfileMail(
      JSON.parse(
        (h.db.raw.prepare(`SELECT payload FROM outbox`).get() as { payload: string }).payload,
      ),
    ).request;
    // A later answer replaced the record (its time is another).
    h.db.raw.prepare(`UPDATE profile_grants_out SET sent_at = 'later'`).run();
    await h.db.runInTransaction(tx => h.dist.forgetGrant(old, tx));
    expect(grantsOut()).toHaveLength(1);
  });
});

describe("a want's record has the fate of its mail", () => {
  const missing = () =>
    h.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
  const wantRows = () =>
    h.db.raw
      .prepare(
        `SELECT outbox_id, op, payload, idempotency_key FROM outbox
          WHERE op = 'device-mail.send' ORDER BY enqueued_at, rowid`,
      )
      .all() as Array<{ outbox_id: string; op: string; payload: string; idempotency_key: string }>;
  const mailOf = (row: { op: string; payload: string; idempotency_key: string }) => {
    const mail = profileMailOfClosedRow(row);
    if (!mail) throw new Error("not a profile mail row");
    return mail;
  };
  /** Close a row as a final refusal closes it: FAILED for good and the record's consequence, in one transaction. */
  const refuse = (row: {
    outbox_id: string;
    op: string;
    payload: string;
    idempotency_key: string;
  }) =>
    h.db.runInTransaction(async tx => {
      await h.outbox.markFailed(row.outbox_id, "refused", tx);
      await h.dist.mailRefused(mailOf(row), tx);
    });

  it("refused on every device: the record goes, and the next miss asks at once", async () => {
    h.setDevices("bob", ["bob-1", "bob-2"]);
    missing();
    await h.settle();
    const [first, second] = wantRows();
    await refuse(first);
    // MUTATION: the record dropped at the first refusal — a want that reached bob-2 is asked
    // again though it is being answered.
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).not.toBeNull();
    await refuse(second);
    // MUTATION: `mailRefused` forgets no want — an ask that reached nobody holds the next one
    // back for an hour.
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBeNull();
    h.clock.ms += 1000;
    missing();
    await h.settle();
    expect(wantRows()).toHaveLength(4);
  });

  it("moot when sent: the row goes and the record with it, so the next miss asks at once", async () => {
    h.setDevices("bob", ["bob-1"]);
    missing();
    await h.settle();
    expect(wantRows()).toHaveLength(1);
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox: h.outbox,
        db: h.db,
        forgetProfileGrant: (request: never, tx: never) => h.dist.forgetGrant(request, tx),
        profileMailRefused: (mail: never, tx: never) => h.dist.mailRefused(mail, tx),
        rpc: {
          invoke: jest.fn(async () => ({})),
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
        prepareProfileMail: async () => ({ kind: "moot", reason: "device-gone" }),
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    flusher.kick();
    await until(() => wantRows().length === 0);
    // MUTATION: the moot branch forgets only grants — the want's record stays and
    // holds the next ask back for an hour with nothing on its way.
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBeNull();
  });

  it("parked: the record stands and nothing is asked again inside the hour", async () => {
    h.setDevices("bob", ["bob-1"]);
    missing();
    await h.settle();
    const [row] = wantRows();
    await h.outbox.markParked(row.outbox_id, "out of attempts");
    h.clock.ms += 1000;
    missing();
    await h.settle();
    // MUTATION: a park treated as a refusal — the mail boot will send is asked a second time.
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).not.toBeNull();
    expect(wantRows()).toHaveLength(1);
  });

  it("the row of an EARLIER ask forgets nothing: the record of the ask made since stands", async () => {
    h.setDevices("bob", ["bob-1"]);
    missing();
    await h.settle();
    const [old] = wantRows();
    h.clock.ms += WANT_REANSWER_AFTER_MS + 1;
    missing();
    await h.settle();
    await refuse(old);
    // MUTATION: the record matched by owner alone — an old row's refusal drops the ask on its way.
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBe(
      new Date(h.clock.ms).toISOString(),
    );
  });
});

describe("profile mail is judged with the device id resolved before its transaction", () => {
  it("a grant and a change notice are received without the identity read the take's transaction cannot make", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    // Any read of this device's identity from inside the take is the hang (a read on `db` waits
    // for the take's own transaction): the dependency now fails loudly if it is reached.
    (h.dist as unknown as { deps: { selfDeviceId: () => Promise<string> } }).deps.selfDeviceId =
      async () => {
        throw new Error("the device identity was read inside the take's transaction");
      };
    const grant = encodeProfileGrant({
      ownerUserId: "bob",
      ownerDeviceId: "bob-1",
      recipientUserId: SELF,
      recipientDeviceId: SELF_DEVICE,
      tier: PROFILE_TIER_FULL,
      epoch: 2,
      key: key(7),
      versionHint: 3,
    });
    const notice = encodeProfileChanged({
      ownerUserId: "bob",
      ownerDeviceId: "bob-1",
      recipientUserId: SELF,
      recipientDeviceId: SELF_DEVICE,
      epoch: 2,
      version: 4,
    });
    const session = h.session("bob", "bob-1");
    // MUTATION: `receiveGrant` / `receiveChanged` reading `this.deps.selfDeviceId()` again — both throw.
    await h.db.runInTransaction(tx =>
      h.dist.receive({
        kind: MAIL_KIND_PROFILE_GRANT,
        bytes: grant,
        session,
        selfDeviceId: SELF_DEVICE,
        tx,
      }),
    );
    await h.db.runInTransaction(tx =>
      h.dist.receive({
        kind: MAIL_KIND_PROFILE_CHANGED,
        bytes: notice,
        session,
        selfDeviceId: SELF_DEVICE,
        tx,
      }),
    );
    expect((await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL))?.epoch).toBe(2);
    expect(h.dbCallsInsideTx).toEqual([]);
  });

  it("a notice addressed to another device of this account is refused, by the id the caller resolved", async () => {
    const notice = encodeProfileChanged({
      ownerUserId: "bob",
      ownerDeviceId: "bob-1",
      recipientUserId: SELF,
      recipientDeviceId: "dev-me-2",
      epoch: 2,
      version: 4,
    });
    await h.db.runInTransaction(tx =>
      h.dist.receive({
        kind: MAIL_KIND_PROFILE_CHANGED,
        bytes: notice,
        session: h.session("bob", "bob-1"),
        selfDeviceId: SELF_DEVICE,
        tx,
      }),
    );
    expect(h.profileReads).toEqual([]);
  });
});
