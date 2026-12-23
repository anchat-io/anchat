/**
 * Seen on phones: the iPhone looked the Pixel up by name and sent a DM
 * request. The Pixel showed "Unknown" and no avatar. The log held two causes, and
 * this spec replays the device sequence through the REAL components for each.
 *
 * CAUSE 1 — the request queued no grant. The recipient of a DM request is in a
 * conversation whose status is PENDING_ACCEPTANCE until it accepts (the server
 * writes it so, and so does the local create). The audience read `c.status IS
 * NULL OR c.status = 'ACTIVE'`, so the very relation "I asked them" — the one
 * that must show who is asking — gave nothing, and no `device-mail.send` left
 * the iPhone. The fixtures of the earlier specs inserted the conversation with the
 * column's DEFAULT ('ACTIVE'), which is why no spec saw it.
 *
 * CAUSE 2 — a want from a stranger waited for ever. The Pixel, holding no key,
 * mailed a `profile.want`; the iPhone had only looked the Pixel up and held no
 * verified roster of it, so the opener answered `initiator-unverified` and the
 * server kept the mail. The sender-trust refresh that followed fetched and
 * verified the Pixel's roster (a requester may: KeyAccess allows the pending
 * relation) — and reopened the stored MESSAGES. Nothing took the waiting MAIL:
 * the Pixel sent its want once, no connect or wake followed, and the request was
 * never answered.
 *
 * Real SQLite, the real ProfileDistribution, the real device-mail drain and the
 * real SenderTrustRefresher; the pairwise crypto and the network are recorders.
 * MUTATION lines say what breaks each.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  LABEL_PROFILE_WANT,
  MAIL_KIND_PROFILE_WANT,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import { sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { readAudience } from "@/infrastructure/profile/profileAudience";
import { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import { drainDeviceMail } from "@/infrastructure/sync/deviceMail";
import { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import { reopenAfterSenderRefresh } from "@/infrastructure/sync/senderTrustReopen";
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
beforeEach(async () => {
  // The laned database's adapter steps through setImmediate (a native call's async boundary):
  // only the clocks the sequence reads are faked.
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
  h = await makeHarness();
});
afterEach(async () => {
  jest.useRealTimers();
  await h.db.close();
});

const PIXEL = "pixel-account";
/** The audience is read on the write connection, as ProfileDistribution does. */
const fresh = () => ({
  getAll: <T>(sql: string, args?: readonly unknown[]): Promise<T[]> =>
    h.db.getAllFresh<T>(sql, args),
});
const AUTO = [{ automatic: true as const }];

/** The rows a DM request leaves on the requester's phone: PENDING_ACCEPTANCE, itself accepted, the recipient pending. */
function sendRequestTo(recipient: string) {
  conversation(h, "dm-request", "DIRECT", SELF, { status: "PENDING_ACCEPTANCE" });
  member(h, "dm-request", SELF);
  member(h, "dm-request", recipient, "PENDING");
}

