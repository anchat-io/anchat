/**
 * GHOST TRAIL IS ONE FLAG ON THIS DEVICE (src/core/use-cases/settings/ghostTrail.ts).
 *
 * One tap used to write two facts: `users.ghost_trail_enabled` and, in a second
 * transaction with its own outbox row, `user_settings.read_receipts_enabled`. A
 * kill or a throw between them left Ghost Trail on with read receipts going to
 * peers, and nothing reconciled the pair. Now the switch is one transaction (the
 * local row, the server's copy, the profile), direct and private-group receipts
 * follow that one flag, and nothing in the app names the retired column.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { toggleIncognito } from "@/core/use-cases/settings";
import { ownGhostTrailOn, selfHiddenIn } from "@/core/use-cases/settings/ghostTrail";
import { PROFILE_PUBLISH_OP } from "@/core/use-cases/profile/publishProfile";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import { resetLapsedPaidState, type PaidState } from "@/features/subscription/lapseReset";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const GROUP = "11111111-1111-4111-8111-111111111111";
const ROOM = "22222222-2222-4222-8222-222222222222";
let f: LocalDbFixture;
let outbox: OutboxRepository;
let userRepo: UserRepository;

beforeAll(() => runRngHealthCheck());
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
  userRepo = new UserRepository(f.db as never);
  f.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at)
       VALUES (?, 'Me', 'Me', 1, 'OFFLINE', 't', 't')`,
    )
    .run(ME);
});
afterEach(async () => {
  await f.close();
});

const rows = () =>
  f.raw.prepare(`SELECT op, payload FROM outbox ORDER BY enqueued_at, rowid`).all() as {
    op: string;
    payload: string;
  }[];
const ghostFlag = () =>
  (
    f.raw.prepare(`SELECT ghost_trail_enabled AS g FROM users WHERE user_id = ?`).get(ME) as {
      g: number;
    }
  ).g;

describe("the switch", () => {
  it("turning Ghost Trail on queues one settings change and one profile publish, and nothing else", async () => {
    await toggleIncognito({ userId: ME, enabled: true }, { db: f.db, userRepo, outbox });

    expect(ghostFlag()).toBe(1);
    expect(
      rows()
        .map(r => r.op)
        .sort(),
    ).toEqual([PROFILE_PUBLISH_OP, "user-settings.update"].sort());
    const settings = rows().filter(r => r.op === "user-settings.update");
    expect(settings.map(r => JSON.parse(r.payload).changes)).toEqual([{ ghost_trail_enabled: 1 }]);
  });

  it("a throw inside the switch leaves nothing half-written", async () => {
    let calls = 0;
    const failing = {
      enqueue: (async (...args: Parameters<OutboxRepository["enqueue"]>) => {
        if (++calls === 2) throw new Error("killed between the two rows");
        return outbox.enqueue(...args);
      }) as OutboxRepository["enqueue"],
    } as unknown as OutboxRepository;

    await expect(
      toggleIncognito({ userId: ME, enabled: true }, { db: f.db, userRepo, outbox: failing }),
    ).rejects.toThrow("killed");

    // MUTATION: a write of the switch outside its one transaction — the flag on
    // and the server or the profile never told, or the reverse.
    expect(ghostFlag()).toBe(0);
    expect(rows()).toEqual([]);
  });
});

describe("hidden here, on this device", () => {
  const ghost = (on: 0 | 1) =>
    f.raw.prepare(`UPDATE users SET ghost_trail_enabled = ? WHERE user_id = ?`).run(on, ME);
  const except = (conversationId: string, userId = ME) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_privacy_exceptions
           (conversation_id, user_id, ghost_trail_exempt, updated_at) VALUES (?, ?, 1, 't')`,
      )
      .run(conversationId, userId);
  const roomOfGroup = () =>
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r-1', ?, ?, 'Room', 'owner', 't')`,
      )
      .run(ROOM, GROUP);
  const hidden = (conversationId: string) => selfHiddenIn(f.db as never, ME, conversationId);

  it("follows the own row's flag", async () => {
    expect(await ownGhostTrailOn(f.db as never, ME)).toBe(false);
    expect(await hidden(GROUP)).toBe(false);
    ghost(1);
    expect(await ownGhostTrailOn(f.db as never, ME)).toBe(true);
    expect(await hidden(GROUP)).toBe(true);
  });

  it("an exception of this account for the group lifts it there and in its rooms", async () => {
    ghost(1);
    roomOfGroup();
    except(GROUP, "someone-else");
    // Another member's exception is theirs.
    expect(await hidden(GROUP)).toBe(true);
    except(GROUP);
    expect(await hidden(GROUP)).toBe(false);
    // MUTATION: the room asking for itself — a group exception stops at the group.
    expect(await hidden(ROOM)).toBe(false);
  });

  it("an account with no row of its own was never hidden", async () => {
    expect(await selfHiddenIn(f.db as never, "nobody", GROUP)).toBe(false);
  });
});

describe("the lapse reset", () => {
  const NONE: PaidState = {
    ghostTrail: false,
    touchReveal: false,
    voiceMask: false,
    inviteOnly: false,
    screenshotBlock: false,
    dmBackgrounds: false,
  };
  const reset = (on: PaidState) =>
    resetLapsedPaidState(ME, on, {
      db: f.db as never,
      userRepo,
      userSettingsRepo: new UserSettingsRepository(f.db as never),
      outboxRepo: outbox,
      // No DM background is on: the records are never asked.
      accountRecords: {} as never,
    });

  it("turns Ghost Trail off with exactly one settings change, and the profile told once", async () => {
    f.raw.prepare(`UPDATE users SET ghost_trail_enabled = 1 WHERE user_id = ?`).run(ME);

    await reset({ ...NONE, ghostTrail: true });

    expect(ghostFlag()).toBe(0);
    const settings = rows().filter(r => r.op === "user-settings.update");
    // MUTATION: a second settings write put back beside Ghost Trail (the retired
    // receipts switch) — a kill between the two leaves the pair split again.
    expect(settings.map(r => JSON.parse(r.payload).changes)).toEqual([{ ghost_trail_enabled: 0 }]);
    expect(rows().filter(r => r.op === PROFILE_PUBLISH_OP)).toHaveLength(1);
  });

  it("writes nothing for what is already off", async () => {
    await reset(NONE);
    expect(rows()).toEqual([]);
  });
});

describe("the retired read-receipts switch", () => {
  const SRC = join(__dirname, "..", "..", "src");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });

  it("is named nowhere in the app: no write, no read, no gate", () => {
    const naming = sources(SRC)
      .filter(path => readFileSync(path, "utf8").includes("read_receipts_enabled"))
      .map(path => relative(SRC, path));
    // MUTATION: the switch's or the lapse reset's second write put back, or a
    // receipts gate that reads it again.
    expect(naming).toEqual([]);
  });

  it("is gone from the device's settings table", () => {
    const columns = (
      f.raw.prepare(`PRAGMA table_info(user_settings)`).all() as { name: string }[]
    ).map(c => c.name);
    expect(columns).not.toContain("read_receipts_enabled");
  });
});
