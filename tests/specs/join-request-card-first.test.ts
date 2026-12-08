/**
 * The requester's card reaches the people it asked first, from whichever device asked.
 *
 * An account asks to join a public group; the server's answer names the group's owner and admins.
 * The answer's commit says so twice: `JOIN_REQUEST_ANSWERED`, which grants the people named from
 * this device before anyone else, all of them at once, and `conversations_changed`, the whole
 * distribution. Before, only the whole pass ran: the people asked came after every contact of the
 * account, one roster read after another, and only on the account's primary device.
 *
 * The round trips are counted against a server model that answers in rounds: every call made
 * while the round is open is answered together, as calls on one socket in flight at once are. A
 * round is the time one round trip takes; the count is the time until the last admin device's
 * card has left the requester.
 */
jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as fs from "node:fs";
import * as path from "node:path";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RecentRosterReads } from "@/infrastructure/crypto/RecentRosterReads";
import {
  JOIN_REQUEST_ANSWERED,
  settleJoinRequestAdmins,
} from "@/infrastructure/profile/joinRequestAdmins";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";
import {
  SELF,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

const OWNER = "owner-account";
const ADMIN = "admin-account";
const MEMBER = "plain-member";
const CONTACTS = ["contact-1", "contact-2", "contact-3"];

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

/**
 * The server, one round at a time: a call waits until the round it was made in is answered, and
 * every call of a round is answered together.
 */
class RoundServer {
  rounds = 0;
  readonly calls: string[] = [];
  private waiting: Array<() => void> = [];
  call(op: string, userId: string): Promise<void> {
    this.calls.push(`${op}:${userId}`);
    return new Promise(resolve => this.waiting.push(resolve));
  }
  get open(): number {
    return this.waiting.length;
  }
  answer(): void {
    this.rounds += 1;
    for (const resolve of this.waiting.splice(0)) resolve();
  }
}

interface World {
  ldb: LanedTestDb;
  h: Harness;
  server: RoundServer;
  /** The round each device's card left in, by `user:device`. */
  sentAt: Map<string, number>;
  /** Accounts whose verified roster this device holds (read once, then local). */
  held: Set<string>;
  /** Whose devices the pass asked for, in order. */
  asked: string[];
  off: () => void;
  close: () => Promise<void>;
  /** Seal every queued mail row not started yet, as the outbox's delivery lane does: all at once. */
  startSeals: () => void;
}
let w: World;
let open = false;

const rosterRow = (ldb: LanedTestDb, userId: string) =>
  (ldb.raw
    .prepare(`SELECT roster_version, announced_version FROM peer_rosters WHERE peer_user_id = ?`)
    .get(userId) as { roster_version: number; announced_version: number } | undefined) ?? null;

/**
 * The requester's device as the app wires it, `before` deciding which wiring:
 *   - false (now): the answer runs the scoped grant (`JOIN_REQUEST_ANSWERED`) before the whole pass, and
 *     a seal leans on a roster verified seconds before (`RecentRosterReads`);
 *   - true: as it was — only the whole pass, and every seal reads the roster again.
 */
async function world(opts: { before: boolean; primary?: boolean }): Promise<World> {
  const ldb = await makeLanedTestDb({ separateReadConnection: true });
  const server = new RoundServer();
  const held = new Set<string>(CONTACTS);
  const asked: string[] = [];
  const recent = opts.before ? null : new RecentRosterReads(5_000, () => Date.now());
  const verified = { anchor: "matched", roster: "accepted", rosterVersion: 1 } as const;
  const h = await makeHarness({
    db: ldb,
    // `devicesOf`: the roster read when none is held (`peerTrust`), noted as it is in the app.
    devicesGate: async userId => {
      asked.push(userId);
      if (held.has(userId)) return;
      const began = Date.now();
      await server.call("roster.chain", userId);
      held.add(userId);
      recent?.noteRefresh(userId, verified, rosterRow(ldb, userId), began);
    },
  });
  h.primary.value = opts.primary ?? true;
  open = true;
  const offs = [
    ...(opts.before
      ? []
      : [
          ldb.emitter.on(JOIN_REQUEST_ANSWERED, payload =>
            h.dist.onJoinRequestAnswered((payload as { conversationId: string }).conversationId),
          ),
        ]),
    ldb.emitter.on("conversations_changed", () => h.dist.requestReconcile("conversations")),
  ];
  const sentAt = new Map<string, number>();
  const started = new Set<string>();
  // One mail row's seal and send (`prepareProfileMail`): the roster refreshed first unless a read
  // seconds ago stands for it (`deviceTarget`), the device's prekeys, then the mail itself.
  const seal = async (userId: string, deviceId: string) => {
    if (!recent?.covers(userId, rosterRow(ldb, userId))) {
      const began = Date.now();
      await server.call("roster.chain", userId);
      recent?.noteRefresh(userId, verified, rosterRow(ldb, userId), began);
    }
    await server.call("prekeys.fetch", userId);
    await server.call("device-mail.send", userId);
    sentAt.set(`${userId}:${deviceId}`, server.rounds);
  };
  return {
    ldb,
    h,
    server,
    sentAt,
    held,
    asked,
    off: () => offs.forEach(off => off()),
    close: () => h.db.close(),
    startSeals: () => {
      for (const m of h.mail()) {
        const key = `${m.recipientUserId}:${m.recipientDeviceId}`;
        if (started.has(key)) continue;
        started.add(key);
        void seal(m.recipientUserId, m.recipientDeviceId);
      }
    },
  };
}

afterEach(async () => {
  if (!open) return;
  open = false;
  w.off();
  await w.close();
});

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 2));
/** Let the device run until it waits on the server only. */
async function quiet() {
  for (let i = 0; i < 15; i += 1) {
    await tick();
    w.startSeals();
  }
}
/** Answer round after round until nothing more is asked. */
async function runServer() {
  for (let guard = 0; guard < 50; guard += 1) {
    await quiet();
    if (w.server.open === 0) return;
    w.server.answer();
  }
  throw new Error("the server model never went quiet");
}

