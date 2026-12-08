/**
 * Profile mail is queued on the account plane only to the people it is owed to.
 *
 * The phone asked a much wider question than the server: "do I hold ANY participant row of that
 * account in ANY public group". So mail was queued, sealed and sent, and refused, to the members
 * of a group this account had left, to an invitee whose invitation ended, to a requester whose
 * request was declined — and each refused row waited at its floor for days, riding the account's
 * lane. One asker (`profileMailCarried`, planeOf.ts) now answers for profile mail alone: at its
 * enqueue, before a want reads the owner's devices, and again when its row is taken to be sent.
 * The relation decider itself is untouched: the public-group key hand-over, retry requests and
 * session confirms still ask it.
 *
 * Real SQLite throughout; the server's own statement (`KeyAccess`) is run on the same rows.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAIL_KIND_PROFILE_GRANT, MAIL_KIND_PROFILE_WANT } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { bindPlaneOf, profileMailCarried, relationOf } from "@/infrastructure/delivery/planeOf";
import {
  enqueueProfileMail,
  mailPayload,
  PROFILE_MAIL_OP,
  type ProfileMailQueue,
} from "@/infrastructure/profile/profileMail";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { Tx } from "@/infrastructure/db";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { serverSchemaSql } from "../helpers/serverSchema";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => {
  runRngHealthCheck();
});

const ROOT = join(__dirname, "..", "..");
const [ACCESS] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "key-access-ops.json"), "utf8"),
) as Array<{ kind: "query"; sql: string }>;

type Status = "ACCEPTED" | "PENDING" | "DECLINED";
interface Row {
  user: string;
  status: Status;
  left?: boolean;
  role?: "OWNER" | "ADMIN" | "MEMBER";
  requestedBy?: string;
  everMember?: 0 | 1;
}

/**
 * One case: the rows of one public group, who sends to whom, what the phone answers, and — when
 * the server would carry the mail and the phone does not — why no mail is owed.
 */
interface Case {
  name: string;
  rows: Row[];
  from: string;
  to: string;
  /** This account's own pending request named these admins (`profile_join_admins`). */
  askedAdmins?: string[];
  carried: boolean;
  serverOnly?: string;
}

const CASES: Case[] = [
  {
    name: "member to member",
    rows: [
      { user: "me", status: "ACCEPTED" },
      { user: "you", status: "ACCEPTED" },
    ],
    from: "me",
    to: "you",
    carried: true,
  },
  {
    name: "member to a member who left",
    rows: [
      { user: "me", status: "ACCEPTED" },
      { user: "you", status: "ACCEPTED", left: true, everMember: 1 },
    ],
    from: "me",
    to: "you",
    carried: false,
    serverOnly:
      "profile keys go to current co-members alone: a holder that left is rotated out, and its phone refuses a want",
  },
  {
    name: "this account left the group",
    rows: [
      { user: "me", status: "ACCEPTED", left: true, everMember: 1 },
      { user: "you", status: "ACCEPTED" },
    ],
    from: "me",
    to: "you",
    carried: false,
  },
  {
    name: "this account is a pending invitee",
    rows: [
      { user: "me", status: "PENDING", requestedBy: "owner" },
      { user: "you", status: "ACCEPTED" },
    ],
    from: "me",
    to: "you",
    carried: false,
  },
  {
    name: "member to a pending invitee",
    rows: [
      { user: "me", status: "ACCEPTED" },
      { user: "you", status: "PENDING", requestedBy: "owner" },
    ],
    from: "me",
    to: "you",
    carried: false,
    serverOnly: "an invitee is in nobody's audience until it accepts: it is granted nothing",
  },
  {
    name: "an invitation that ended, never a member",
    rows: [
      { user: "me", status: "ACCEPTED" },
      { user: "you", status: "DECLINED", requestedBy: "owner" },
    ],
    from: "me",
    to: "you",
    carried: false,
  },
  {
    name: "an invitation that ended, once a member",
    rows: [
      { user: "me", status: "ACCEPTED" },
      { user: "you", status: "DECLINED", requestedBy: "owner", everMember: 1 },
    ],
    from: "me",
    to: "you",
    carried: false,
    serverOnly: "a former member is owed nothing, as one who left",
  },
  {
    name: "an admin to an open join request",
    rows: [
      { user: "me", status: "ACCEPTED", role: "ADMIN" },
      { user: "you", status: "PENDING", requestedBy: "you" },
    ],
    from: "me",
    to: "you",
    carried: true,
  },
  {
    name: "a plain member to an open join request",
    rows: [
      { user: "me", status: "ACCEPTED" },
      { user: "you", status: "PENDING", requestedBy: "you" },
    ],
    from: "me",
    to: "you",
    carried: false,
  },
  {
    name: "an admin to a declined request, never a member",
    rows: [
      { user: "me", status: "ACCEPTED", role: "ADMIN" },
      { user: "you", status: "DECLINED", requestedBy: "you" },
    ],
    from: "me",
    to: "you",
    carried: false,
  },
  {
    name: "this account's own pending request to an admin it asked",
    rows: [
      { user: "me", status: "PENDING", requestedBy: "me" },
      { user: "you", status: "ACCEPTED", role: "ADMIN" },
    ],
    from: "me",
    to: "you",
    askedAdmins: ["you"],
    carried: true,
  },
  {
    name: "this account's own pending request to a plain member",
    rows: [
      { user: "me", status: "PENDING", requestedBy: "me" },
      { user: "you", status: "ACCEPTED" },
    ],
    from: "me",
    to: "you",
    askedAdmins: [],
    carried: false,
  },
];

