/**
 * A join request's answer sets going the requester's grants to the group's admins, and their
 * preparation (the admins' devices read, the grants sealed and queued) runs under background
 * time when the app is not on screen.
 *
 * The answer often arrives after Home. On iOS the drain at leaving found nothing due and let its
 * time go, the app was suspended before the grants were prepared, nothing was queued — and the
 * admins saw the requester as "User" until the app was opened again.
 *
 * The distribution is real over a real database; the hold is handed to a recorder, and in the
 * last case to the real lifecycle guard over a fake flusher, with the platform's app state and
 * background time faked.
 */
const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
  set(next: string) {
    this.currentState = next;
    for (const fn of [...this.listeners]) fn(next);
  },
};

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));

const mockBackground = {
  held: new Set<string>(),
  begins: 0,
  /** The grant rows in the outbox when each hold was given back. */
  grantsAtRelease: [] as number[],
  countGrants: (): number => 0,
};

jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    mockBackground.begins += 1;
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    return id;
  },
  endBackgroundTime: (id: string) => {
    mockBackground.grantsAtRelease.push(mockBackground.countGrants());
    mockBackground.held.delete(id);
  },
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));

jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

const ADMIN = "group-admin";
const ADMIN_DEVICE = "group-admin-phone";

/** The work handed to be held for, as the distribution handed it. */
interface Held {
  name: string;
  settled: boolean;
  grantsWhenSettled: number | null;
}

let h: Harness;
let held: Held[];
/** The admins' devices are read only once the spec opens this gate. */
let openGate: () => void;
let gate: Promise<void>;

const grantCount = () =>
  (
    h.db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM outbox WHERE op = 'device-mail.send'
          AND json_extract(payload, '$.kind') = 'profile.grant'`,
      )
      .get() as { n: number }
  ).n;

async function setUp(
  hold: (name: string, work: Promise<void>) => void = (name, work) => {
    const entry: Held = { name, settled: false, grantsWhenSettled: null };
    held.push(entry);
    void work.then(() => {
      entry.settled = true;
      entry.grantsWhenSettled = grantCount();
    });
  },
): Promise<void> {
  gate = new Promise(resolve => (openGate = resolve));
  h = await makeHarness({
    holdBackgroundTime: hold,
    devicesGate: async userId => {
      if (userId === ADMIN) await gate;
    },
  });
  await h.giveRoot(1);
  conversation(h, "pub", "GROUP", ADMIN, { isPublic: true });
  member(h, "pub", ADMIN);
  member(h, "pub", SELF, "PENDING");
  h.db.raw
    .prepare(`UPDATE conversation_participants SET requested_by = user_id WHERE user_id = ?`)
    .run(SELF);
  h.setDevices(ADMIN, [ADMIN_DEVICE]);
}

/** The server's answer to the join request: the admins it names, then the grants set going. */
async function serverAnswered(): Promise<void> {
  await h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob", conversation_id: "pub" }, ack: { admin_user_ids: [ADMIN] } },
      tx,
    ),
  );
  h.dist.onJoinRequestAnswered("pub");
}

const tick = () => new Promise(r => setImmediate(r));

beforeEach(() => {
  held = [];
  mockAppState.currentState = "active";
  mockAppState.listeners.clear();
  mockBackground.held.clear();
  mockBackground.begins = 0;
  mockBackground.grantsAtRelease = [];
  mockBackground.countGrants = () => 0;
});
afterEach(() => h.db.close());

describe("a join request answered: its grants' preparation is handed to be held for", () => {
  it("the work settles only once the grants are queued", async () => {
    await setUp();
    await serverAnswered();
    await tick();
    expect(held).toHaveLength(1);
    expect(held[0].name).toBe("join-grant");
    // Mid-preparation (the admin's devices not read yet): still held.
    expect(held[0].settled).toBe(false);
    expect(grantCount()).toBe(0);

    openGate();
    await h.settle();
    expect(held[0].settled).toBe(true);
    // MUTATION: settled at the answer — the time is let go before anything is queued.
    expect(held[0].grantsWhenSettled).toBe(1);
  });

  it("settles at once when there is nothing to prepare now (the device does not act yet)", async () => {
    await setUp();
    h.acts.value = false;
    await serverAnswered();
    await h.settle();
    // MUTATION: never released for a kept scope — the hold runs to its deadline.
    expect(held[0].settled).toBe(true);
    expect(grantCount()).toBe(0);
  });

  it("settles when the pass fails", async () => {
    await setUp();
    // The pass's first read of the join requests fails (the prune's check, before any delete).
    jest.spyOn(h.keys, "joinAdminsStale").mockRejectedValueOnce(new Error("disk"));
    await serverAnswered();
    await h.settle();
    expect(held[0].settled).toBe(true);
  });

  it("an answer arriving during a pass is held until the next pass has queued its grants", async () => {
    await setUp();
    // A pass already running, stopped at the admin's devices.
    h.dist.requestReconcile("conversations");
    await tick();
    await serverAnswered();
    await tick();
    expect(held[0].settled).toBe(false);
    openGate();
    await h.settle();
    expect(held[0].settled).toBe(true);
    expect(held[0].grantsWhenSettled).toBe(1);
  });
});

describe("with the lifecycle guard", () => {
  it("an answer arriving behind holds background time until the grants are queued and sent", async () => {
    const flusher = {
      listeners: new Set<() => void>(),
      kick: jest.fn(),
      checkConnection: jest.fn(),
      onQueued(fn: () => void) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
      drainDue: jest.fn(async () => ({ drained: true, due: 0, waiting: 0 })),
    };
    const guard = new OutboxLifecycleGuard(flusher as never);
    guard.start();
    await setUp((name, work) => guard.holdWhilePreparing(name, work));
    mockBackground.countGrants = grantCount;
    // Each write queued is told to the guard, as the flusher's `outbox_changed` does.
    const enqueue = h.outbox.enqueue.bind(h.outbox);
    jest.spyOn(h.outbox, "enqueue").mockImplementation(async (tx, op) => {
      const row = await enqueue(tx, op);
      for (const fn of [...flusher.listeners]) fn();
      return row;
    });

    // Home pressed right after the request: the drain at leaving finds nothing due.
    mockAppState.set("background");
    await tick();
    expect(mockBackground.held.size).toBe(0);
    expect(mockBackground.grantsAtRelease).toEqual([0]);

    // The answer arrives behind: time is held while the grants are prepared.
    await serverAnswered();
    await tick();
    expect(mockBackground.held.size).toBe(1);

    openGate();
    await h.settle();
    await tick();
    // Sent in the same time, and given back only with the grant queued.
    expect(flusher.drainDue).toHaveBeenCalledTimes(2);
    expect(mockBackground.begins).toBe(2);
    expect(mockBackground.held.size).toBe(0);
    expect(mockBackground.grantsAtRelease).toEqual([0, 1]);
    guard.stop();
  });
});
