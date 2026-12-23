/**
 * What keeps an account reachable runs in the app, not only in the tests.
 *
 * `DoorKeeper.rotateIntroIfDue`, `ensurePool`, `ensureOwnDoors`,
 * `handoverPass` (once `renewDue`), `pruneRemovedOwnDoors` (once `rehandAfterRevoke`) and
 * `syncPresenceFlags`
 * were built and tested, and nothing in the app called them: no account ever
 * had an intro door, the directory waited for one for good
 * (`directory.publish_awaits_intro`), and no lookup found anyone. The same
 * round found the account records and the day's tokens started at go-live,
 * where a new account's device is still on its recovery words and the server
 * refuses a session bound to no device (DEVICE_SESSION_REQUIRED), never asked
 * again.
 *
 * Held here, by reading the source:
 * - every public method of DoorKeeper is called somewhere in src/ outside its
 *   own file, or is named below with the method of the class that calls it;
 * - the door pass runs the maintenance steps, starts when the device serves,
 *   and runs again on foreground, on a lost device and on its interval;
 * - the account records and the tokens start when the device serves, never at
 *   go-live.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const KEEPER = "src/infrastructure/delivery/doorKeeper.ts";

/** Public methods only the class itself calls, each with the method that does. */
const CALLED_BY_THE_CLASS: Record<string, string> = {
  expireQrDoors: "fillPool",
  queueStatement: "handoverPass",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const path = join(dir, name);
    if (statSync(join(ROOT, path)).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** The body of `name` in `source`, from its declaration to the next member at the same indent. */
function memberBody(source: string, name: string): string {
  const start = source.search(new RegExp(`\\n {2}(?:private )?(?:async )?${name}\\(`));
  expect(start).toBeGreaterThan(-1);
  const rest = source.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}(?:async |private |get |static )?[A-Za-z]+\(/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("the door keeper is wired", () => {
  const file = read(KEEPER);
  // The class alone: the deps interface above it has members at the same indent.
  const keeper = file.slice(file.indexOf("export class DoorKeeper"));
  const publicMethods = [...keeper.matchAll(/\n {2}(?:async )?([a-z][A-Za-z]+)\(/g)]
    .map(m => m[1])
    .filter(name => !["constructor"].includes(name));
  const others = sourceFiles("src")
    .filter(path => relative(".", path) !== KEEPER && path !== KEEPER)
    .map(path => read(path))
    .join("\n");

  it("finds the maintenance methods it holds (the scan reads the class)", () => {
    for (const method of [
      "ensurePool",
      "ensureOwnDoors",
      "rotateIntroIfDue",
      "handoverPass",
      "revokeUnlistedIssuedDoors",
      "pruneRemovedOwnDoors",
      "syncPresenceFlags",
    ]) {
      expect(publicMethods).toContain(method);
    }
  });

  it("calls every public method from the app, or from the class method named for it", () => {
    const uncalled = publicMethods.filter(method => {
      if (others.includes(`.${method}(`)) return false;
      const caller = CALLED_BY_THE_CLASS[method];
      return !(caller && memberBody(keeper, caller).includes(`this.${method}(`));
    });
    // MUTATION: drop `["intro", doors => doors.rotateIntroIfDue()]` from the pass.
    expect(uncalled).toEqual([]);
  });

  describe("the composition root", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    const pass = root.slice(root.indexOf("const doorPassSteps"), root.indexOf("const doorPass ="));
    const serving = root.slice(
      root.indexOf("const unwireMailboxServing"),
      root.indexOf("const unwireDoorPassOnLostDevice"),
    );
    // The full go-live is `startFull` (a push wake's profile binds and holds,
    // `liveStart.ts`), read up to its session bind.
    const startFullAt = root.indexOf("const startFull = (");
    const goLive = root.slice(startFullAt, root.indexOf('bindSession("live")', startFullAt));

    it.each([
      "ensurePool",
      "ensureOwnDoors",
      "rotateIntroIfDue",
      "handoverPass",
      "revokeUnlistedIssuedDoors",
      "pruneRemovedOwnDoors",
    ])("runs %s in the door pass", method => {
      expect(pass).toContain(`.${method}(`);
    });

    it("runs the pass again on a contact's doors changing, once per burst, by the stack's lifetime", () => {
      const debounce = root.slice(
        root.indexOf("const doorPassDebounced"),
        root.indexOf("const doorPassDebounced") + 300,
      );
      // MUTATION: a raw timer — the pass outlives the stack that closed.
      expect(debounce).toContain("lifetime.after(DOOR_PASS_DEBOUNCE_MS");
      expect(debounce).toContain("doorPass(reason)");
      const onDoors = root.slice(
        root.indexOf("const unwireDoorPassOnDoors"),
        root.indexOf("const unwireDoorPassOnDoors") + 900,
      );
      // MUTATION: not run on DOORS_CHANGED — a statement owed waits up to an hour.
      expect(onDoors).toContain(
        'emitter.on(DOORS_CHANGED, () => doorPassDebounced("doors_changed"))',
      );
      // Torn down with the stack, in the shutdown disposers' form (`name: unwireX,`).
      expect(root).toContain("doorPassOnDoors: unwireDoorPassOnDoors,");
    });

    it("runs the pass, once per burst, when something waits on a contact's door, and when the records turn current", () => {
      const onDoors = root.slice(
        root.indexOf("const unwireDoorPassOnDoors"),
        root.indexOf("const unwireDoorPassOnDoors") + 900,
      );
      // MUTATION (not wired): a held deposit or a waiting copy waits for the hourly pass.
      expect(onDoors).toContain("emitter.on(DOOR_PASS_WANTED");
      // MUTATION (not wired): a sibling of a closed primary keeps no door until the hourly pass.
      expect(onDoors).toContain("emitter.on(ACCOUNT_RECORDS_CURRENT");
      expect(root).toContain('emitter.emit(DOOR_PASS_WANTED, { reason: "sender_waits" })');
      expect(root).toContain('emitter.emit(DOOR_PASS_WANTED, { reason: "copy_waits" })');
      // Never DOORS_CHANGED for a wait: that wakes the waiting rows, which would wait again.
      const sender = root.slice(
        root.indexOf("senderUnknown: senderUserId =>"),
        root.indexOf("senderUnknown: senderUserId =>") + 250,
      );
      expect(sender).not.toContain("emit(DOORS_CHANGED");
      expect(root).toContain("onCurrent: () => emitter.emit(ACCOUNT_RECORDS_CURRENT)");
      // The records are judged on their own topic, never on the whole pass (`onCaughtUp`).
      // MUTATION: on `onCaughtUp` — one feed behind keeps every stand-in duty off all session.
      const caught = root.slice(
        root.indexOf("onCaughtUp: async startedAtIso =>"),
        root.indexOf("onCaughtUp: async startedAtIso =>") + 1_200,
      );
      expect(caught.slice(0, caught.indexOf("onTopicReachedEnd"))).not.toContain(
        "accountRecords.noteCaughtUp()",
      );
      expect(caught).toContain(
        "if (selfUserId && topic === recordsTopic(selfUserId)) accountRecords.noteCaughtUp();",
      );
      expect(root).toContain("doorPassOnWait: unwireDoorPassOnWait,");
      expect(root).toContain("doorPassOnRecords: unwireDoorPassOnRecords,");
      // The keeper is told whether the records are current, and what waits on a door.
      expect(root).toContain("recordsCurrent: () => accountRecords.current()");
      expect(root).toContain("wantsDoor: async peerUserId =>");
    });

    it("prunes a removed own device's doors before the hand-overs, which re-hand each contact once", () => {
      // MUTATION: pruned after the hand-overs — a contact waits an hour for its door, or the
      //   prune hands its own and the contact gets two.
      expect(pass.indexOf(".pruneRemovedOwnDoors(")).toBeGreaterThan(-1);
      expect(pass.indexOf(".pruneRemovedOwnDoors(")).toBeLessThan(pass.indexOf(".handoverPass("));
    });

    it("fills the pool before it takes the own doors from it", () => {
      expect(pass.indexOf(".ensurePool(")).toBeLessThan(pass.indexOf(".ensureOwnDoors("));
    });

    it("starts the records, the tokens and the pass when the device serves, in that order", () => {
      const records = serving.indexOf("accountRecords.start()");
      const tokens = serving.indexOf("directory.start()");
      const doors = serving.indexOf('doorPass("serving")');
      expect(records).toBeGreaterThan(-1);
      // The intro door publishes the directory, which spends a lookup token.
      expect(tokens).toBeGreaterThan(records);
      expect(doors).toBeGreaterThan(tokens);
    });

    it("starts none of them at go-live, where the device may not be bound yet", () => {
      expect(goLive.length).toBeGreaterThan(0);
      // MUTATION: put `accountRecords.start()` back in goLive.
      expect(goLive).not.toContain("accountRecords.start(");
      expect(goLive).not.toContain("directory.start(");
      expect(goLive).not.toContain("doorPass(");
    });

    it("runs the foreground pass on the user's return only, never from a system alert or a picker", () => {
      // MUTATION: `doorPass("foreground")` on every `active` → a permission
      // prompt at signup spends the socket's door.mint frames.
      const start = root.indexOf("const unwireMailboxForeground = onAppStanding(edge => {");
      expect(start).toBeGreaterThan(-1);
      const block = root.slice(start, root.indexOf("\n  });", start));
      // The leave returns before anything of the return runs.
      expect(block).toMatch(/if \(edge === "leave"\) \{[\s\S]*?return;\s*\}/);
      expect(block.indexOf('doorPass("foreground")')).toBeGreaterThan(block.indexOf("return;"));
    });

    it.each(['doorPass("foreground")', 'doorPass("lost_device")', 'doorPass("interval")'])(
      "runs the pass again: %s",
      call => {
        expect(root).toContain(call);
      },
    );

    it("reads Ghost Trail through the caller's transaction, never on the write connection", () => {
      // Every reader of it is inside a transaction (a request,
      // a hand-over, the flags' sync); `db.getFresh` there waited for that very
      // transaction, the request stalled 30 s and failed (db.lane_stalled).
      // The read is the shared `ownGhostTrailOn`, handed the caller's
      // transaction: the helper's only read is `tx.get` on what it is handed.
      // MUTATION: `ghostTrailOn: async () => (await db.getFresh(...))`, or the
      // helper handed the write connection (`{ get: db.getFresh... }`).
      const wiring = root.slice(root.indexOf("ghostTrailOn:"), root.indexOf("republishDirectory:"));
      expect(wiring).toContain("ghostTrailOn: tx => ownGhostTrailOn(tx, deliveryUserId)");
      expect(wiring).not.toMatch(/\bdb\./);
      const helper = readFileSync(join(ROOT, "src/core/use-cases/settings/ghostTrail.ts"), "utf8");
      const own = helper.slice(helper.indexOf("export async function ownGhostTrailOn"));
      expect(own.slice(0, own.indexOf("\n}"))).toContain("await tx.get<");
    });

    it("flags the handed doors when Ghost Trail is toggled", () => {
      const listener = root.slice(root.indexOf("emitter.on(PROFILE_INCOGNITO_CHANGED, () => {"));
      expect(listener.slice(0, 600)).toContain(".syncPresenceFlags()");
    });

    it("a Ghost Trail change that lands before the relations waits for them, never dropped", () => {
      const listener = root.slice(root.indexOf("emitter.on(PROFILE_INCOGNITO_CHANGED, () => {"));
      const body = listener.slice(0, listener.indexOf(".syncPresenceFlags()"));
      // MUTATION: `if (!accountRelations) return;` before any wait — a toggle that lands while
      //   the relations are built is lost, and the doors keep the old flag until the next one.
      const wait = body.indexOf("await whenRelationsWired()");
      expect(wait).toBeGreaterThan(-1);
      expect(body.slice(0, wait)).not.toContain("accountRelations) return");
      expect(body.slice(0, wait)).not.toContain("isMember()");
    });

    it("hides, once the device acts, the doors an earlier build showed to an excepted contact", () => {
      // MUTATION: the pass not wired — an excepted contact keeps seeing us online after the update.
      const start = root.indexOf('"doors.presence_flags_reconcile"');
      expect(start).toBeGreaterThan(-1);
      const before = root.slice(start - 200, start);
      expect(before).toContain("onceActing(");
      expect(root.slice(start, start + 400)).toContain("reconcilePresenceFlagsOnce(");
    });

    it("tears the pass's triggers down with the stack", () => {
      expect(root).toContain("clearInterval(doorPassTimer)");
      expect(root).toContain("doorPassOnLostDevice: unwireDoorPassOnLostDevice");
      expect(root).toContain("ghostTrailFlags: unwireGhostTrailFlags");
    });
  });
});

describe("start-up upkeep waits for the arrived messages", () => {
  const root = read("src/infrastructure/CompositionRoot.ts");
  /** Whether `kick` sits inside an `arrivals.after(` that opens at most `reach` characters before. */
  const behindArrivals = (kick: string, reach = 400): boolean => {
    const at = root.indexOf(kick);
    expect([kick, at]).not.toEqual([kick, -1]);
    return root.slice(Math.max(0, at - reach), at).includes("arrivals.after(");
  };

  it("only work nobody sees waits for the gate: the one-time prekeys and the local clean-ups", () => {
    // MUTATION: one wrap removed — that upkeep's transactions queue ahead of the first page.
    for (const kick of [
      'oneTimePrekeyKeeper.kick("admitted")',
      'oneTimePrekeyKeeper.kick("connect")',
      '"delivery.local_upkeep"',
    ]) {
      expect([kick, behindArrivals(kick)]).toEqual([kick, true]);
    }
  });

  it("every repair of what a person sees runs as it always did, never behind the gate", () => {
    // MUTATION: a visible repair put behind the gate — names, pictures, older messages and the
    //   retries of failed ones arrive later than before.
    for (const kick of [
      'profileDistribution.restoreOwnRootIfMissing("admitted")',
      'groupCards.requestReconcile("admitted")',
      'profileKeyring.request("boot")',
      '"profile.escrow_settle_boot"',
      'profileDistribution.requestReconcile("live")',
      "profileDistribution.relationsWired();",
      "retryEvaluator.kick();",
      '"messages.update_sweep"',
      'owedArchiveOpens.requeue("boot")',
      '"messages.awaiting_key_reconnect"',
      "await outboxFlusher.start();",
      "await syncEngine.start();",
      'bindSession("live");',
      "profileSync.start();",
      "await serveInOrder({",
      "await buildRelations();",
    ]) {
      expect([kick, behindArrivals(kick, 300)]).toEqual([kick, false]);
    }
    // The blocks and conversation reconciles: the stack's jobs, as before.
    // MUTATION: a reconcile handed the gate — a lost newest message or a missed block waits.
    expect(root).not.toContain("upkeepJobs");
    expect(root).toMatch(/wireConversationReconcile\([\s\S]{0,160}?lifetime,\s*\)/);
    expect(root).toMatch(/wireBlocksReconcile\([\s\S]{0,200}?lifetime,\s*\)/);
  });

  it("the expected hold is taken with nothing awaited before the outbox starts; the stack's end drops the queue", () => {
    const expected = root.indexOf('arrivals.hold("expected")');
    const outbox = root.indexOf("await outboxFlusher.start();");
    expect(expected).toBeGreaterThan(-1);
    expect(expected).toBeLessThan(outbox);
    // MUTATION: the mailbox's read awaited in front of the outbox's start.
    expect(root.slice(expected, outbox)).not.toMatch(/\bawait\b/);
    expect(root).toMatch(/lifetime\.close\(\);\s*arrivals\.dispose\(\);/);
  });

  it("the serving run's first pull awaits no clean-up", () => {
    const wiring = read("src/infrastructure/delivery/wireDelivery.ts");
    const firstPull = wiring.slice(
      wiring.indexOf("async firstPull() {"),
      wiring.indexOf("async localUpkeep() {"),
    );
    expect(firstPull).toContain('await puller.pull("register");');
    // MUTATION: the sweep or the prune in the first pull — TURN, the push topic and the door
    //   pass wait behind them.
    expect(firstPull).not.toContain("sweepAwaiting");
    expect(firstPull).not.toContain("seen.prune");
    const upkeep = wiring.slice(wiring.indexOf("async localUpkeep() {"));
    expect(upkeep).toContain("await scheduler.sweepAwaiting();");
    expect(upkeep).toContain("await seen.prune(");
  });

  it("the person's reach and reconnect wait at the door gate", () => {
    expect(root).toContain(
      "reach: peerUserId => reachWhenReady(keeper, peerUserId, findIntroDoorNow)",
    );
    expect(root).toContain(
      "reconnect: peerUserId => reachWhenReady(keeper, peerUserId, findIntroDoorNow)",
    );
  });
});

describe("the first doors and the first page", () => {
  const root = read("src/infrastructure/CompositionRoot.ts");

  it("no page waits for the doors", () => {
    // MUTATION: the page's wait back — every arrived message waits for the mint.
    for (const file of sourceFiles("src")) {
      const text = read(file);
      expect([file, /\bdoorsSettled\b|\bdoorSettled\b/.test(text)]).toEqual([file, false]);
    }
  });

  it("the doors' landing pulls again for a page that stopped for them", () => {
    const fill = root.slice(root.indexOf("const poolFill = new PoolFill({"));
    const ready = fill.slice(fill.indexOf("ready: () => {"), fill.indexOf("\n  });"));
    // MUTATION: not asked — the stopped deposit waits for the next wake or minute.
    expect(ready).toMatch(
      /if \(delivery\.pipeline\.takeStoppedForDoors\(\)\) void delivery\.puller\.pullSaid\("doors"\);/,
    );
    expect(root).toContain(
      "doorsComing: () => accountRelations?.runtime.doors.doorsComing() ?? false,",
    );
  });
});

describe("the group log's start", () => {
  const root = read("src/infrastructure/CompositionRoot.ts");

  it("is asked by the register pull's first round, never by the serving tail", () => {
    // MUTATION: started in the tail — a group's state waits for the whole catch-up.
    expect(root).toContain("firstRoundEnded: () => runGroupLogStart(0),");
    const tail = root.slice(
      root.indexOf("mailboxServed = true;"),
      root.indexOf('logStepFailure("mailbox.serving_failed"'),
    );
    expect(tail).not.toContain("runGroupLogStart(");
  });

  it("runs one start at a time", () => {
    const start = root.slice(root.indexOf("const runGroupLogStart = (attempt: number): void => {"));
    // MUTATION: no guard — two asks close together build two stacks.
    expect(start.slice(0, 600)).toMatch(/if \(groupLogStarting \|\| groupLogStack\) return;/);
  });
});

describe("a person's wait for doors and relations follows the account's socket", () => {
  const root = read("src/infrastructure/CompositionRoot.ts");

  it("the keeper is told whether the socket is open", () => {
    // MUTATION: not passed — an empty pool offline waits for a fill that cannot land.
    expect(root).toContain('connected: () => rpc.getConnectionState() === "connected",');
  });

  it("a change of the socket's state wakes the door gate", () => {
    // MUTATION: the gate not woken — a wait in progress outlives a dropped connection.
    expect(root).toMatch(
      /rpc\.onStateChange\(state => \{\s*startSocket\.seen\(state\);\s*accountRelations\?\.runtime\.doors\.poolChanged\(\);/,
    );
  });

  it("a held group notice is noted only where a group-log start follows", () => {
    // MUTATION: always noted — in a push wake a group's messages wait for a read that never comes.
    expect(root).toContain("attachFollows: () => servingBegun,");
  });
});