describe("the phone's rule beside the server's, over the same rows", () => {
  let f: LocalDbFixture;
  let server: DatabaseSync;
  let unbind: () => void;

  afterEach(async () => {
    unbind?.();
    server?.close();
    await f?.close();
  });

  async function lay(c: Case): Promise<void> {
    f = await makeLocalDb();
    server = new DatabaseSync(":memory:");
    server.exec(serverSchemaSql());
    unbind = bindPlaneOf({ selfUserId: c.from, db: f.db, closing: () => false });
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('pub', 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
      )
      .run();
    server
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('pub', 'GROUP', 'owner', 't', 't')`,
      )
      .run();
    for (const r of c.rows) {
      const args = [
        `pub:${r.user}`,
        r.user,
        r.role ?? "MEMBER",
        r.status,
        r.left ? "t" : null,
        r.requestedBy ?? null,
      ];
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, requested_by)
           VALUES (?, 'pub', ?, ?, ?, 't', ?, ?)`,
        )
        .run(...args);
      server
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, requested_by, ever_member)
           VALUES (?, 'pub', ?, ?, ?, 't', ?, ?, ?)`,
        )
        .run(...args, r.everMember ?? (r.status === "ACCEPTED" ? 1 : 0));
    }
    for (const admin of c.askedAdmins ?? []) {
      f.raw
        .prepare(
          `INSERT INTO profile_join_admins (conversation_id, admin_user_id) VALUES ('pub', ?)`,
        )
        .run(admin);
    }
  }

  it.each(CASES.map(c => [c.name, c] as const))("%s", async (_name, c) => {
    await lay(c);
    const local = await profileMailCarried(c.to);
    const serverCarries = server.prepare(ACCESS.sql).all(c.from, c.to, 0).length > 0;
    // MUTATION: my-row term dropped — "this account left the group" answers carried.
    // MUTATION: the admin term dropped — "an admin to an open join request" answers not carried.
    expect({ case: c.name, local }).toEqual({ case: c.name, local: c.carried });
    // The phone never holds back what is owed: carried here means carried by the server.
    if (local)
      expect({ case: c.name, serverCarries }).toEqual({ case: c.name, serverCarries: true });
    // A pair the server carries and the phone does not names why no mail is owed to it.
    if (serverCarries && !local) {
      expect({ case: c.name, why: (c.serverOnly ?? "").length > 0 }).toEqual({
        case: c.name,
        why: true,
      });
    }
  });

  it("a group deleted here carries nothing", async () => {
    await lay(CASES[0]);
    f.raw.prepare(`UPDATE conversations SET deleted_at = 't' WHERE conversation_id = 'pub'`).run();
    expect(await profileMailCarried("you")).toBe(false);
  });
});

describe("the relation decider is untouched", () => {
  let f: LocalDbFixture;
  let unbind: () => void;
  beforeEach(async () => {
    f = await makeLocalDb();
    unbind = bindPlaneOf({ selfUserId: "me", db: f.db, closing: () => false });
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('pub', 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
      )
      .run();
    const row = f.raw.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, requested_by)
       VALUES (?, 'pub', ?, 'MEMBER', ?, 't', ?, ?)`,
    );
    row.run("pub:me", "me", "ACCEPTED", null, null);
    row.run("pub:invitee", "invitee", "PENDING", null, "owner");
    row.run("pub:gone", "gone", "ACCEPTED", "t", null);
  });
  afterEach(async () => {
    unbind();
    await f.close();
  });

  it("the key hand-over still answers account for an invitee and a member who left", async () => {
    // The hand-over, retry requests and session confirms ask `relationOf`: a `none` there
    // leaves a member unable to read the group.
    // MUTATION: the rule placed in `decide("send")` — both answer `none`.
    expect(await relationOf("invitee")).toBe("account");
    expect(await relationOf("gone")).toBe("account");
    // Profile mail alone asks the narrower question.
    expect(await profileMailCarried("invitee")).toBe(false);
    expect(await profileMailCarried("gone")).toBe(false);
  });
});

