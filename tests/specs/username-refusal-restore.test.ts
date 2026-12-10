/**
 * A refused `username.set` gives back the
 * name the server holds: "A value this device lays over the server's comes back
 * with the refusal". The rename wrote the local row first (local-first); a final refusal means the
 * server never held that name, and the optimistic one must not stay on screen.
 *
 * Real SQLite, the real use cases and the real flusher; the server and the owner's own profile are
 * scripted. Each test names the rule it holds; MUTATION lines say what breaks it.
 */
const mockAlert = jest.fn();
let mockInfra: unknown;

// The failure handler is imported for real; only what it reaches outside the
// database is stood in for (the platform alert, the infra, the notices).
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => mockInfra }));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: jest.fn(async () => undefined),
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({
  tellClockAheadOnce: jest.fn(),
}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({
  handleRefusedBlock: jest.fn(async () => undefined),
  onGroupBlockKeptMembership: () => () => {},
}));

import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { updateProfile } from "@/core/use-cases/settings";
import { restoreRefusedUsername } from "@/core/use-cases/profile/restoreRefusedUsername";
import { PROFILE_PUBLISH_OP, USERNAME_SET_OP } from "@/core/use-cases/profile/publishProfile";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { UserRepository } from "@/data/repositories/UserRepositories";
import { restoreOwnUsername } from "@/infrastructure/profile/profileRows";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
let f: LocalDbFixture;
let outbox: OutboxRepository;
let userRepo: UserRepository;
let flusher: OutboxFlusher | null = null;

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  userRepo = new UserRepository(f.db as never);
  f.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at)
       VALUES (?, 'OldName', 'Me', 1, 'OFFLINE', 't', 't')`,
    )
    .run(ME);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
});

interface Raw {
  outbox_id: string;
  op: string;
  payload: string;
  status: string;
  terminal: number;
  parent_outbox_id: string | null;
}
const rows = () =>
  f.raw
    .prepare(
      `SELECT outbox_id, op, payload, status, terminal, parent_outbox_id FROM outbox ORDER BY enqueued_at, rowid`,
    )
    .all() as unknown as Raw[];
const renames = () => rows().filter(r => r.op === USERNAME_SET_OP);
const row = () =>
  f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(ME) as Record<string, unknown>;
const deps = () => ({ db: f.db, userRepo, outbox });
const rename = (username: string, extra: Record<string, string> = {}) =>
  updateProfile({ userId: ME, changes: { username, ...extra } }, deps());

function restoreDeps(read: () => Promise<string | null>) {
  return {
    db: f.db,
    outbox,
    readOwnUsername: read,
    restoreOwnUsername,
  };
}
const refuse = (r: Raw) =>
  f.raw
    .prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE outbox_id = ?`)
    .run(r.outbox_id);

describe("the rename records the name the server holds before it", () => {
  it("held_username is the local name now; a second rename before the first settles keeps the FIRST's record", async () => {
    await rename("First");
    await rename("Second");
    const [a, b] = renames().map(r => JSON.parse(r.payload));
    expect(a).toMatchObject({ username: "First", held_username: "OldName" });
    // MUTATION: recording the local (optimistic) name here would make the second refusal restore "First".
    expect(b).toMatchObject({ username: "Second", held_username: "OldName" });
  });
});

describe("a refusal gives the name back", () => {
  it("restores the username the owner's own profile on the server holds (also after a sibling renamed)", async () => {
    await rename("Wanted", { display_name: "Pending name" });
    const r = renames()[0];
    refuse(r);
    const heard: string[] = [];
    f.emitter.on("users_changed", () => heard.push("users_changed"));
    const out = await restoreRefusedUsername(
      r.outbox_id,
      restoreDeps(async () => "SiblingName"),
    );
    expect(out).toEqual({
      kind: "restored",
      username: "SiblingName",
      from: "server-profile",
      requeued: ["display_name"],
    });
    expect(row().username).toBe("SiblingName");
    // Every other pending edit stays.
    expect(row().display_name).toBe("Pending name");
    expect(heard).toContain("users_changed");
  });

  // A refusal restores ONLY the refused field; the rest of the
  // same edit reaches the server.
  it("a refused username with a new bio in one edit: the bio is published, the name restored", async () => {
    await rename("Taken", { bio: "A new bio" });
    const r = renames()[0];
    const child = rows().find(x => x.op === PROFILE_PUBLISH_OP)!;
    expect(child.parent_outbox_id).toBe(r.outbox_id);
    refuse(r);
    const out = await restoreRefusedUsername(
      r.outbox_id,
      restoreDeps(async () => "OldName"),
    );
    // `restored` is what the handler tells as PROF-002 (usernameChangeRefused).
    expect(out).toEqual({
      kind: "restored",
      username: "OldName",
      from: "server-profile",
      requeued: ["bio"],
    });
    expect(row()).toMatchObject({ username: "OldName", bio: "A new bio" });
    // The child that would close PARENT_FAILED unsent is gone; a publish of the bio alone, with
    // no parent, is on its way in its place.
    // MUTATION: the requeue dropped — the bio stays on this phone only, for good.
    const publishes = rows().filter(x => x.op === PROFILE_PUBLISH_OP);
    expect(
      publishes.map(p => [JSON.parse(p.payload).fields, p.parent_outbox_id, p.status]),
    ).toEqual([[["bio"], null, "PENDING"]]);
  });

  it("when no profile was ever published it goes back to the name recorded at queue time", async () => {
    await rename("Wanted");
    const r = renames()[0];
    refuse(r);
    const out = await restoreRefusedUsername(
      r.outbox_id,
      restoreDeps(async () => null),
    );
    expect(out).toEqual({
      kind: "restored",
      username: "OldName",
      from: "queued-record",
      requeued: [],
    });
    expect(row().username).toBe("OldName");
  });

  it("when the profile cannot be read right now the record is used, and the log says so", async () => {
    await rename("Wanted");
    const r = renames()[0];
    refuse(r);
    const out = await restoreRefusedUsername(
      r.outbox_id,
      restoreDeps(async () => {
        throw new Error("offline");
      }),
    );
    // MUTATION: rethrowing leaves the optimistic name on the screen after a refusal.
    expect(out).toMatchObject({ kind: "restored", from: "queued-record" });
    expect(row().username).toBe("OldName");
  });

  it("a name the person has typed since is not overwritten: that rename has a row of its own", async () => {
    await rename("Wanted");
    await rename("Newer");
    const first = renames()[0];
    refuse(first);
    const out = await restoreRefusedUsername(
      first.outbox_id,
      restoreDeps(async () => "OldName"),
    );
    // MUTATION: restoring unconditionally takes "Newer" away from a rename that may still succeed.
    expect(out).toEqual({ kind: "unchanged", requeued: [] });
    expect(row().username).toBe("Newer");
  });

  it("only a username.set row is restored", async () => {
    await rename("Wanted");
    const publish = rows().find(r => r.op === PROFILE_PUBLISH_OP)!;
    expect(
      await restoreRefusedUsername(
        publish.outbox_id,
        restoreDeps(async () => "x"),
      ),
    ).toEqual({
      kind: "not-a-rename",
    });
  });
});