describe("cause 1: the request itself queues the requester's full grant", () => {
  it("the audience of a DM request in PENDING_ACCEPTANCE is the recipient, at the FULL tier, asked by the owner", async () => {
    // MUTATION: the status filter back to `c.status = 'ACTIVE'` — the audience is empty and the recipient sees "Unknown".
    sendRequestTo(PIXEL);
    const audience = await readAudience(fresh(), SELF);
    expect(audience.get(PIXEL)).toMatchObject({
      userId: PIXEL,
      tier: PROFILE_TIER_FULL,
      askedByOwner: true,
    });
  });

  it("a reconcile after the request queues one grant to each device of the recipient", async () => {
    await h.giveRoot(1);
    sendRequestTo(PIXEL);
    h.setDevices(PIXEL, ["android-d2dc9f", "android-second"]);
    await h.dist.reconcile(AUTO);
    expect(h.mail().map(m => [m.recipientUserId, m.recipientDeviceId, m.profile.tier])).toEqual([
      [PIXEL, "android-d2dc9f", PROFILE_TIER_FULL],
      [PIXEL, "android-second", PROFILE_TIER_FULL],
    ]);
  });

  it("a request already ACCEPTED (ACTIVE) and a DELETED one keep their old answers", async () => {
    await h.giveRoot(1);
    conversation(h, "gone", "DIRECT", SELF, { status: "DELETED" });
    member(h, "gone", SELF);
    member(h, "gone", PIXEL, "PENDING");
    h.setDevices(PIXEL, ["android-d2dc9f"]);
    await h.dist.reconcile(AUTO);
    // A closed conversation is no relation.
    expect(h.mail()).toEqual([]);
  });

  it("a GROUP in PENDING_ACCEPTANCE is not a request: only a DM is", async () => {
    // MUTATION: the DIRECT term dropped — every conversation in that state would count as a relation.
    conversation(h, "g", "GROUP", SELF, { status: "PENDING_ACCEPTANCE" });
    member(h, "g", SELF);
    member(h, "g", PIXEL);
    const audience = await readAudience(fresh(), SELF);
    expect(audience.has(PIXEL)).toBe(false);
  });
});