describe("at its enqueue", () => {
  it("mail not owed on the account plane is not queued, and its record is forgotten", async () => {
    const f = await makeLocalDb();
    try {
      const queued: string[] = [];
      const forgotten: string[] = [];
      let carried = false;
      const queue = {
        outbox: {
          async enqueue(_tx: Tx, op: OutboxOpInput) {
            queued.push(op.op);
            return { outbox_id: `ob-${queued.length}` };
          },
          waitingDmControlTo: async () => null,
          replacePendingPayload: async () => false,
          waitingDmControlByKeyPrefix: async () => null,
          replacePendingPayloadAndKey: async () => false,
        },
        relationOf: async () => "account" as const,
        wantRelationOf: async () => "account" as const,
        profileMailCarried: async () => carried,
        ownSeal: { seal: async () => "sealed" },
        readsIn: () => ({ isIncognito: async () => false }) as never,
        forgetGrant: async () => void forgotten.push("grant"),
      } as ProfileMailQueue;
      const grantTo = () =>
        f.db.runInTransaction(tx =>
          enqueueProfileMail(
            tx,
            queue,
            {
              recipientUserId: "gone",
              recipientDeviceId: "dev-gone",
              intent: { kind: MAIL_KIND_PROFILE_GRANT, epoch: 3, tier: 1, recordedAt: "t" },
            },
            `grant-${forgotten.length}-${queued.length}`,
          ),
        );
      // MUTATION: not asked at enqueue — the grant is queued to be sealed and refused.
      expect(await grantTo()).toBeNull();
      expect(queued).toEqual([]);
      expect(forgotten).toEqual(["grant"]);
      carried = true;
      expect(await grantTo()).not.toBeNull();
      expect(queued).toEqual([PROFILE_MAIL_OP]);
    } finally {
      await f.close();
    }
  });
});