/** The account with three contacts granted long ago, and its own request in a public group. */
async function requesterWithContacts() {
  await w.h.giveRoot(1);
  for (const c of CONTACTS) {
    conversation(w.h, `dm-${c}`, "DIRECT", SELF);
    member(w.h, `dm-${c}`, SELF);
    member(w.h, `dm-${c}`, c);
    w.h.setDevices(c, [`${c}-phone`]);
  }
  w.h.setDevices(OWNER, ["o-1"]);
  w.h.setDevices(ADMIN, ["a-1", "a-2"]);
  w.h.setDevices(MEMBER, ["m-1"]);
  // The contacts hold their grants from an earlier pass.
  await w.h.dist.reconcile([{ automatic: true }]);
  await runServer();
  w.sentAt.clear();
  w.server.rounds = 0;
  w.server.calls.length = 0;
  w.asked.length = 0;
  conversation(w.h, "pub", "GROUP", OWNER, { isPublic: true });
  member(w.h, "pub", SELF, "PENDING");
  w.ldb.raw
    .prepare(
      `UPDATE conversation_participants SET requested_by = user_id WHERE conversation_id = 'pub' AND user_id = ?`,
    )
    .run(SELF);
}

/** The server answers the request with its owner and admins; the outbox settles the ack. */
async function answered(admins: string[] = [OWNER, ADMIN]) {
  await w.h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      w.h.keys,
      { row: { outbox_id: "ob-join", conversation_id: "pub" }, ack: { admin_user_ids: admins } },
      tx,
    ),
  );
  await runServer();
}

const adminDevices = ["owner-account:o-1", "admin-account:a-1", "admin-account:a-2"];
const lastAdminCard = () => Math.max(...adminDevices.map(d => w.sentAt.get(d) ?? Infinity));
const cards = () =>
  w.h
    .mail()
    .filter(m => !CONTACTS.includes(m.recipientUserId))
    .map(m => [m.recipientUserId, m.recipientDeviceId, m.profile.tier]);