describe("cause 2: a want that waited on a roster is taken when the refresh has made its sender verifiable", () => {
  const ratchet = (id: string) => ({ envelope: toBase64(new Uint8Array([2, id.length])) });

  /** The iPhone's device-mail infra: the opener verifies the Pixel only once its roster has been fetched. */
  function iphone(verified: { value: boolean }, refresher: () => SenderTrustRefresher) {
    const acked: string[][] = [];
    const rows = [
      {
        mail_id: "want-1",
        sender_user_id: PIXEL,
        sender_device_id: "android-d2dc9f",
        kind: MAIL_KIND_PROFILE_WANT,
        ...ratchet("want-1"),
      },
    ];
    const infra = {
      db: h.db,
      // The page's wrap key, as the stack holds it (`withWrapKeyHeld`); the fake opener reads none.
      holdWrapKey: <T>(work: (held: HeldWrapKey) => Promise<T>) =>
        work(new HeldWrapKey("root", new Uint8Array(32))),
      devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: SELF_DEVICE }) },
      profileDistribution: h.dist,
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) => {
          if (op === "device-mail.fetch") {
            // The server keeps what was not acked: the same mail comes back until it is.
            return { mail: rows.filter(r => !acked.flat().includes(r.mail_id)), has_more: false };
          }
          if (op === "device-mail.ack") {
            acked.push(payload.mail_ids as string[]);
            return {};
          }
          throw new Error(`unexpected op ${op}`);
        },
      },
      directCrypto: {
        openEnvelopeRaw: async () => {
          if (!verified.value) {
            // What the real opener does for a sender with no verified roster.
            const verdict = refresher().unknown(PIXEL, "android-d2dc9f", "no verified roster");
            return {
              ok: false,
              reason: "initiator-unverified",
              detail: verdict.ok ? null : verdict.reason,
            };
          }
          return {
            ok: true,
            suite: 1,
            plaintext: sealLabelled(
              LABEL_PROFILE_WANT,
              encodeProfileWant({
                requesterUserId: PIXEL,
                requesterDeviceId: "android-d2dc9f",
                ownerUserId: SELF,
                tierWanted: PROFILE_TIER_FULL,
                epochHeld: 0,
              }),
              1,
            ),
            senderDeviceId: "android-d2dc9f",
            confirmed: false,
            commit: async () => async () => undefined,
          };
        },
      },
    };
    return { infra: infra as never, acked };
  }

  function wire(reopenMail: boolean) {
    const verified = { value: false };
    const refreshed: string[] = [];
    // eslint-disable-next-line prefer-const
    let refresher!: SenderTrustRefresher;
    const dev = iphone(verified, () => refresher);
    refresher = new SenderTrustRefresher({
      // The fetch + verify of the Pixel's roster: a requester may, for the recipient it chose.
      refresh: async userId => {
        refreshed.push(userId);
        verified.value = true;
        return { readRoster: true };
      },
      reopen: userId =>
        reopenAfterSenderRefresh(userId, {
          takeWaitingMail: reopenMail ? () => drainDeviceMail(dev.infra) : async () => undefined,
          wakeWaitingDeposits: () => undefined,
        }),
    });
    return { dev, refresher, refreshed };
  }

  async function seedRequest() {
    await h.giveRoot(1);
    sendRequestTo(PIXEL);
    h.setDevices(PIXEL, ["android-d2dc9f"]);
  }

  it("the follow-up takes the mail, then wakes the deposits", async () => {
    const order: string[] = [];
    await reopenAfterSenderRefresh(PIXEL, {
      takeWaitingMail: async () => void order.push("mail"),
      wakeWaitingDeposits: u => void order.push(`deposits:${u}`),
    });
    // MUTATION (the deposits not woken): a mailbox deposit that waited on this review waits
    // out the ten-minute round.
    expect(order).toEqual(["mail", `deposits:${PIXEL}`]);
  });

  it("the want waits while the Pixel is unverified: nothing acked, nothing granted", async () => {
    await seedRequest();
    const { dev } = wire(true);
    await drainDeviceMail(dev.infra);
    expect(dev.acked).toEqual([]);
    expect(h.mail().filter(m => m.recipientUserId === PIXEL)).toEqual([]);
  });

  it("the refresh that verifies the Pixel takes the waiting want in the same follow-up and answers with the full grant", async () => {
    // MUTATION: the follow-up reopens messages only (takeWaitingMail dropped) — the want waits for ever.
    await seedRequest();
    const { dev, refresher, refreshed } = wire(true);
    await drainDeviceMail(dev.infra); // the opener says initiator-unverified and asks for a refresh
    await refresher.drain(); // the refresh, then its follow-up
    expect(refreshed).toEqual([PIXEL]);
    expect(dev.acked.flat()).toEqual(["want-1"]);
    await h.settle(); // the reconcile the want asked for
    const toPixel = h.mail().filter(m => m.recipientUserId === PIXEL);
    expect(toPixel.length).toBeGreaterThan(0);
    expect(new Set(toPixel.map(m => m.profile.tier))).toEqual(new Set([PROFILE_TIER_FULL]));
  });

  it("without the take in the follow-up the same sequence leaves the want unanswered (the device failure)", async () => {
    await seedRequest();
    const { dev, refresher } = wire(false);
    await drainDeviceMail(dev.infra);
    await refresher.drain();
    expect(dev.acked).toEqual([]);
  });

  it("a sender still unverified AFTER the refresh is not retried for ever: the mail stays, no second refresh", async () => {
    await seedRequest();
    const { dev, refresher, refreshed } = wire(true);
    // The refresh finds nothing to verify.
    (dev.infra as { directCrypto: { openEnvelopeRaw: unknown } }).directCrypto.openEnvelopeRaw =
      async () => {
        const verdict = refresher.unknown(PIXEL, "android-d2dc9f", "no verified roster");
        return {
          ok: false,
          reason: "initiator-unverified",
          detail: verdict.ok ? null : verdict.reason,
        };
      };
    await drainDeviceMail(dev.infra);
    await refresher.drain();
    await refresher.drain();
    expect(refreshed).toEqual([PIXEL]);
    expect(dev.acked).toEqual([]);
  });
});

/**
 * CAUSE 3 — the grant that answered the want was dropped on
 * arrival. The Pixel's want opened a session on the iPhone (a handshake), so the
 * iPhone's grant was its FIRST message back on it: a confirm envelope, the confirmation
 * proof in front of the ratchet message. The Pixel's mail drain took only
 * ratchet and handshake envelopes for a profile mail, logged
 * `device_mail.profile_not_a_message {kind: 3}`, acknowledged it and never
 * opened it — the request card stayed on "Waiting for their profile".
 */