describe("a want not queued because the relation had not begun", () => {
  let h: Harness;
  let carried = false;
  beforeEach(async () => {
    carried = false;
    h = await makeHarness({ profileMailCarried: async () => carried });
    conversation(h, "pub", "GROUP", "owner", { isPublic: true, cryptoModel: "archive" });
    member(h, "pub", SELF);
    member(h, "pub", "gus");
    h.setDevices("gus", ["dev-gus"]);
  });
  afterEach(async () => {
    await h.db.close();
  });

  const keyMissing = async () => {
    h.dist.onKeyMissing({
      ownerUserId: "gus",
      tier: PROFILE_TIER_CARD,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
  };
  const wants = () =>
    h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_WANT && m.recipientUserId === "gus");

  it("reads no roster, records nothing, and is asked at once when the relation begins", async () => {
    const reads = h.devicesAsked.count;
    await keyMissing();
    expect(wants()).toEqual([]);
    // Asked before the owner's devices are read: no read the server would refuse.
    // MUTATION: asked after the read — the roster read is made for a want that is not queued.
    expect(h.devicesAsked.count).toBe(reads);
    // MUTATION: the record kept when nothing was queued — the relation's first ask is held
    //   back an hour ("asked-within-the-hour").
    expect(await h.keys.wantedOutAt("gus", PROFILE_TIER_CARD, 0)).toBeNull();
    // The relation begins: its participant row says `PROFILE_WANTED`, the read finds the key
    // missing again, and the want goes.
    carried = true;
    await keyMissing();
    expect(wants()).toHaveLength(1);
  });

  it("the composition root asks the read again when a relation begins", () => {
    const source = readFileSync(join(ROOT, "src/infrastructure/CompositionRoot.ts"), "utf8");
    expect(source).toContain("emitter.on(PROFILE_WANTED, () => profileSync.requestBare())");
    expect(source).toMatch(/wantRelationOf,\s*profileMailCarried,\s*ownSeal:/);
    expect(source).toContain("profileMailCarried: userId => profileMailCarried(userId),");
  });
});

describe("a row taken to be sent whose relation has ended", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  let flusher: OutboxFlusher | null = null;
  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, "me");
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });

  const grant = (sealed: boolean) => ({
    ...mailPayload({
      mailId: "grant-1",
      recipientUserId: "gone",
      recipientDeviceId: "dev-gone",
      intent: {
        kind: MAIL_KIND_PROFILE_GRANT,
        epoch: 3,
        tier: 1,
        recordedAt: "2026-11-05T10:00:00.000Z",
      },
    }),
    ...(sealed ? { envelope: "AgkJ" } : {}),
  });

  async function run(payload: Record<string, unknown>, attempts: number) {
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, { op: PROFILE_MAIL_OP, idempotency_key: "g-1", payload }),
    );
    f.raw.prepare(`UPDATE outbox SET attempts = ? WHERE outbox_id = ?`).run(attempts, outbox_id);
    const calls: string[] = [];
    const forgotten: string[] = [];
    let closed!: () => void;
    const done = new Promise<void>(r => (closed = r));
    const made = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...made.deps,
        outbox,
        db: f.db,
        rpc: {
          ...made.deps.rpc,
          invoke: async (op: string) => {
            calls.push(op);
            return {};
          },
        },
        profileMailCarried: async () => false,
        prepareProfileMail: async () => {
          calls.push("seal");
          return { kind: "moot", reason: "device-gone" };
        },
        forgetProfileGrant: async () => void forgotten.push("grant"),
        profileMailRefused: async () => undefined,
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    const { logger } = jest.requireMock("@/infrastructure/logger") as {
      logger: { info: jest.Mock };
    };
    logger.info.mockImplementation((event: string) => {
      if (event === "outbox.profile_mail_moot") closed();
    });
    await flusher.start();
    // Waited for the fact (the row closed), never for a clock.
    await done;
    const left = f.raw.prepare(`SELECT 1 FROM outbox WHERE outbox_id = ?`).get(outbox_id);
    return { calls, forgotten, left };
  }

  it("makes no call and no seal, and closes as moot", async () => {
    const r = await run(grant(false), 0);
    // MUTATION: not asked when taken — the grant is sealed and sent, and refused.
    expect(r.calls).toEqual([]);
    expect(r.left).toBeUndefined();
    // Never sent: its record goes with the row.
    expect(r.forgotten).toEqual(["grant"]);
  });

  it("a sealed row already tried keeps its grant record", async () => {
    const r = await run(grant(true), 1);
    expect(r.calls).toEqual([]);
    expect(r.left).toBeUndefined();
    // Sent once, its answer lost: the server may have taken it, and the record is what
    // rotates that holder out.
    expect(r.forgotten).toEqual([]);
  });
});
