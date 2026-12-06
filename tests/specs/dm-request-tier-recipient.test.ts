/**
 * The contact rule on the RECIPIENT's phone (the recipient's half).
 *
 * No server learns who asks whom, so the sender's own app was the only gate, and a modified
 * Free client could reach a Premium account's requests. The recipient now judges every request by
 * the one rule (`contactRequestTiers.json`), on the requester's tier as the namespace SIGNED it
 * (the tier certificate `door.profile` answers through the request's reply door, verified):
 *
 *   exempt     a request through a friend QR door (the server's word, `doorKind`), and every
 *              request to an account every tier may ask (Free), are requests at once;
 *   hidden     any other lands with `tier_check: "pending"` and NO conversation: no list,
 *              badge or notification shows it;
 *   allowed    a verified certificate the rule allows: the record cleared, the request laid;
 *   refused    a verified certificate the rule refuses: closed silently (`announce: false`), the
 *              requester told nothing;
 *   unjudged   no verifiable certificate (no door, a failed read, none answered, one that does
 *              not verify, own tier unknown): stays hidden; after one door epoch, dropped by name.
 */
import {
  applyIncomingRequest,
  REQUEST_TIER_CHECK_WANTED,
  requestDm,
  requestTierVerdict,
} from "@/core/use-cases/dm/requestDm";
import { acceptDm, DM_NOTHING_TO_ACCEPT } from "@/core/use-cases/dm/acceptDm";
import { layDmFromRecord } from "@/core/use-cases/dm/dmRelation";
import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { mergeRecord } from "@/data/crypto/v2/accountRecord";
import type { TierCert } from "@/data/crypto/v2/tierCert";
import { TierKeyError } from "@/data/crypto/v2/tierKeyPin";
import { anyTierMayRequest, canSendContactRequestTo } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import { logger } from "@/infrastructure/logger";
import {
  readContact,
  type ContactBody,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import type { DoorProfileReading } from "@/infrastructure/delivery/doorProfile";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import {
  judgeRequestTiers,
  REQUEST_TIER_WAIT_MS,
  type RequestTierJudgeDeps,
} from "@/infrastructure/delivery/requestTierJudge";
import { conversationRow, deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const TIERS: Tier[] = ["FREE", "PREMIUM", "VIP"];

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

let A: Party; // the requester
let B: Party; // the recipient
beforeEach(async () => {
  jest.clearAllMocks();
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

const recordOf = (p: Party, peer: string) =>
  p.db.runInTransaction(tx => readContact(tx as never, peer));

/** A asks B through B's intro door. A's own app believes B Free: a modified client's ask. */
async function askThroughIntro(): Promise<string> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  return conversationId;
}

const certOf = (userId: string, tier: Tier): TierCert => ({
  suite: 1,
  userId,
  tier,
  validFrom: "2026-11-08T00:00:00.000Z",
  validUntil: "2026-11-15T00:00:00.000Z",
  sig: new Uint8Array(64),
});

/** The judge on B, with `door.profile` and the certificate check scripted. */
function judgeOn(
  read: () => Promise<DoorProfileReading>,
  verifies: boolean = true,
): RequestTierJudgeDeps {
  return {
    ...B.deps,
    profiles: { read: async () => read() },
    verifyCert: async () => verifies,
  };
}
const answering =
  (tier: Tier | null, cert: TierCert | null) => async (): Promise<DoorProfileReading> => ({
    kind: "read",
    profile: { user_id: A.userId, status: "not_published" },
    tier,
    usernameTag: null,
    tierCert: cert,
  });

describe("the rule, one with the sender's", () => {
  it("every pair the recipient judges is the sender's own table", () => {
    for (const from of TIERS) {
      for (const to of TIERS) {
        // MUTATION (arguments swapped in `requestTierVerdict`): a Premium refuses a VIP.
        expect(requestTierVerdict(from, to)).toBe(
          canSendContactRequestTo(from, to) ? "allowed" : "refused",
        );
      }
    }
  });

  it("unknown is never FREE: an own tier unknown, or a requester unproved, is unjudged", () => {
    expect(requestTierVerdict("VIP", null)).toBe("unjudged");
    expect(requestTierVerdict(null, "PREMIUM")).toBe("unjudged");
    expect(requestTierVerdict(null, "VIP")).toBe("unjudged");
    // Every tier may ask a Free account: nothing to prove.
    expect(anyTierMayRequest("FREE")).toBe(true);
    expect(anyTierMayRequest("PREMIUM")).toBe(false);
    expect(requestTierVerdict(null, "FREE")).toBe("allowed");
  });
});

describe("a request through an intro door to a Premium account lands hidden", () => {
  it("no conversation, the record pending, the pass asked for", async () => {
    B.contactTier.own = "PREMIUM";
    const conv = await askThroughIntro();
    // MUTATION (`hidden` false): the card shows before the rule is judged.
    expect(conversationRow(B, conv)).toBeUndefined();
    const held = await recordOf(B, A.userId);
    expect(held).toMatchObject({ state: "requested_in", tier_check: "pending" });
    // Nothing accepts what nobody was shown.
    await expect(acceptDm({ conversationId: conv }, B.deps)).rejects.toMatchObject({
      code: DM_NOTHING_TO_ACCEPT,
    });
  });

  it("the apply says so and asks for the pass after its commit", async () => {
    B.contactTier.own = "PREMIUM";
    const door = introOf(A);
    const emitted: string[] = [];
    const e: OpenedControlFields = {
      type: "dm.request",
      eventId: "e1",
      body: {
        to_user_id: B.userId,
        conversation_id: "conv-x",
        generation: 1,
        created_at: new Date(B.clock.now).toISOString(),
        reply_door: { door_id: door.door_id, token: door.token, expires_min: door.expires_min },
        // A made-up secret through an intro door: the sender's word, never the door's.
        friend_secret: "made-up",
      },
      sender: { userId: A.userId, deviceId: A.deviceId },
      depositedMin: Math.floor(B.clock.now / 60_000),
      mailboxSeq: 1,
      depositKind: 5,
      doorKind: "intro",
    };
    const outcome = await B.db.runInTransaction(tx => {
      const watched = Object.create(tx) as typeof tx;
      watched.emit = (topic: string, payload?: unknown) => {
        emitted.push(topic);
        tx.emit(topic, payload as never);
      };
      return applyIncomingRequest(e, watched as never, B.deps as never);
    });
    // MUTATION (exempt on `friend_secret`): a modified client skips the rule with any secret.
    expect(outcome).toBe("awaiting-tier");
    expect(emitted).toContain(REQUEST_TIER_CHECK_WANTED);
    expect(conversationRow(B, "conv-x")).toBeUndefined();
  });

  it("an own tier not known here is not guessed: hidden too", async () => {
    B.contactTier.own = null;
    const conv = await askThroughIntro();
    expect(conversationRow(B, conv)).toBeUndefined();
    expect((await recordOf(B, A.userId))?.tier_check).toBe("pending");
  });

  it("a Free recipient shows it at once: every tier may ask it", async () => {
    B.contactTier.own = "FREE";
    const conv = await askThroughIntro();
    // MUTATION (`anyTierMayRequest` not asked): every Free account's requests wait for a cert.
    expect(conversationRow(B, conv)?.status).toBe("PENDING_ACCEPTANCE");
    expect((await recordOf(B, A.userId))?.tier_check).toBeUndefined();
  });
});

describe("the pass judges it on the requester's verified certificate", () => {
  beforeEach(() => {
    B.contactTier.own = "PREMIUM";
  });

  it("refused when the certificate says a lower tier: closed silently, nothing said", async () => {
    const conv = await askThroughIntro();
    const closesBefore = B.ops("dm.close").length;
    const r = await judgeRequestTiers(judgeOn(answering("FREE", certOf(A.userId, "FREE"))));
    expect(r).toMatchObject({ refused: 1, allowed: 0 });
    expect((await recordOf(B, A.userId))?.state).toBe("closed");
    expect(conversationRow(B, conv)).toBeUndefined();
    // MUTATION (announced): a `dm.close` tells the requester, and with it the recipient's tier.
    expect(B.ops("dm.close")).toHaveLength(closesBefore);
    expect(logger.info).toHaveBeenCalledWith("dm_request.tier_refused_in", {
      requester_tier: "FREE",
      own_tier: "PREMIUM",
    });
  });

  it("allowed when the rule allows: the record cleared and the request laid", async () => {
    for (const tier of ["PREMIUM", "VIP"] as const) {
      A = makeParty(`alice-${tier}`);
      await goLive(A);
      const conv = await askThroughIntro();
      const r = await judgeRequestTiers(judgeOn(answering(tier, certOf(A.userId, tier))));
      expect(r.allowed).toBe(1);
      // MUTATION (allowed but not laid): the request stays invisible for good.
      expect(conversationRow(B, conv)?.status).toBe("PENDING_ACCEPTANCE");
      const held = await recordOf(B, A.userId);
      expect(held?.state).toBe("requested_in");
      expect(held?.tier_check).toBeUndefined();
      // An ordinary request now: it can be accepted.
      await acceptDm({ conversationId: conv }, B.deps);
      expect((await recordOf(B, A.userId))?.state).toBe("active");
    }
  });

  it("the answer's unsigned tier is never believed: a certificate that does not verify", async () => {
    const conv = await askThroughIntro();
    // The door says VIP; the certificate does not verify under the pinned key.
    // MUTATION (the plain `tier` believed): a door's word decides the rule.
    const r = await judgeRequestTiers(judgeOn(answering("VIP", certOf(A.userId, "VIP")), false));
    expect(r).toMatchObject({ unjudged: 1, allowed: 0 });
    expect(conversationRow(B, conv)).toBeUndefined();
    expect((await recordOf(B, A.userId))?.tier_check).toBe("pending");
  });

  it.each([
    ["no contact door", async (): Promise<DoorProfileReading> => ({ kind: "no-door" })],
    ["no certificate in the answer", answering("VIP", null)],
    [
      "a failed read",
      async (): Promise<DoorProfileReading> => {
        throw new Error("network");
      },
    ],
  ])("%s: stays hidden, asked again next pass", async (_name, read) => {
    const conv = await askThroughIntro();
    const r = await judgeRequestTiers(judgeOn(read));
    expect(r).toMatchObject({ unjudged: 1, allowed: 0, refused: 0 });
    expect(conversationRow(B, conv)).toBeUndefined();
    expect((await recordOf(B, A.userId))?.tier_check).toBe("pending");
  });

  it("still unjudged one door epoch after it arrived: dropped by name, silently", async () => {
    const conv = await askThroughIntro();
    B.clock.now += REQUEST_TIER_WAIT_MS - 1;
    expect((await judgeRequestTiers(judgeOn(async () => ({ kind: "no-door" })))).unjudged).toBe(1);
    B.clock.now += 1;
    const closesBefore = B.ops("dm.close").length;
    // MUTATION (no bound): a request whose requester never proves its tier stays hidden for ever.
    const r = await judgeRequestTiers(judgeOn(async () => ({ kind: "no-door" })));
    expect(r.dropped).toBe(1);
    expect((await recordOf(B, A.userId))?.state).toBe("closed");
    expect(conversationRow(B, conv)).toBeUndefined();
    expect(B.ops("dm.close")).toHaveLength(closesBefore);
    expect(logger.warn).toHaveBeenCalledWith("dm_request.tier_unjudged_dropped", {
      waited_ms: REQUEST_TIER_WAIT_MS,
    });
  });

  it.each([["the read keeping the certificate"], ["the verification"]])(
    "a build with no pinned tier key (%s): held, never dropped, said by its own name",
    async where => {
      const conv = await askThroughIntro();
      const noPin = new TierKeyError("TIER_KEY_NOT_PINNED", "example-ns");
      const deps =
        where === "the verification"
          ? {
              ...judgeOn(answering("VIP", certOf(A.userId, "VIP"))),
              verifyCert: async (): Promise<boolean> => {
                throw noPin;
              },
            }
          : judgeOn(async () => {
              throw noPin;
            });
      // Long past the epoch: an unproved request would be dropped here.
      B.clock.now += REQUEST_TIER_WAIT_MS * 3;
      const r = await judgeRequestTiers(deps);
      // MUTATION: the missing pin read as an unproved tier — dropped after one epoch.
      expect(r).toMatchObject({ heldNoKey: 1, dropped: 0, refused: 0, allowed: 0 });
      const held = await recordOf(B, A.userId);
      expect(held?.state).toBe("requested_in");
      expect(held?.tier_check).toBe("pending");
      expect(conversationRow(B, conv)).toBeUndefined();
      // MUTATION: said as a failed read — the build's fact under the requester's name.
      expect(logger.warn).toHaveBeenCalledWith("dm_request.tier_key_not_pinned", { held: 1 });
      expect(logger.warn).not.toHaveBeenCalledWith(
        "dm_request.tier_read_failed",
        expect.anything(),
      );
    },
  );

  it("a request answered while its certificate is read is not judged again", async () => {
    await askThroughIntro();
    // B asks A itself while the pass reads A's door: consent, the hidden request is accepted and
    // the check ends with it.
    const read = async (): Promise<DoorProfileReading> => {
      await requestDm(
        { peerUserId: A.userId, door: { via: "intro", door: introOf(A), peerTier: "FREE" } },
        B.deps,
      );
      return answering("FREE", certOf(A.userId, "FREE"))();
    };
    // MUTATION (the record not read again in the verdict's transaction): the refusal closes the
    //   friendship just made.
    const r = await judgeRequestTiers(judgeOn(read));
    expect(r).toMatchObject({ refused: 0, allowed: 0 });
    const held = await recordOf(B, A.userId);
    expect(held?.state).toBe("active");
    // MUTATION (`tier_check` carried by `acceptWithin`): an active contact read as hidden.
    expect(held?.tier_check).toBeUndefined();
  });
});

describe("a friend QR is exempt: consent in person", () => {
  it("a Free scanner of a Premium's code is a friend at once, judged by nobody", async () => {
    const premium = B;
    premium.contactTier.own = "PREMIUM";
    const qr = await premium.doors.mintQrDoor();
    const { conversationId } = await requestByFriendQr(
      {
        userId: premium.userId,
        deviceId: premium.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    // Delivered through the QR door (`doorKind: "qr"`, the helper's scheduler).
    await deliver(A, premium);
    // MUTATION (`e.doorKind === "qr"` not exempt): the scan waits hidden for a certificate.
    const held = await recordOf(premium, A.userId);
    expect(held?.state).toBe("active");
    expect(held?.tier_check).toBeUndefined();
    expect(conversationRow(premium, conversationId)?.status).toBe("ACTIVE");
  });

  it("a code another device of ours showed: the QR door's word alone exempts it", async () => {
    B.contactTier.own = "VIP";
    const door = introOf(A);
    const e: OpenedControlFields = {
      type: "dm.request",
      eventId: "e1",
      body: {
        to_user_id: B.userId,
        conversation_id: "conv-qr",
        generation: 1,
        created_at: new Date(B.clock.now).toISOString(),
        reply_door: { door_id: door.door_id, token: door.token, expires_min: door.expires_min },
        // A sibling's code: this device holds no such secret, and the sibling accepts.
        friend_secret: "a-sibling-s-secret",
      },
      sender: { userId: A.userId, deviceId: A.deviceId },
      depositedMin: Math.floor(B.clock.now / 60_000),
      mailboxSeq: 1,
      depositKind: 5,
      doorKind: "qr",
    };
    // MUTATION (`e.doorKind === "qr"` not exempt): hidden here while the sibling accepts.
    expect(
      await B.db.runInTransaction(tx => applyIncomingRequest(e, tx as never, B.deps as never)),
    ).toBe("requested-in");
    expect(conversationRow(B, "conv-qr")?.status).toBe("PENDING_ACCEPTANCE");
    expect((await recordOf(B, A.userId))?.tier_check).toBeUndefined();
  });
});

describe("the record across this account's devices", () => {
  const relation = (over: Partial<ContactBody>): ContactBody =>
    ({
      conversation_id: "conv-1",
      generation: 1,
      state: "requested_in",
      state_at: 1_000,
      doors_from_peer: [],
      doors_to_peer: [],
      exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
      ...over,
    }) as ContactBody;
  const merged = (a: ContactBody, b: ContactBody) =>
    mergeRecord(
      { kind: "contact", key: "peer", setAt: 1, body: a as never },
      { kind: "contact", key: "peer", setAt: 2, body: b as never },
      { nowMs: 0, ownDeviceId: "d" },
    ).body as ContactBody;

  it("a sibling's judgement wins over a copy still pending, either way round", () => {
    const pending = relation({ tier_check: "pending" });
    const judged = relation({ state_at: 900 });
    // MUTATION (the state winner's kept): a sibling's older copy hides a request already allowed.
    expect(merged(pending, judged).tier_check).toBeUndefined();
    expect(merged(judged, pending).tier_check).toBeUndefined();
    expect(merged(pending, pending).tier_check).toBe("pending");
    // Another request is another relation: its own check stands.
    expect(
      merged(relation({ tier_check: "pending", generation: 2, conversation_id: "conv-2" }), judged)
        .tier_check,
    ).toBe("pending");
  });

  it("a sibling lays no conversation for a request still hidden", async () => {
    await B.db.runInTransaction(tx =>
      layDmFromRecord(tx as never, {
        selfUserId: B.userId,
        peerUserId: A.userId,
        contact: relation({ tier_check: "pending" }),
      }),
    );
    // MUTATION (laid): a sibling shows the request the rule has not judged.
    expect(conversationRow(B, "conv-1")).toBeUndefined();
    await B.db.runInTransaction(tx =>
      layDmFromRecord(tx as never, {
        selfUserId: B.userId,
        peerUserId: A.userId,
        contact: relation({}),
      }),
    );
    expect(conversationRow(B, "conv-1")?.status).toBe("PENDING_ACCEPTANCE");
  });
});