describe("round trips from the answer to the last admin's card", () => {
  it("the whole pass alone: the people asked still first, but every seal reads the roster again", async () => {
    w = await world({ before: true });
    await requesterWithContacts();
    await answered();
    // The whole pass grants every pending request's admins before anyone else: both rosters
    // together (1), then each device's seal reads its roster again (2), its prekeys (3), the
    // send (4) — five roster reads in all.
    expect(lastAdminCard()).toBe(4);
    expect(w.server.calls.filter(c => c.startsWith("roster.chain")).length).toBe(5);
    // MUTATION: only the answer's scope grants the people asked — they come after every contact.
    expect(w.asked.slice(0, 2).sort()).toEqual([ADMIN, OWNER]);
  });

  it("now: three rounds, one read per roster", async () => {
    w = await world({ before: false });
    await requesterWithContacts();
    await answered();
    // Both rosters read together (1), then each device's prekeys (2) and its mail (3).
    // MUTATION: the scoped grant not wired — the rosters are read in turn after the contacts (4+).
    // MUTATION: the note not leaned on at the seal — 5 rounds and 5 reads, as before.
    expect(lastAdminCard()).toBe(3);
    expect(w.server.calls.filter(c => c.startsWith("roster.chain")).sort()).toEqual([
      `roster.chain:${ADMIN}`,
      `roster.chain:${OWNER}`,
    ]);
    // The people asked come first, before any contact.
    expect(w.asked.slice(0, 2).sort()).toEqual([ADMIN, OWNER]);
    expect(cards()).toEqual(
      expect.arrayContaining([
        [OWNER, "o-1", PROFILE_TIER_CARD],
        [ADMIN, "a-1", PROFILE_TIER_CARD],
        [ADMIN, "a-2", PROFILE_TIER_CARD],
      ]),
    );
    expect(cards()).toHaveLength(3);
  });
});

describe("a device of the account that is not its primary", () => {
  it("the whole pass alone shows the requester from it too: the request is this device's act", async () => {
    w = await world({ before: true, primary: false });
    await requesterWithContacts();
    await answered();
    // MUTATION: the people asked granted by the primary's unasked pass alone — nobody here.
    expect(cards()).toHaveLength(3);
    expect(w.h.mail().filter(m => CONTACTS.includes(m.recipientUserId))).toHaveLength(0);
  });

  it("now, the request is its own act: the card goes from it", async () => {
    w = await world({ before: false, primary: false });
    await requesterWithContacts();
    await answered();
    // MUTATION: the scoped grant judged by the presence rule — a non-primary sends nothing.
    expect(cards()).toHaveLength(3);
    // Only the people asked: nothing more is sent from here than the request owes.
    expect(w.h.mail().filter(m => CONTACTS.includes(m.recipientUserId))).toHaveLength(0);
  });
});

describe("the audience still decides", () => {
  it("a member the server did not name gets nothing, and its keys are never asked for", async () => {
    w = await world({ before: false, primary: false });
    await requesterWithContacts();
    member(w.h, "pub", MEMBER, "ACCEPTED");
    await answered([OWNER]);
    expect(cards()).toEqual([[OWNER, "o-1", PROFILE_TIER_CARD]]);
    expect(w.asked).not.toContain(MEMBER);
    expect(w.server.calls.some(c => c.endsWith(`:${MEMBER}`))).toBe(false);
  });

  it("an admin blocked either way is given nothing", async () => {
    w = await world({ before: false, primary: false });
    await requesterWithContacts();
    block(w.h, SELF, ADMIN);
    await answered();
    // MUTATION: the server's list granted as it stands — the blocked admin is handed the card.
    expect(cards()).toEqual([[OWNER, "o-1", PROFILE_TIER_CARD]]);
    expect(w.asked).not.toContain(ADMIN);
  });

  it("a request withdrawn before its grant left is shown to nobody", async () => {
    w = await world({ before: false, primary: false });
    await requesterWithContacts();
    w.ldb.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE conversation_id = 'pub'`)
      .run();
    await answered();
    expect(cards()).toEqual([]);
  });

  it("a private group's admins are given the full profile", async () => {
    w = await world({ before: false, primary: false });
    await requesterWithContacts();
    w.ldb.raw
      .prepare(
        `UPDATE conversations SET is_public = 0, crypto_model = 'sender-keys' WHERE conversation_id = 'pub'`,
      )
      .run();
    await answered([OWNER]);
    expect(cards()).toEqual([[OWNER, "o-1", PROFILE_TIER_FULL]]);
  });
});

describe("the app's own wiring", () => {
  const root = fs.readFileSync(
    path.join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
    "utf8",
  );

  it("the answer's event runs the scoped grant, and keeps its payload inside a sync batch", () => {
    expect(root).toMatch(
      /emitter\.on\(JOIN_REQUEST_ANSWERED,[\s\S]{0,300}profileDistribution\.onJoinRequestAnswered\(conversationId\)/,
    );
    // Declared a command beside the admins' topic's own.
    const commands = root.slice(
      root.indexOf("GROUP_JOIN_REQUESTS_WANTED,"),
      root.indexOf("emitter.declareCommand(topic)"),
    );
    expect(commands).toMatch(/\n\s*JOIN_REQUEST_ANSWERED,\n/);
  });
});