describe("cause 3: a profile mail that is the responder's first message back is opened", () => {
  const ENVELOPES = { ratchet: 2, confirm: 3, handshake: 4 } as const;

  function pixelInfra(envelopeKindByte: number) {
    const opened: number[] = [];
    const acked: string[] = [];
    const infra = {
      db: h.db,
      // The page's wrap key, as the stack holds it (`withWrapKeyHeld`); the fake opener reads none.
      holdWrapKey: <T>(work: (held: HeldWrapKey) => Promise<T>) =>
        work(new HeldWrapKey("root", new Uint8Array(32))),
      devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: SELF_DEVICE }) },
      profileDistribution: h.dist,
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) => {
          if (op === "device-mail.fetch") {
            return acked.length > 0
              ? { mail: [], has_more: false }
              : {
                  mail: [
                    {
                      mail_id: "mail-1",
                      sender_user_id: PIXEL,
                      sender_device_id: "android-d2dc9f",
                      kind: MAIL_KIND_PROFILE_WANT,
                      envelope: toBase64(new Uint8Array([envelopeKindByte, 1, 2, 3])),
                    },
                  ],
                  has_more: false,
                };
          }
          if (op === "device-mail.ack") {
            acked.push(...(payload.mail_ids as string[]));
            return {};
          }
          throw new Error(`unexpected op ${op}`);
        },
      },
      directCrypto: {
        openEnvelopeRaw: async ({ envelope }: { envelope: Uint8Array }) => {
          opened.push(envelope[0]);
          return {
            ok: true,
            suite: 1,
            plaintext: sealLabelled(
              LABEL_PROFILE_WANT,
              encodeProfileWant({
                requesterUserId: PIXEL,
                requesterDeviceId: "android-d2dc9f",
                ownerUserId: SELF,
                tierWanted: PROFILE_TIER_FULL,
                epochHeld: 0,
              }),
              1,
            ),
            senderDeviceId: "android-d2dc9f",
            confirmed: false,
            commit: async () => async () => undefined,
          };
        },
      },
    };
    return { infra: infra as never, opened, acked };
  }

  it.each(Object.entries(ENVELOPES))("a %s envelope reaches the opener", async (_name, byte) => {
    // MUTATION: the drain accepting ratchet and handshake only — the confirm is acked unopened.
    await h.giveRoot(1);
    sendRequestTo(PIXEL);
    h.setDevices(PIXEL, ["android-d2dc9f"]);
    const dev = pixelInfra(byte);
    await drainDeviceMail(dev.infra);
    expect(dev.opened).toEqual([byte]);
    expect(dev.acked).toEqual(["mail-1"]);
  });

  it("the want's Ghost Trail read goes through the take's transaction", async () => {
    // On a phone (an XR): the want reached the presence check for the
    // first time (the requester was now in the audience), and the check read the
    // flag fresh from inside the transaction — it waited on that transaction and
    // held the write connection for the whole stall bound, 8 callers behind it.
    // MUTATION: `isIncognito(self)` without the tx in `receiveWant`.
    await h.giveRoot(1);
    sendRequestTo(PIXEL);
    h.setDevices(PIXEL, ["android-d2dc9f"]);
    await drainDeviceMail(pixelInfra(ENVELOPES.ratchet).infra);
    expect(h.incognitoReads.length).toBeGreaterThan(0);
    expect(h.incognitoReads.every(r => r.withTx)).toBe(true);
  });

  it("an envelope of no known kind is not opened (and is done with)", async () => {
    const dev = pixelInfra(9);
    await drainDeviceMail(dev.infra);
    expect(dev.opened).toEqual([]);
    expect(dev.acked).toEqual(["mail-1"]);
  });
});
