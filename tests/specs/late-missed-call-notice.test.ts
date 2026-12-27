/**
 * A ring this device learns of only after it was over waits for the mailbox read before its
 * "Missed call" notice (the iPhone): the phone came back, learned the late
 * ring before the mailbox page that carried the sibling's `calls.seen`, posted the notice, and
 * the `calls.seen` took it down a moment later — a flash of a call the person had already seen.
 *
 * RULE: every assertion traces to a sentence in the header of `noticeLateMissedCall`
 * (missedCallNotice.ts), of `MailboxPuller.onNextRead`, or of `purgeFailureKind`
 * (CallHistoryService.ts).
 *
 *   - the late ring's row is written at once; its notice waits for the next mailbox read;
 *   - a read that brought the sibling's `calls.seen` posts nothing;
 *   - a read that failed, a bound that passed or a stack that ended posts, if still unseen;
 *   - a ring that rang live here and was missed is told at once (not this path);
 *   - the puller settles a waiter only with a read whose last page was asked for after it;
 *   - the boot purge's failure is said by a coarse kind, never by the error's text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MailboxPuller, type MailboxPullerDeps } from "@/infrastructure/delivery/MailboxPuller";

const ROOT = join(__dirname, "..", "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

describe("a late ring's notice waits for the mailbox read", () => {
  const posted: string[] = [];
  /** A posted notice's identifier: this phone's tag of the call, or random, never the call id. */
  const NOTICE = /^missed-call:[0-9a-f]{10}$/;
  const dismissed: string[] = [];

  beforeEach(() => {
    jest.resetModules();
    posted.length = 0;
    dismissed.length = 0;
    jest.doMock("expo-notifications", () => ({
      scheduleNotificationAsync: async (req: { identifier: string }) => {
        posted.push(req.identifier);
        return req.identifier;
      },
      getPresentedNotificationsAsync: async () => [],
      dismissNotificationAsync: async (id: string) => {
        dismissed.push(id);
      },
    }));
    jest.doMock("@/infrastructure/logger", () => ({
      logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    }));
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }));
  });

  function load() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("@/calling/missedCallNotice") as typeof import("@/calling/missedCallNotice");
  }

  /** A mailbox read the spec ends by hand, and the bound it was asked with. */
  function heldRead() {
    let end!: (o: "read" | "failed" | "bound" | "ended") => void;
    const asked: number[] = [];
    const wait = new Promise<"read" | "failed" | "bound" | "ended">(r => (end = r));
    return {
      mailboxRead: (boundMs: number) => {
        asked.push(boundMs);
        return wait;
      },
      end: (o: "read" | "failed" | "bound" | "ended") => end(o),
      asked,
    };
  }

  it("nothing is posted until the read ends, and nothing when it brought the sibling's calls.seen", async () => {
    const { noticeLateMissedCall, LATE_MISSED_NOTICE_BOUND_MS } = load();
    const mailbox = heldRead();
    let unseen = true;
    const done = noticeLateMissedCall(
      { callId: "c1", callerName: "Alice" },
      { mailboxRead: mailbox.mailboxRead, stillUnseen: async () => unseen, appActive: () => true },
    );
    await new Promise(r => setImmediate(r));
    // MUTATION: posted before the wait — the notice flashes before the sibling's calls.seen lands.
    expect(posted).toEqual([]);
    // Bounded: at most ~15 s.
    expect(mailbox.asked).toEqual([LATE_MISSED_NOTICE_BOUND_MS]);
    expect(LATE_MISSED_NOTICE_BOUND_MS).toBeLessThanOrEqual(15_000);
    // The page the read brought carried the sibling's `calls.seen`: the row is seen now.
    unseen = false;
    mailbox.end("read");
    await done;
    // MUTATION: posted whatever — the call seen on the sibling is told here again.
    expect(posted).toEqual([]);
  });

  it.each(["read", "failed", "bound", "ended"] as const)(
    "a call still unseen after the wait (%s) is posted",
    async outcome => {
      const { noticeLateMissedCall } = load();
      const mailbox = heldRead();
      const done = noticeLateMissedCall(
        { callId: "c2" },
        { mailboxRead: mailbox.mailboxRead, stillUnseen: async () => true, appActive: () => true },
      );
      mailbox.end(outcome);
      await done;
      // MUTATION: a failed read or a passed bound posts nothing — a missed call never told.
      expect(posted).toEqual([expect.stringMatching(NOTICE)]);
      expect(dismissed).toEqual([]);
    },
  );

  it("a second look that fails after the wait posts (a notice too many, never one untold)", async () => {
    const { noticeLateMissedCall } = load();
    await noticeLateMissedCall(
      { callId: "c3" },
      {
        mailboxRead: async () => "bound",
        stillUnseen: async () => {
          throw new Error("closed");
        },
        appActive: () => true,
      },
    );
    expect(posted).toEqual([expect.stringMatching(NOTICE)]);
  });

  it("behind the front (or headless) the wait is short: the OS may not leave the long one", async () => {
    const { noticeLateMissedCall, LATE_MISSED_NOTICE_BACKGROUND_BOUND_MS } = load();
    const mailbox = heldRead();
    const done = noticeLateMissedCall(
      { callId: "c4" },
      { mailboxRead: mailbox.mailboxRead, stillUnseen: async () => true, appActive: () => false },
    );
    // MUTATION: the long bound behind — iOS suspends the app inside it, the call goes untold.
    expect(mailbox.asked).toEqual([LATE_MISSED_NOTICE_BACKGROUND_BOUND_MS]);
    expect(LATE_MISSED_NOTICE_BACKGROUND_BOUND_MS).toBeLessThanOrEqual(3_000);
    mailbox.end("bound");
    await done;
    expect(posted).toEqual([expect.stringMatching(NOTICE)]);
  });

  describe("as jobs of the stack (lateMissedNotices)", () => {
    type Lifetime = import("@/infrastructure/infraLifetime").InfraLifetime;
    function stack(read: (lifetime: Lifetime) => Promise<"read" | "failed" | "bound" | "ended">) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { InfraLifetime } =
        require("@/infrastructure/infraLifetime") as typeof import("@/infrastructure/infraLifetime");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { lateMissedNotices } =
        require("@/calling/lateMissedNotices") as typeof import("@/calling/lateMissedNotices");
      const lifetime = new InfraLifetime();
      const orRunning: boolean[] = [];
      const notices = lateMissedNotices({
        lifetime,
        mailboxRead: (_bound, running) => {
          orRunning.push(running);
          return read(lifetime);
        },
        stillUnseen: async () => true,
        appActive: () => false,
        onFailure: () => undefined,
      });
      return { lifetime, notices, orRunning };
    }

    it("a ring recorded while the stack closes is posted at once, never left untold", async () => {
      const { lifetime, notices } = stack(() => new Promise(() => undefined));
      lifetime.close();
      // MUTATION: started as a job — `infra.job_not_started`, and the call is never told.
      await notices.notice({ callId: "c5" });
      expect(posted).toEqual([expect.stringMatching(NOTICE)]);
    });

    it("answers its job, and `settled` waits for every notice still waiting", async () => {
      let end!: (o: "read") => void;
      const { notices, orRunning } = stack(() => new Promise(r => (end = r)));
      const job = notices.notice({ callId: "c6" }, { orRunning: true });
      let settled = false;
      const all = notices.settled().then(() => (settled = true));
      await new Promise(r => setImmediate(r));
      expect(settled).toBe(false);
      expect(posted).toEqual([]);
      expect(orRunning).toEqual([true]);
      end("read");
      await job;
      await all;
      // MUTATION: not tracked — the headless run's stack goes before the notice posts.
      expect(settled).toBe(true);
      expect(posted).toEqual([expect.stringMatching(NOTICE)]);
    });

    it("the stack's quiesce waits for the job; its end ends the wait and the call is posted", async () => {
      // As the root's wait: `lifetime.wait`, which the stack's end ends.
      const { lifetime, notices } = stack(async l => {
        await l.wait(() => () => undefined, 60_000);
        return "ended";
      });
      const job = notices.notice({ callId: "c7" });
      await new Promise(r => setImmediate(r));
      lifetime.close();
      await lifetime.idle(1_000);
      await job;
      expect(posted).toEqual([expect.stringMatching(NOTICE)]);
    });

    it("a held notice (a ring end's word) is a job `settled` waits for, as the late ones", async () => {
      // The ring the caller's ring end stopped: its notice waits for the account's word. An
      // Android headless run awaits `settled` before its task ends.
      const { lifetime, notices } = stack(async () => "read");
      let word!: () => void;
      const gone: boolean[] = [];
      const job = notices.hold(async stackGone => {
        await new Promise<void>(r => (word = r));
        gone.push(stackGone());
      });
      let settled = false;
      const all = notices.settled().then(() => (settled = true));
      await new Promise(r => setImmediate(r));
      // MUTATION: untracked — the headless run ends its task before the held notice is posted.
      expect(settled).toBe(false);
      lifetime.close();
      word();
      await job;
      await all;
      expect(settled).toBe(true);
      // The work learns its stack is gone: it writes nothing into it any more.
      expect(gone).toEqual([true]);
    });

    it("a notice held while the stack closes runs at once, never left untold", async () => {
      const { lifetime, notices } = stack(() => new Promise(() => undefined));
      lifetime.close();
      let ran = false;
      // MUTATION: started as a job — `infra.job_not_started`, and the call is never told.
      await notices.hold(async () => {
        ran = true;
      });
      expect(ran).toBe(true);
    });
  });

  it("the late paths defer through the stack; a live missed ring is told at once", () => {
    const manager = read("src/calling/managers/CallManager.ts");
    const unseated = manager.slice(
      manager.indexOf("private async recordUnseatedMissed"),
      manager.indexOf("markCallIdCancelled(callId: string)"),
    );
    // MUTATION: the dropGuard's late ring posts at once — the flash seen on a phone.
    expect(unseated).toContain("infra.noticeLateMissedCall(");
    // Behind the front, iOS time is held on the job.
    // MUTATION: not held — the app is suspended inside the wait and the call goes untold.
    expect(unseated).toMatch(
      /holdBackgroundTimeUntil\(\s*"missed-call-notice",\s*infra\.noticeLateMissedCall\(/,
    );
    expect(manager).not.toContain("noticeMissedCallUnlessSeen(");
    // Every ring the headless judge records missed is past its window.
    const headless = read("src/calling/delivery/headlessRingWiring.ts");
    // Not awaited inside the page (it waits for its own pull's tip); the headless run awaits it.
    expect(headless).toMatch(
      /noticeMissed: n => \{\s*void infra\.noticeLateMissedCall\(n, \{ orRunning: true \}\);/,
    );
    const deps = read("src/infrastructure/delivery/headlessMailboxPullDeps.ts");
    expect(
      deps.match(/lateNoticesSettled: \(\) => infra\.lateMissedNoticesSettled\(\)/g),
    ).toHaveLength(2);
    expect(headless).not.toContain("noticeMissedCallUnlessSeen(");
    // A ring that was seated here (it rang live) and was missed: its notice is not deferred.
    // MUTATION: deferred too — a ring the person could have answered is told up to 15 s late.
    const service = read("src/calling/services/CallHistoryService.ts");
    expect(service).toMatch(/if \(!word\) \{\s*if \(recorded\.noticeOwed\) await notice\(\);/);
    expect(service).toMatch(/const notice = \(\) =>\s*noticeMissedCallUnlessSeen\(/);
    expect(service).not.toContain("noticeLateMissedCall");
    // A ring its caller's ring end stopped: the row now, the notice held on the stack (the
    // headless run awaits it with the late ones) and on the OS's background time.
    // MUTATION: not held — iOS suspends the app inside the word's wait and the call goes untold.
    expect(service).toMatch(/const held = infra\.holdMissedNotice\(/);
    expect(service).toMatch(/holdBackgroundTimeUntil\("missed-call-notice", held,/);
    expect(read("src/infrastructure/CompositionRoot.ts")).toContain(
      "holdMissedNotice: work => lateNotices.hold(work),",
    );
  });

  it("the stack's seam waits on the puller's next read, bounded, ended with the stack", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    const seam = root.slice(
      root.indexOf("const waitForMailboxRead"),
      root.indexOf("const lateNotices = lateMissedNotices("),
    );
    // MUTATION: a timer of its own — a stack torn down keeps the wait (and the post) alive.
    expect(seam).toContain("lifetime.wait(");
    expect(seam).toContain("delivery.puller.onNextRead(");
    // A push wake pulls by its own way: asked only while the device acts.
    expect(seam).toMatch(
      /if \(membership\.acting\(\)\) void delivery\.puller\.pullSaid\("late_ring"\)/,
    );
    // The notices are jobs of the stack (`lateMissedNotices`), on its own lifetime.
    expect(root).toMatch(/const lateNotices = lateMissedNotices\(\{\s*lifetime,/);
    expect(root).toContain("lateMissedNoticesSettled: () => lateNotices.settled(),");
  });
});

// ---------------------------------------------------------------------------
// MailboxPuller.onNextRead, over a scripted server
// ---------------------------------------------------------------------------

const MAILBOX = "0123456789abcdef0123456789abcdef";

interface Page {
  more: boolean;
  seqs: number[];
}

function puller(opts: {
  pages: Array<Page | Error>;
  registered?: boolean;
  passesSettled?: () => Promise<void>;
}) {
  const row = { mailbox_id: MAILBOX, after_seq: 0, acked_through: 0 };
  const pageAsks: Array<() => void> = [];
  let gate: Promise<void> | null = null;
  const deps = {
    rpc: {
      invoke: async (method: string) => {
        if (method === "mailbox.ack") return {};
        if (gate) await gate;
        const next = opts.pages.shift();
        pageAsks.forEach(f => f());
        if (!next)
          return {
            mailbox_id: MAILBOX,
            deposits: [],
            pruned_below: 0,
            next_seq: row.after_seq + 1,
            more: false,
          };
        if (next instanceof Error) throw next;
        return {
          mailbox_id: MAILBOX,
          deposits: next.seqs.map(seq => ({
            seq,
            blob: "x",
            deposited_min: 1,
            door_kind: "contact",
            deposit_id: seq.toString(16).padStart(32, "0"),
          })),
          pruned_below: 0,
          next_seq: (next.seqs[next.seqs.length - 1] ?? row.after_seq) + 1,
          more: next.more,
        };
      },
    },
    networkBack: () => undefined,
    db: { runInTransaction: <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
    state: {
      current: async () => (opts.registered === false ? null : { ...row }),
      advance: async (_tx: unknown, _id: string, seq: number) => {
        row.after_seq = Math.max(row.after_seq, seq);
      },
      acknowledged: async (_tx: unknown, _id: string, through: number) => {
        row.acked_through = Math.max(row.acked_through, through);
      },
      register: async () => undefined,
      recordLoss: async () => undefined,
    },
    pipeline: {
      processPage: async (_id: string, deposits: Array<{ seq: number }>) =>
        deposits[deposits.length - 1].seq,
      serverAnswered: () => undefined,
    },
    waiting: {
      heldInWindow: async () => [],
      releasesOwed: async () => [],
      releasesSent: async () => undefined,
      releasesDue: async () => ({ count: 0, oldestMs: null }),
    },
    peekPublicKey: async () => "peek",
    emitter: { emit: () => undefined },
    passesSettled: opts.passesSettled,
  } as unknown as MailboxPullerDeps;
  return {
    puller: new MailboxPuller(deps),
    /** Holds every page request until `release` runs. */
    hold() {
      let release!: () => void;
      gate = new Promise<void>(r => (release = r));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

describe("MailboxPuller.onNextRead", () => {
  it("is settled by a read to the tip whose last page was asked for after it, not by one asked before", async () => {
    const h = puller({
      pages: [
        { more: false, seqs: [1] },
        { more: false, seqs: [2] },
      ],
    });
    const release = h.hold();
    // A pull whose (only) page request is already on its way when the waiter asks.
    const first = h.puller.pull("register");
    await new Promise(r => setImmediate(r));
    const outcomes: string[] = [];
    h.puller.onNextRead(o => outcomes.push(o));
    // The waiter asks for its own read, which joins the running one as a rerun.
    const second = h.puller.pull("late_ring");
    release();
    await first;
    await second;
    // MUTATION: settled by the page asked for before it — what was deposited just before the
    //   late ring (a sibling's calls.seen) may not be read yet, and the notice is posted.
    expect(outcomes).toEqual(["read"]);
  });

  it("is not settled by the first read when it never reruns: it waits (the caller's bound posts)", async () => {
    const h = puller({ pages: [{ more: false, seqs: [1] }] });
    const release = h.hold();
    const first = h.puller.pull("push");
    await new Promise(r => setImmediate(r));
    const outcomes: string[] = [];
    h.puller.onNextRead(o => outcomes.push(o));
    release();
    await first;
    expect(outcomes).toEqual([]);
    // The stack ends: the waiter hears it.
    await h.puller.stop();
    expect(outcomes).toEqual(["stopped"]);
  });

  it("orRunning: a ring from a page of the running pull is settled at that pull's tip", async () => {
    const h = puller({ pages: [{ more: false, seqs: [1] }] });
    const release = h.hold();
    const first = h.puller.pull("push");
    await new Promise(r => setImmediate(r));
    const outcomes: string[] = [];
    h.puller.onNextRead(o => outcomes.push(o), { orRunning: true });
    release();
    await first;
    // MUTATION: strict — the headless task's late ring waits out its bound behind its own pull.
    expect(outcomes).toEqual(["read"]);
    // With no pull running, it waits for the next one as ever.
    const later: string[] = [];
    h.puller.onNextRead(o => later.push(o), { orRunning: true });
    await new Promise(r => setImmediate(r));
    expect(later).toEqual([]);
  });

  it("a read is heard only after the retry passes its pages asked for", async () => {
    let endPasses!: () => void;
    const passes = new Promise<void>(r => (endPasses = r));
    const h = puller({ pages: [{ more: false, seqs: [1] }], passesSettled: () => passes });
    const outcomes: string[] = [];
    h.puller.onNextRead(o => outcomes.push(o));
    await h.puller.pull("late_ring");
    // MUTATION: heard at the tip — a calls.seen held for the pass applies after the notice posts.
    expect(outcomes).toEqual([]);
    endPasses();
    await passes;
    await new Promise(r => setImmediate(r));
    expect(outcomes).toEqual(["read"]);
  });

  it("a read that fails settles it as failed", async () => {
    const h = puller({ pages: [new Error("socket dropped")] });
    const outcomes: string[] = [];
    h.puller.onNextRead(o => outcomes.push(o));
    await expect(h.puller.pull("late_ring")).rejects.toThrow("socket dropped");
    // MUTATION: not told — the notice waits out its bound for a pull that may not come again.
    expect(outcomes).toEqual(["failed"]);
  });

  it("a device not registered yet reads nothing and settles nothing", async () => {
    const h = puller({ pages: [], registered: false });
    const outcomes: string[] = [];
    h.puller.onNextRead(o => outcomes.push(o));
    await h.puller.pull("late_ring");
    // MUTATION: settled as read — the iPhone's late ring posts before its register pull reads
    //   the sibling's calls.seen.
    expect(outcomes).toEqual([]);
  });

  it("a read of several pages settles it at the tip, once", async () => {
    const h = puller({
      pages: [
        { more: true, seqs: [1] },
        { more: false, seqs: [2] },
      ],
    });
    const outcomes: string[] = [];
    const off = h.puller.onNextRead(o => outcomes.push(o));
    await h.puller.pull("late_ring");
    await h.puller.pull("interval");
    expect(outcomes).toEqual(["read"]);
    off();
  });
});

// ---------------------------------------------------------------------------
// The boot purge's failure, by kind
// ---------------------------------------------------------------------------

describe("the boot purge of calls seen elsewhere says why it failed", () => {
  beforeEach(() => jest.resetModules());

  function load(fail: unknown) {
    const warn = jest.fn();
    jest.doMock("@/infrastructure/logger", () => ({
      logger: { error: jest.fn(), warn, info: jest.fn(), debug: jest.fn() },
    }));
    jest.doMock("@/calling/missedCallNotice", () => ({}));
    jest.doMock("@/infrastructure/CompositionRoot", () => ({
      getLocalFirstInfra: () => ({ db: { runInTransaction: () => Promise.reject(fail) } }),
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const service =
      require("@/calling/services/CallHistoryService") as typeof import("@/calling/services/CallHistoryService");
    return { service, warn };
  }

  it.each([
    [new Error("no such table: calls_seen_elsewhere"), "missing_table"],
    [new Error("database is locked"), "locked"],
    [new Error("[LocalDb] not initialized"), "closed"],
    [new Error("Access to closed resource"), "closed"],
    [new Error("something else"), "other"],
    ["not an error", "other"],
  ])("%s → %s", async (err, kind) => {
    const { service, warn } = load(err);
    await service.purgeExpiredCallsSeenElsewhere();
    // MUTATION: the name alone — `{"error":"Error"}` says nothing of the cause (the Pixel).
    expect(warn).toHaveBeenCalledWith(
      "call.seen_elsewhere_purge_failed",
      expect.objectContaining({ kind }),
    );
    // MUTATION: the message logged — the statement's text in the log.
    const fields = JSON.stringify(warn.mock.calls[0][1]);
    if (err instanceof Error) expect(fields).not.toContain(err.message);
  });
});