describe("through the real flusher: every final refusal, and a success", () => {
  /**
   * Runs the flusher until `settled` reads the run's whole outcome. Waited for by those facts
   * against a deadline of wall time, never by the rename leaving PENDING: that is its claim, and
   * the close, the event and the child's end all come after it.
   */
  async function run(
    answer: () => Promise<unknown>,
    settled: (failed: Array<{ op: string; code: string }>) => boolean,
  ) {
    await rename("Wanted");
    const base = makeDeps(makeOutbox([]), async () => ({})).deps;
    const failed: Array<{ op: string; code: string }> = [];
    f.emitter.on("outbox_op_failed", (p?: unknown) => failed.push(p as never));
    flusher = OutboxFlusher.create(
      {
        ...base,
        outbox,
        db: f.db,
        emitter: f.emitter,
        sentCallCount: () => 0,
        publishProfile: async () => {
          throw new Error("the publish must not run behind a refused rename");
        },
        rpc: {
          invoke: async (op: string) => {
            if (op !== USERNAME_SET_OP) throw new Error(`unexpected ${op}`);
            return answer();
          },
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    const deadline = Date.now() + 3_000;
    while (!settled(failed) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    // A beat for what must not follow (a refusal said of a landing) to show.
    await new Promise(r => setTimeout(r, 60));
    return failed;
  }

  it.each([
    ["taken", "CONFLICT"],
    ["reserved", "AUTH_FORBIDDEN"],
    ["a free account renaming", "TIER_GATE"],
  ])(
    "%s (%s): FINAL, said as outbox_op_failed for username.set, and its publish child ends with it",
    async (_why, code) => {
      const failed = await run(
        async () => {
          throw new RpcError({ code: code as never, message: "no", retryable: false });
        },
        said =>
          renames()[0]?.status === "FAILED" &&
          said.some(p => p.op === USERNAME_SET_OP) &&
          rows().find(r => r.op === PROFILE_PUBLISH_OP)?.status === "FAILED",
      );
      expect(renames()[0]).toMatchObject({ status: "FAILED", terminal: 1 });
      expect(failed.filter(p => p.op === USERNAME_SET_OP)).toHaveLength(1);
      expect(failed[0].code).toBe(code);
      const publish = rows().find(r => r.op === PROFILE_PUBLISH_OP)!;
      expect(publish).toMatchObject({ status: "FAILED", terminal: 1 });
      // The compensation is the handler's, on the event just seen.
      const out = await restoreRefusedUsername(
        renames()[0].outbox_id,
        restoreDeps(async () => "OldName"),
      );
      expect(out).toMatchObject({ kind: "restored" });
      expect(row().username).toBe("OldName");
    },
  );

  it("a rename the server accepted keeps the name (no refusal, no restore)", async () => {
    // Nothing is said after a landing: the row's commit is the whole outcome.
    const failed = await run(
      async () => ({ ok: true }),
      () => renames()[0]?.status === "SYNCED",
    );
    expect(renames()[0].status).toBe("SYNCED");
    expect(failed).toEqual([]);
    expect(row().username).toBe("Wanted");
  });
});

describe("the handler is wired", () => {
  it("a refused username.set reaches restoreRefusedUsername and tells the person", async () => {
    mockAlert.mockClear();
    mockInfra = {
      db: f.db,
      outboxRepo: outbox,
      profileSync: { readOwnUsername: async () => "OldName" },
    };
    await rename("Taken");
    const r = renames()[0];
    refuse(r);
    // MUTATION: removing the branch leaves the optimistic name for good.
    await handleOutboxOpFailed({
      op: USERNAME_SET_OP,
      code: "CONFLICT",
      message: "taken",
      reason: "taken",
      conversationId: null,
      outboxId: r.outbox_id,
    });
    expect(row().username).toBe("OldName");
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toBe("Username not changed");
  });
});
