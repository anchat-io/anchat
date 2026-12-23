/**
 * The own-copy runner is wired where the stack runs (`DepositScheduler`'s own copies apart from
 * their rows): started with the outbox once the relations stand, woken at the unlock, at the
 * connection's return and when a delete's erase ended copies; held while the socket is down;
 * counted by the drain before the app sleeps.
 *
 * Read from the source, as `door-keeper-wiring.test.ts` reads the door pass's wiring: the
 * composition root cannot be built in a spec.
 */
import { readFileSync } from "fs";
import { join } from "path";

const SRC = join(__dirname, "..", "..", "src");
const root = readFileSync(join(SRC, "infrastructure", "CompositionRoot.ts"), "utf8");
const wire = readFileSync(join(SRC, "infrastructure", "delivery", "wireDelivery.ts"), "utf8");

const near = (text: string, marker: string, span = 900): string => {
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`not found: ${marker}`);
  return text.slice(at, at + span);
};

describe("the own-copy runner's wiring", () => {
  it("starts with the outbox, once the relations stand, as a job of the stack", () => {
    const start = near(root, "await outboxFlusher.start();");
    // MUTATION (not started): a copy left by a kill reaches the other phone only at a door.
    expect(start).toContain('"delivery.own_copies_start"');
    expect(start).toContain(
      "if (await whenRelationsWired()) await delivery.scheduler.startOwnCopies();",
    );
  });

  it("is woken at the unlock with the outbox's rows that waited for it", () => {
    const unlock = near(root, "registerReopenJob(REOPEN_JOBS.historyWaits", 400);
    // MUTATION (not woken): an own copy that met the closed vault waits out its recheck.
    expect(unlock).toContain("delivery.scheduler.historyUnlocked();");
  });

  it("is held while the socket is down and woken at its return", () => {
    expect(root).toContain('connected: () => rpc.getConnectionState() === "connected",');
    expect(wire).toContain("connected: input.connected,");
    const connect = near(root, "const unwireMailboxConnect = rpc.onStateChange");
    // MUTATION (not woken, or only while acting): the copies held while it was down, or while the
    //   session was briefly unbound, wait for their next due time.
    expect(connect).toContain('if (state === "connected") delivery.scheduler.connectionBack();');
    expect(connect.indexOf("connectionBack")).toBeLessThan(connect.indexOf("membership.acting()"));
  });

  it("is counted by the drain before the app sleeps", () => {
    // MUTATION (not passed): leaving the app right after a send suspends it before they go.
    expect(root).toContain("ownCopiesGoing: () => delivery.scheduler.ownCopiesGoing(),");
  });

  it("is woken when a delete's erase ended own copies, and the listener ends with the stack", () => {
    expect(wire).toContain("input.emitter.on(OWN_COPIES_ENDED, () => scheduler.kickOwnCopies())");
    expect(wire).toContain("offOwnCopiesEnded();");
  });
});
