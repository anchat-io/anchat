/**
 * An account whose first profile publish never landed is published again, and what it asks for
 * waits behind that publish.
 *
 * Seen on phones: a join requester (and the member it became) drawn as having no profile on every
 * admin's device. The server held no profile row for the account: its first publish was queued at
 * signup on a device that no longer held it (a reinstall, a sign-in elsewhere), or was refused for
 * a photo, or ended with a lost root — and nothing ever queued it again. The request reached the
 * admins first, and nothing made them read the requester again once a profile did land.
 *
 * Real SQLite, the real outbox, key repository and flusher; the server is scripted.
 */
import { relationsBy } from "../helpers/profileFixture";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { PROFILE_FIELDS } from "@/core/use-cases/profile/profileContent";
import {
  queueProfilePublish,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import {
  ownPublishToFollow,
  reconcileOwnProfile,
} from "@/core/use-cases/profile/reconcileOwnProfile";
import { restoreRefusedProfile } from "@/core/use-cases/profile/restoreRefusedProfile";
import { writeJoinRequest } from "@/core/use-cases/groups/writeJoinRequest";
import {
  isDefinitiveJoinRejection,
  rollbackRejectedJoinRequest,
} from "@/core/use-cases/groups/rollbackRejectedJoinRequest";
import { restoreOwnProfileFields } from "@/infrastructure/profile/profileRows";
import {
  ProfileSync,
  publishCarriedFields,
  type ProfileSyncDeps,
} from "@/infrastructure/profile/ProfileSync";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";

const ME = "me";
const GROUP = "g1";

let db: LanedTestDb;
let outbox: OutboxRepository;
let keys: ProfileKeyRepository;
let flusher: OutboxFlusher | null = null;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
beforeEach(async () => {
  for (const m of ["info", "warn", "debug"] as const) {
    jest.spyOn(logger, m).mockImplementation(() => {});
  }
  db = await makeLanedTestDb();
  outbox = new OutboxRepository(db as never, ME);
  keys = new ProfileKeyRepository(db.db as never, fakeSealer);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await db.close();
  jest.restoreAllMocks();
});

const ownRow = (cols: { username?: string | null; profile_version?: number | null } = {}) =>
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, bio, profile_version, is_active, status, created_at, updated_at)
       VALUES (?, ?, 'Marta K', 'writes', ?, 1, 'OFFLINE', 't', 't')`,
    )
    .run(ME, cols.username === undefined ? "marta" : cols.username, cols.profile_version ?? null);

const giveRoot = (version = 0) =>
  db.runInTransaction(tx =>
    keys.saveOwn(
      { userId: ME, epoch: 1, root: new Uint8Array(32).fill(3), version, dirty: false },
      tx,
    ),
  );

const reconcile = () => db.runInTransaction(tx => reconcileOwnProfile(tx, ME, { outbox, keys }));

const publishes = () =>
  (
    db.raw
      .prepare(
        `SELECT outbox_id, status, terminal, payload FROM outbox WHERE op = 'profile.publish' ORDER BY rowid`,
      )
      .all() as Array<{ outbox_id: string; status: string; terminal: number; payload: string }>
  ).map(r => ({ ...r, p: readProfilePublishPayload(r.payload) }));

async function queuePublish(fields: Parameters<typeof queueProfilePublish>[0]["fields"]) {
  return (
    await db.runInTransaction(tx => queueProfilePublish({ userId: ME, fields }, { outbox }, tx))
  ).outbox_id;
}

describe("the own profile is queued again when the server holds none", () => {
  it("a root, a name, nothing recorded, nothing queued: one publish of every field, only over nothing, stamped with no time", async () => {
    ownRow();
    await giveRoot();
    const out = await reconcile();
    const [row] = publishes();
    expect(out).toEqual({ kind: "queued", outboxId: row.outbox_id });
    // MUTATION: not queued — the account stays without a profile on the server for good.
    expect(row.p).toMatchObject({
      user_id: ME,
      fields: [...PROFILE_FIELDS],
      if_unpublished: true,
      set_at: 0,
    });
  });

  it("NEVER A BLANK PROFILE: a row with no username queues nothing", async () => {
    ownRow({ username: null });
    await giveRoot();
    // MUTATION: the name not required — a restore that found nothing signs a blank profile.
    expect(await reconcile()).toEqual({ kind: "no-name" });
    expect(publishes()).toEqual([]);
  });

  it("a version this device recorded is a server that lost it: nothing is queued over it", async () => {
    ownRow();
    await giveRoot(3);
    // MUTATION: the recorded version not consulted — a server rollback is written over.
    expect(await reconcile()).toEqual({ kind: "recorded" });
    expect(publishes()).toEqual([]);
  });

  it("a publish on its way, or parked until the next boot, is THE publish: nothing more is queued", async () => {
    ownRow();
    await giveRoot();
    const first = await queuePublish(["display_name"]);
    // MUTATION: the pending publish not consulted — every own read queues one more.
    expect(await reconcile()).toEqual({ kind: "pending", outboxId: first });
    await outbox.markParked(first, "MAX_ATTEMPTS");
    expect(await reconcile()).toEqual({ kind: "pending", outboxId: first });
    expect(publishes()).toHaveLength(1);
    // Refused for good: it is not on its way, and a new one is queued.
    await outbox.markFailed(first, "CONFLICT: taken");
    expect((await reconcile()).kind).toBe("queued");
  });

  it("a first publish of this same row refused for good is not queued again until the row changes", async () => {
    ownRow();
    await giveRoot();
    const first = await reconcile();
    expect(first.kind).toBe("queued");
    await outbox.markFailed((first as { outboxId: string }).outboxId, "CONFLICT: taken");
    // MUTATION: the refusal not consulted — queued, refused and told on every foreground.
    expect(await reconcile()).toEqual({ kind: "refused-before" });
    expect(publishes().filter(r => r.status === "PENDING")).toEqual([]);
    db.raw.prepare(`UPDATE users SET display_name = 'Marta Again' WHERE user_id = ?`).run(ME);
    expect((await reconcile()).kind).toBe("queued");
  });

  it("no root on this device: nothing can be signed here", async () => {
    ownRow();
    expect(await reconcile()).toEqual({ kind: "no-root" });
    expect(publishes()).toEqual([]);
  });
});

describe("ProfileSync: the own read that answers not_published reconciles the own profile", () => {
  const sync = (over: Partial<ProfileSyncDeps>) => {
    const jobs: Promise<void>[] = [];
    const s = new ProfileSync({
      selfUserId: () => ME,
      acts: () => true,
      readRelationsOf: relationsBy(() => "account"),
      doorProfiles: { read: async () => ({ kind: "no-door" }) as never },
      rpc: {
        invoke: (async (_op: string, p: { user_ids: string[] }) => ({
          profiles: p.user_ids.map(id => ({ user_id: id, status: "not_published" })),
        })) as never,
      },
      db: db as never,
      keys,
      signerKey: async () => null,
      carriedFields: async () => [],
      queueKeyring: async () => undefined,
      run: (_l, work, onFailure) => {
        jobs.push(work().catch(onFailure));
      },
      isRunning: () => true,
      ...over,
    });
    return {
      s,
      settle: async () => {
        for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
      },
    };
  };

  it("with the root here: asked once, for the account itself only", async () => {
    ownRow();
    db.raw
      .prepare(
        `INSERT INTO users (user_id, is_active, status, created_at, updated_at) VALUES ('peer', 1, 'OFFLINE', 't', 't')`,
      )
      .run();
    await giveRoot();
    const asked: string[] = [];
    const missing: unknown[] = [];
    const { s, settle } = sync({
      onOwnNotPublished: async id => void asked.push(id),
      onKeyMissing: e => missing.push(e),
    });
    s.start();
    s.request([ME, "peer"], "profile-screen");
    await settle();
    // MUTATION: the hook not called — an account whose first publish never landed stays
    //   without a profile on the server.
    expect(asked).toEqual([ME]);
    expect(missing).toEqual([]);
  });

  it("without a root: the root is asked for, not a publish", async () => {
    ownRow();
    const asked: string[] = [];
    const missing: unknown[] = [];
    const { s, settle } = sync({
      onOwnNotPublished: async id => void asked.push(id),
      onKeyMissing: e => missing.push(e),
    });
    s.start();
    await settle();
    expect(asked).toEqual([]);
    expect(missing).toHaveLength(1);
  });

  it("the people on screen with no profile are asked for again, once per retry window", async () => {
    for (const id of ["bare", "held"]) {
      db.raw
        .prepare(
          `INSERT INTO users (user_id, profile_version, profile_state, is_active, status, created_at, updated_at)
           VALUES (?, ?, ?, 1, 'OFFLINE', 't', 't')`,
        )
        .run(id, id === "held" ? 4 : null, id === "held" ? null : "profile-not-published");
    }
    const fetched: string[][] = [];
    let t = 1_000_000;
    const { s, settle } = sync({
      now: () => t,
      rpc: {
        invoke: (async (_op: string, p: { user_ids: string[] }) => {
          fetched.push(p.user_ids);
          return { profiles: p.user_ids.map(id => ({ user_id: id, status: "not_published" })) };
        }) as never,
      },
    });
    (s as unknown as { started: boolean }).started = true;
    s.requestBareShown(["bare", "held"]);
    await settle();
    // MUTATION: the bare filter dropped — every member on screen is read again, profile or not.
    expect(fetched).toEqual([["bare"]]);
    s.requestBareShown(["bare", "held"]);
    await settle();
    // MUTATION: not throttled — every redraw of the list asks the server again.
    expect(fetched).toEqual([["bare"]]);
    t += 31_000;
    s.requestBareShown(["bare", "held"]);
    await settle();
    expect(fetched).toEqual([["bare"], ["bare"]]);
  });
});

describe("a first publish queued for the person carries nothing the person typed", () => {
  it("the own read lays the server's fields under it, and a refused edit's photo still goes back", async () => {
    ownRow();
    await giveRoot();
    await db.runInTransaction(tx =>
      queueProfilePublish(
        { userId: ME, fields: PROFILE_FIELDS, setAt: 0, ifUnpublished: true },
        { outbox },
        tx,
      ),
    );
    // MUTATION: counted — a new device's own fields wait behind a publish that will be moot.
    expect(await db.runInTransaction(tx => publishCarriedFields(outbox, ME, tx))).toEqual([]);

    db.raw
      .prepare(`UPDATE users SET profile_picture_url = 'ipfs://theirs' WHERE user_id = ?`)
      .run(ME);
    const edit = await queuePublish(["avatar"]);
    await outbox.markFailed(edit, "CONFLICT: avatar_not_owned");
    // A first publish queued after the edit names the avatar too: it holds no newer value.
    await db.runInTransaction(tx =>
      queueProfilePublish(
        { userId: ME, fields: PROFILE_FIELDS, setAt: 0, ifUnpublished: true },
        { outbox },
        tx,
      ),
    );
    const held = {
      username: "marta",
      displayName: "Marta K",
      bio: "writes",
      avatar: { kind: 0 },
      ghostTrail: false,
      screenshotBlock: false,
    } as never;
    const out = await restoreRefusedProfile(edit, "avatar_not_owned", {
      db,
      outbox,
      readOwnContent: async () => held,
      restoreOwnFields: restoreOwnProfileFields,
    });
    // MUTATION: the first publish read as a later edit — the refused photo stays on the row.
    expect(out).toMatchObject({ kind: "restored", fields: ["avatar"] });
  });
});

describe("a join request waits behind the account's first publish", () => {
  const conversations = () => new ConversationRepository(db as never);
  const participants = () => new ConversationParticipantRepository(db as never);
  const ask = () =>
    db.runInTransaction(tx =>
      writeJoinRequest(
        {
          conversationRepo: conversations(),
          participantRepo: participants(),
          outboxRepo: outbox,
          profileKeyRepo: keys,
        },
        {
          conversationId: GROUP,
          userId: ME,
          participantId: "p-1",
          requestedAt: "2026-12-07T10:00:00.000Z",
          heldLocally: false,
          discovered: { conversation_type: "GROUP", is_public: 1, name: "G", created_by: "owner" },
        },
        tx,
      ),
    );
  const joinRow = () =>
    db.raw
      .prepare(
        `SELECT outbox_id, parent_outbox_id, status, failed_reason FROM outbox WHERE op = 'join-request.create'`,
      )
      .get() as {
      outbox_id: string;
      parent_outbox_id: string | null;
      status: string;
      failed_reason: string | null;
    };

  it("no profile on this device: the request's parent is the publish queued with it", async () => {
    ownRow();
    await giveRoot();
    await ask();
    const [publish] = publishes();
    // MUTATION: no parent — the request lands first and the admins read nobody.
    expect(joinRow().parent_outbox_id).toBe(publish.outbox_id);
    expect(publish.p.if_unpublished).toBe(true);
  });

  it("a publish already on its way is the one it waits for", async () => {
    ownRow();
    await giveRoot();
    const first = await queuePublish(["username", "display_name"]);
    await ask();
    expect(joinRow().parent_outbox_id).toBe(first);
    expect(publishes()).toHaveLength(1);
  });

  it("a publish parked until the next boot is not waited for: the request goes now", async () => {
    ownRow();
    await giveRoot();
    const parked = await queuePublish(["username", "display_name"]);
    await outbox.markParked(parked, "MAX_ATTEMPTS");
    await ask();
    // MUTATION: the parked row taken as the parent — the request waits for the next start.
    expect(joinRow().parent_outbox_id).toBeNull();
    expect(publishes()).toHaveLength(1);
  });

  it("a profile this device holds: the request goes at once", async () => {
    ownRow({ profile_version: 2 });
    await giveRoot(2);
    await queuePublish(["bio"]); // an edit on its way does not hold a request back
    expect(
      await db.runInTransaction(tx => ownPublishToFollow(tx, ME, { outbox, keys })),
    ).toBeNull();
    await ask();
    // MUTATION: the own row not consulted — the request waits for an edit it does not need.
    expect(joinRow().parent_outbox_id).toBeNull();
  });

  it("the publish refused for good: the request is closed by name, and withdrawn as never sent", async () => {
    ownRow();
    await giveRoot();
    await ask();
    const [publish] = publishes();
    await outbox.markFailed(publish.outbox_id, "CONFLICT: taken");
    const failed: Array<{ op: string; code: string }> = [];
    db.emitter.on("outbox_op_failed", p => failed.push(p as never));
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox,
        db,
        emitter: db.emitter,
        rpc: {
          invoke: async (op: string) => {
            throw new Error(`nothing may be sent: ${op}`);
          },
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    // The row is closed, then the failure is said: wait for both, by a deadline of wall time.
    const closed = () =>
      joinRow().status === "FAILED" &&
      failed.some(p => p.op === "join-request.create" && p.code === "PARENT_FAILED");
    const deadline = Date.now() + 3_000;
    while (!closed() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    expect(joinRow().status).toBe("FAILED");
    expect(failed).toContainEqual(
      expect.objectContaining({ op: "join-request.create", code: "PARENT_FAILED" }),
    );
    // MUTATION: PARENT_FAILED not a definitive rejection — "Cancel request" stays on a request
    //   nobody ever received.
    expect(isDefinitiveJoinRejection("PARENT_FAILED")).toBe(true);
    expect(isDefinitiveJoinRejection("PARENT_MISSING")).toBe(true);
    expect(
      await rollbackRejectedJoinRequest(GROUP, ME, { db, participantRepo: participants() }),
    ).toBe(true);
  });
});

describe("an admin's device reads a requester again without a pull-to-refresh", () => {
  const src = (rel: string) => readFileSync(join(__dirname, "..", "..", rel), "utf8");

  it("the app coming forward sweeps the rows with no profile (and reads the account itself)", () => {
    const root = src("src/infrastructure/CompositionRoot.ts");
    const foreground = root.slice(
      root.indexOf("unwireForegroundSync = onAppStanding(edge => {"),
      root.indexOf("// Connect-time pull-floor."),
    );
    // MUTATION: only `requestStale` — a requester read as nobody stays so until a new row sweeps.
    expect(foreground).toContain("profileSync.requestBare();");
  });

  it("the member list and both request lists ask for the bare rows they draw; an approval reads the new member", () => {
    // MUTATION: any of these removed — that list keeps the placeholder until something sweeps.
    expect(src("src/features/profile/components/MembersSection.tsx")).toMatch(
      /useBareProfilesAsked\(members\./,
    );
    expect(src("src/features/profile/components/IncomingJoinRequestsSection.tsx")).toMatch(
      /useBareProfilesAsked\(requests\.map\(r => r\.requester_user_id\)\)/,
    );
    expect(src("src/features/chats/screens/MessageRequestsScreen.tsx")).toMatch(
      /useBareProfilesAsked\(incomingJoinRequests\.map\(r => r\.requester_user_id\)\)/,
    );
    expect(src("src/presentation/hooks/useBareProfilesAsked.ts")).toContain(
      "infra.profileSync.requestBareShown(",
    );
    expect(src("src/presentation/hooks/useMessageRequests.ts")).toMatch(
      /approveOpenJoinRequestWithin[\s\S]{0,1200}profileSync\.request\(\[requesterUserId\], "member-row"\)/,
    );
  });

  it("the own read that answers not_published is wired to the reconcile", () => {
    const root = src("src/infrastructure/CompositionRoot.ts");
    // MUTATION: the hook not wired — ProfileSync's call goes nowhere.
    expect(root).toMatch(
      /onOwnNotPublished: async userId => \{[\s\S]{0,200}reconcileOwnProfile\(tx, userId/,
    );
    expect(root).toMatch(/onAlreadyPublished: \(\) => profileSync\.ownPublishSettled\(\)/);
  });
});

describe("a message request waits behind the account's first publish too", () => {
  it("the request is queued with the publish as its parent", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src/core/use-cases/dm/requestDm.ts"),
      "utf8",
    );
    // MUTATION: no parent — the person asked reads nobody.
    expect(src).toMatch(
      /const parent = \(await deps\.ownPublishToFollow\?\.\(tx\)\) \?\? null;[\s\S]{0,300}parentOutboxId: parent/,
    );
    const root = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toMatch(/ownPublishToFollow: tx =>\s*ownPublishToFollow\(tx, deliveryUserId/);
    // A request whose publish was refused is closed as a refused request is.
    // MUTATION: the listener removed — the request stays "sent" here and nobody ever gets it.
    expect(root).toMatch(
      /p\?\.op !== DM_REQUEST_OP[\s\S]{0,200}"PARENT_FAILED"[\s\S]{0,600}closeRequestThatDidNotStand\(contactDeps, row, tx\)/,
    );
  });
});
