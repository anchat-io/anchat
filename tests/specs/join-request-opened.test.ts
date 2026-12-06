/**
 * The admin's side: a join request applied starts what deciding on it needs.
 *
 * `join-request.created` on the group's admins' topic lays the requester's row. After that commit
 * the device says `JOIN_REQUEST_OPENED` with who asked, and the app:
 *   - reads the requester's roster now, ahead of the card it is sending, and judges again any of
 *     its mail that arrived before the request and waited for a relation
 *     (`SenderTrustRefresher.relationArrived`);
 *   - lets go of a want this account sent the requester under an earlier relation, which held the
 *     next one back for an hour, and reads its profile in full, so a missing key is asked for now
 *     (`ProfileDistribution.requestsNowAdministered`). That want is the fallback for a card that
 *     does not come by itself; it is not delayed.
 */
jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as fs from "node:fs";
import * as path from "node:path";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import {
  JOIN_REQUEST_OPENED,
  applyJoinRequestRow,
} from "@/infrastructure/sync/applyHandlers/joinRequests";
import { JoinRequestsOpened } from "@/infrastructure/sync/joinRequestsOpened";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

const GROUP = "pub";
const ASKER = "asker";
const T = "2026-12-03T10:00:00.000Z";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

let h: Harness;
let participants: ConversationParticipantRepository;
beforeEach(async () => {
  h = await makeHarness();
  participants = new ConversationParticipantRepository(h.db as never);
  conversation(h, GROUP, "GROUP", SELF, { isPublic: true, cryptoModel: "archive" });
  member(h, GROUP, SELF);
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET role = 'OWNER', server_seq = 1 WHERE user_id = ?`,
    )
    .run(SELF);
  h.setDevices(ASKER, ["asker-1"]);
});
afterEach(() => h.db.close());

const row = (seq: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  participant_id: `${GROUP}:${ASKER}`,
  conversation_id: GROUP,
  user_id: ASKER,
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: T,
  left_at: null,
  invited_by: null,
  requested_by: ASKER,
  server_seq: seq,
  ...over,
});
const apply = (type: string, data: Record<string, unknown>, adminsSeq: number) =>
  h.db.runInTransaction(tx =>
    applyJoinRequestRow({ participantRepo: participants }, type)(data, tx, {
      topic: `group/${GROUP}/admins`,
      seq: adminsSeq,
      type,
    } as never),
  );
const opened = () => h.db.emitted.filter(e => e.topic === JOIN_REQUEST_OPENED);

describe("a request applied says so, with who asked", () => {
  it("an open request: once, after its commit", async () => {
    await apply("join-request.created", row(5), 1);
    expect(opened().map(e => e.payload)).toEqual([{ conversationId: GROUP, userId: ASKER }]);
  });

  it("a replayed request this device already holds closed says nothing", async () => {
    await apply("join-request.closed", row(6, { left_at: T }), 2);
    await apply("join-request.created", row(5), 1);
    // MUTATION: said for every created event — a closed request's asker is read ahead.
    expect(opened()).toEqual([]);
  });

  it("a request rejected or closed says nothing", async () => {
    await apply("join-request.rejected", row(5, { acceptance_status: "DECLINED", left_at: T }), 1);
    await apply("join-request.closed", row(6, { left_at: T }), 2);
    expect(opened()).toEqual([]);
  });
});

describe("a want sent under an earlier relation no longer holds the next one back", () => {
  const wantsTo = () =>
    h.mail().filter(m => m.kind === "profile.want" && m.recipientUserId === ASKER).length;
  const keyMissing = async () => {
    h.dist.onKeyMissing({
      ownerUserId: ASKER,
      tier: PROFILE_TIER_CARD,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
  };

  it("the request resets the pacing and reads the requester in full; the want goes at once", async () => {
    const w = wire({ administered: ids => h.dist.requestsNowAdministered(ids) });
    // A want sent minutes ago, under the relation of then (a member of another public group).
    await keyMissing();
    expect(wantsTo()).toBe(1);
    h.clock.ms += 5 * 60_000;
    await keyMissing();
    expect(wantsTo()).toBe(1);

    await apply("join-request.created", row(5), 1);
    await w.settle();
    // Read in full: the "have" hint dropped, so a key this device lacks shows as missing.
    expect(h.profileReads).toContainEqual({ ids: [ASKER], reason: "request-administered" });
    await keyMissing();
    // MUTATION: the pacing left standing — the asker is "User" for up to an hour.
    expect(wantsTo()).toBe(2);
    w.off();
  });
});

/**
 * The app's handler (`JoinRequestsOpened`) over this database, recording what it does: the reads
 * ahead and each call that resets wants.
 */
function wire(over: { administered?: (ids: readonly string[]) => void } = {}) {
  const readAhead: string[] = [];
  const administered: string[][] = [];
  const jobs: Promise<void>[] = [];
  const opened = new JoinRequestsOpened({
    selfUserId: SELF,
    db: h.db,
    readAhead: id => void readAhead.push(id),
    administered: ids => {
      administered.push([...ids]);
      over.administered?.(ids);
    },
    run: (_label, work, onFailure) => void jobs.push(work().catch(onFailure)),
    onFailure: err => {
      throw err;
    },
  });
  const off = h.db.emitter.on(JOIN_REQUEST_OPENED, payload => opened.opened(payload));
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
      await Promise.all(jobs.splice(0));
    }
    await h.settle();
  };
  return { readAhead, administered, off, settle };
}

describe("judged on what is committed, once per ask", () => {
  const OTHER = "other-asker";
  const otherRow = (seq: number, over: Record<string, unknown> = {}) =>
    row(seq, { participant_id: `${GROUP}:${OTHER}`, user_id: OTHER, requested_by: OTHER, ...over });

  it("a request created and closed in the same page is read ahead by nobody", async () => {
    const w = wire();
    // One catch-up page, one transaction: the request opens and closes before the commit.
    await h.db.runInTransaction(async tx => {
      const at = (type: string, data: Record<string, unknown>, seq: number) =>
        applyJoinRequestRow({ participantRepo: participants }, type)(data, tx, {
          topic: `group/${GROUP}/admins`,
          seq,
          type,
        } as never);
      await at("join-request.created", row(5), 1);
      await at("join-request.closed", row(6, { left_at: T }), 2);
    });
    await w.settle();
    // The apply did say it, as its own transaction saw the row...
    expect(opened()).toHaveLength(1);
    // ...and the committed row says otherwise.
    // MUTATION: not judged again on the commit — the closed request's asker is read ahead.
    expect(w.readAhead).toEqual([]);
    expect(w.administered).toEqual([]);
    w.off();
  });

  it("a page of requests is one reset of the wants", async () => {
    const w = wire();
    await h.db.runInTransaction(async tx => {
      for (const [type, data, seq] of [
        ["join-request.created", row(5), 1],
        ["join-request.created", otherRow(6), 2],
      ] as const) {
        await applyJoinRequestRow({ participantRepo: participants }, type)(data, tx, {
          topic: `group/${GROUP}/admins`,
          seq,
          type,
        } as never);
      }
    });
    await w.settle();
    expect(w.readAhead.sort()).toEqual([ASKER, OTHER].sort());
    // MUTATION: one call per request.
    expect(w.administered.map(ids => [...ids].sort())).toEqual([[ASKER, OTHER].sort()]);
    w.off();
  });

  it("the same ask replayed is handled once; a new ask is handled again", async () => {
    const w = wire();
    await apply("join-request.created", row(5), 1);
    await w.settle();
    // The same event read again (a page fetched twice).
    await apply("join-request.created", row(5), 1);
    await w.settle();
    // MUTATION: every event handled — a replay resets the wants again.
    expect(w.administered).toEqual([[ASKER]]);
    // Withdrawn and asked again: a new row seq, a new ask.
    await apply("join-request.closed", row(6, { left_at: T }), 2);
    await apply("join-request.created", row(7), 3);
    await w.settle();
    expect(w.administered).toEqual([[ASKER], [ASKER]]);
    expect(w.readAhead).toEqual([ASKER, ASKER]);
    w.off();
  });
});

describe("the app's own wiring", () => {
  const root = fs.readFileSync(
    path.join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
    "utf8",
  );

  it("a request opened reads the requester ahead and resets its pacing; its payload survives a batch", () => {
    expect(root).toContain(
      "emitter.on(JOIN_REQUEST_OPENED, payload => joinRequestsOpened.opened(payload))",
    );
    const made = root.slice(root.indexOf("new JoinRequestsOpened({"));
    const body = made.slice(0, made.indexOf("});"));
    // Never for this account's own request.
    expect(body).toContain("selfUserId: opts.currentUserId ?? null");
    expect(body).toContain("readAhead: userId => senderTrust.relationArrived(userId)");
    expect(body).toContain(
      "administered: userIds => profileDistribution.requestsNowAdministered(userIds)",
    );
    expect(root).toMatch(/\n\s*JOIN_REQUEST_OPENED,\s*\]\) \{\s*emitter\.declareCommand\(topic\)/);
  });

  it("a participant change asks again the senders that found no relation", () => {
    expect(root).toMatch(
      /emitter\.on\(PARTICIPANTS_CHANGED, \(\) =>\s*senderTrust\.relationsMayHaveChanged\(\),?\s*\)/,
    );
  });
});
