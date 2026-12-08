/**
 * No `profile.want` goes to an account this device knows only as the author of messages it
 * holds in a public group (a member who left or was banned before this device was set up from
 * the server's snapshot).
 *
 * Their messages open: the decider reads their roster and keys on the account plane on that
 * ground (`readRelationOf`). But a want is SENT, and its owner would refuse it (the asker is not
 * in its audience): it would only tell a former member that this account asked. So a want goes
 * by `wantRelationOf`, the read's answer without the author term, and here it is queued nowhere.
 * A want to a co-member whose participant row is held goes as before.
 *
 * Held over real SQLite with the real deciders (`planeOf.ts`): the enqueue itself, and the real
 * ProfileDistribution's want path (`profileDistributionHarness`), wired as CompositionRoot does.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MAIL_KIND_PROFILE_WANT } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  bindPlaneOf,
  profileMailCarried,
  readRelationOf,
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
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { testOwnSeal } from "../helpers/w1Party";

const FORMER = "former";
const GUS = "gus";
const GROUP = "pub";
const ROOT = new Uint8Array(32).fill(7);

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
});

/** A message filed under `sender` in `conversationId`, as the snapshot or a sync stores it. */
const authoredIn = (raw: LocalDbFixture["raw"], conversationId: string, sender: string) =>
  raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at)
       VALUES (?, ?, ?, 'sealed', 'TEXT', 4, 't')`,
    )
    .run(`${conversationId}:${sender}`, conversationId, sender);

describe("enqueueProfileMail: a want, with the real deciders", () => {
  const ME = "me";
  let f: LocalDbFixture;
  let unbind: () => void;

  beforeEach(async () => {
    f = await makeLocalDb();
    unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
      )
      .run(GROUP);
    const participant = f.raw.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't')`,
    );
    participant.run(`${GROUP}:${ME}`, GROUP, ME);
    participant.run(`${GROUP}:${GUS}`, GROUP, GUS);
    // The former member: their messages are here, their participant row is not.
    authoredIn(f.raw, GROUP, FORMER);
    authoredIn(f.raw, GROUP, GUS);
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

  const wantTo = (q: ProfileMailQueue, userId: string) =>
    f.db.runInTransaction(tx =>
      enqueueProfileMail(
        tx,
        q,
        {
          recipientUserId: userId,
          recipientDeviceId: `dev-${userId}`,
          intent: {
            kind: MAIL_KIND_PROFILE_WANT,
            ownerUserId: userId,
            tier: PROFILE_TIER_CARD,
            epochHeld: 0,
          },
        },
        `want-${userId}`,
      ),
    );

  it("a former member known only from their messages is read, and sent no want", async () => {
    // Their messages open: the roster read keeps the author term.
    expect(await readRelationOf(FORMER)).toBe("account");
    const { queue: q, queued } = queue();
    // MUTATION: the queue's want routed through `readRelationOf` — the want is device mail to a
    //   former member, who refuses it and learns that this account asked.
    expect(await wantTo(q, FORMER)).toBeNull();
    expect(queued).toEqual([]);
  });

  it("a co-member whose participant row is held is sent a want as device mail, as before", async () => {
    const { queue: q, queued } = queue();
    expect(await wantTo(q, GUS)).not.toBeNull();
    expect(queued.map(op => op.op)).toEqual([PROFILE_MAIL_OP]);
  });
});

describe("the want path of ProfileDistribution, with the real deciders", () => {
  let h: Harness;
  let unbind: () => void;

  beforeEach(async () => {
    h = await makeHarness({ relationOf, wantRelationOf });
    unbind = bindPlaneOf({ selfUserId: SELF, db: h.db, closing: () => false });
    conversation(h, GROUP, "GROUP", "owner", { isPublic: true, cryptoModel: "archive" });
    member(h, GROUP, SELF);
    member(h, GROUP, GUS);
    authoredIn(h.db.raw, GROUP, FORMER);
    h.setDevices(FORMER, ["dev-former"]);
    h.setDevices(GUS, ["dev-gus"]);
  });
  afterEach(async () => {
    unbind();
    await h.db.close();
  });

  const keyMissing = async (ownerUserId: string) => {
    h.dist.onKeyMissing({
      ownerUserId,
      tier: PROFILE_TIER_CARD,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
  };
  const wantsTo = (userId: string) =>
    h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_WANT && m.recipientUserId === userId);

  it("a key missing for a former member's card queues nothing, and leaves no record", async () => {
    await keyMissing(FORMER);
    // MUTATION: the mail's want routed through `readRelationOf` — a want to the former
    //   member's device sits in the outbox.
    expect(wantsTo(FORMER)).toEqual([]);
    expect(h.mail()).toEqual([]);
    // An ask no row was queued for was never made: nothing holds the next one back.
    expect(await h.keys.wantedOutAt(FORMER, PROFILE_TIER_CARD, 0)).toBeNull();
  });

  it("a key missing for a public-group co-member's card still asks their device", async () => {
    await keyMissing(GUS);
    expect(wantsTo(GUS)).toHaveLength(1);
  });
});

describe("the composition root", () => {
  it("routes the profile mail's wants through wantRelationOf, never readRelationOf", () => {
    const { readFileSync } = jest.requireActual<typeof import("fs")>("fs");
    const { join } = jest.requireActual<typeof import("path")>("path");
    const source = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    // MUTATION: `readRelationOf` wired as the queue's want decider — every former member whose
    //   messages this device holds is sent a want.
    expect(source).toMatch(
      /mail: \{\s*outbox: outboxRepo,\s*relationOf,\s*(?:\/\/[^\n]*\n\s*)*wantRelationOf,\s*profileMailCarried,\s*ownSeal: ownSealOf\(directCrypto\),/,
    );
  });
});
