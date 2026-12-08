/**
 * A public group's co-member whom this account asked to be friends with, unanswered
 * (`requested_out`), is READ as the group's member it is.
 *
 * The request holds only the door it went through (an intro or QR door, minted for handshakes
 * alone), never one a read may go through. Read on the delivery plane, its profile read found "no
 * open door", its `profile.want` waited for a door, and its name stayed "Group member" for good.
 * `readRelationOf` answers `account` for the reads, `wantRelationOf` for the want; every other mail (an unasked
 * grant, a notice) still goes by `relationOf` on the delivery plane, or the server would learn
 * that this account asked that one to be friends.
 *
 * Held over real SQLite with the real deciders (`planeOf.ts`), and through the real
 * ProfileDistribution's want path (`profileDistributionHarness`).
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MAIL_KIND_PROFILE_GRANT, MAIL_KIND_PROFILE_WANT } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  bindPlaneOf,
  profileMailCarried,
  relationOf,
  wantRelationOf,
} from "@/infrastructure/delivery/planeOf";
import {
  enqueueProfileMail,
  PROFILE_MAIL_OP,
  type ProfileMailQueue,
} from "@/infrastructure/profile/profileMail";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { Tx } from "@/infrastructure/db";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeHarness } from "../helpers/profileDistributionHarness";
import { testOwnSeal } from "../helpers/w1Party";

const ME = "me";
const DANA = "dana";
const ROOT = new Uint8Array(32).fill(7);

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("profile mail to a requested co-member, with the real deciders", () => {
  let f: LocalDbFixture;
  let unbind: () => void;

  beforeEach(async () => {
    f = await makeLocalDb();
    unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('g1', 'GROUP', 'ACTIVE', 'me', 't', 't', 'archive')`,
      )
      .run();
    const participant = f.raw.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
       VALUES (?, 'g1', ?, 'MEMBER', 'ACCEPTED', 't')`,
    );
    participant.run("g1:me", ME);
    participant.run("g1:dana", DANA);
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES (?, 'dm-dana', 1, 'requested_out', 0)`,
      )
      .run(DANA);
  });
  afterEach(async () => {
    unbind();
    await f.close();
  });

  function queue(): { queue: ProfileMailQueue; queued: OutboxOpInput[] } {
    const queued: OutboxOpInput[] = [];
    return {
      queued,
      queue: {
        outbox: {
          async enqueue(_tx: Tx, op: OutboxOpInput) {
            queued.push(op);
            return { outbox_id: `ob-${queued.length}` };
          },
          waitingDmControlTo: async () => null,
          replacePendingPayload: async () => false,
          waitingDmControlByKeyPrefix: async () => null,
          replacePendingPayloadAndKey: async () => false,
        },
        relationOf,
        wantRelationOf,
        profileMailCarried,
        ownSeal: testOwnSeal,
        readsIn: () => ({
          selfUserId: ME,
          selfDeviceId: async () => "dev-me",
          ownKey: async () => ({ userId: ME, epoch: 3, root: ROOT, version: 5, dirty: false }),
          audienceOf: async userId =>
            ({
              userId,
              tier: PROFILE_TIER_FULL,
              acceptedDirect: true,
              askedByOwner: true,
            }) as never,
          pairCode: async () => ({ code: "ABCDEF", seq: 4 }),
          isIncognito: async () => false,
        }),
        forgetGrant: async () => undefined,
      },
    };
  }

  it("a want goes as device mail, as it would to a co-member with no contact record", async () => {
    const { queue: q, queued } = queue();
    await f.db.runInTransaction(tx =>
      enqueueProfileMail(
        tx,
        q,
        {
          recipientUserId: DANA,
          recipientDeviceId: "dev-dana",
          intent: {
            kind: MAIL_KIND_PROFILE_WANT,
            ownerUserId: DANA,
            tier: PROFILE_TIER_CARD,
            epochHeld: 0,
          },
        },
        "want-1",
      ),
    );
    // MUTATION: the want asked of `relationOf` in profileMail.ts — it goes as a deposit through a
    //   door the request never had, and the profile stays unread.
    expect(queued.map(op => op.op)).toEqual([PROFILE_MAIL_OP]);
  });

  it("a grant nobody asked for is never device mail: the server would learn of the request", async () => {
    const { queue: q, queued } = queue();
    await f.db.runInTransaction(tx =>
      enqueueProfileMail(
        tx,
        q,
        {
          recipientUserId: DANA,
          recipientDeviceId: "dev-dana",
          intent: {
            kind: MAIL_KIND_PROFILE_GRANT,
            epoch: 3,
            tier: PROFILE_TIER_FULL,
            recordedAt: "t",
          },
        },
        "grant-1",
      ),
    );
    // MUTATION: every kind asked of `wantRelationOf` — the grant goes on the account plane.
    expect(queued.map(op => op.op)).not.toContain(PROFILE_MAIL_OP);
    expect(queued).toHaveLength(1);
  });
});

describe("the want path of ProfileDistribution", () => {
  it("a requested co-member with no door is asked by device mail, never left waiting for a door", async () => {
    const h = await makeHarness();
    try {
      h.setDevices(DANA, ["dev-dana"]);
      // As the deciders answer for her: sent to by delivery, read on the account plane.
      h.relations.set(DANA, "delivery");
      h.wantRelations.set(DANA, "account");
      // The delivery plane holds no door it would deposit a want through.
      h.noDepositDoor.add(DANA);
      h.dist.onKeyMissing({
        ownerUserId: DANA,
        tier: PROFILE_TIER_CARD,
        heldEpoch: 0,
        reason: "grant-missing",
      });
      await h.settle();
      // MUTATION: `doorFor` asking `relationOf` for the want — it waits "no-door" for good.
      expect(
        h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_WANT && m.recipientUserId === DANA),
      ).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });
});

describe("the profile signer is read where the profile was read", () => {
  it("the composition root asks readRelationOf for a signer's key, never relationOf", () => {
    // A requested co-member's profile was read on the account plane and then refused
    // `profile-signer-unknown`: the signer's key was asked through an asking door that is
    // never readable. One decider for every read of a person's keys.
    const { readFileSync } = jest.requireActual<typeof import("fs")>("fs");
    const { join } = jest.requireActual<typeof import("path")>("path");
    const source = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const start = source.indexOf("const profileSignerKey: SignerKeyResolver");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("const profileSync = new ProfileSync", start));
    expect(body).toMatch(/await readRelationOf\(userId\)/);
    expect(body).not.toMatch(/await relationOf\(userId\)/);
  });
});
