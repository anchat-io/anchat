/**
 * A `dm.*` row the outbox claimed waits for the relations (`whenRelationsWired`). When the
 * build fails (`mailbox.serving` fails, the device is never admitted) those waiters end
 * `false`, and the row goes back to PENDING instead of sitting INFLIGHT for ever; at shutdown
 * it stays INFLIGHT for the boot to revive (the database may be closing). The composition root
 * is too large to build in a spec, so the wiring is held at the source.
 */
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");
const serving = source.slice(source.indexOf('"mailbox.serving",'));
const deliveries = source.slice(source.indexOf("deliveries: {\n        run: async row"));

describe("the delivery waiters and a relations build that fails", () => {
  it("a failed mailbox.serving ends the waiters", () => {
    const failure = serving.slice(0, serving.indexOf("unwireDoorPassOnLostDevice"));
    // MUTATION: no settle on failure — a claimed row waits on a build that will not come.
    expect(failure).toContain("settleRelationsWaiters(false)");
  });

  it("a row whose waiter ended without shutdown goes back to PENDING, by name on failure", () => {
    const run = deliveries.slice(0, deliveries.indexOf("stop: () =>"));
    // MUTATION: no release — the row stays INFLIGHT until a boot.
    expect(run).toContain('outboxRepo.resetToPending(row.outbox_id, "relations_not_wired")');
    // MUTATION: released at shutdown too — a write to a database that is closing.
    expect(run).toContain("if (deliveriesStopped) return;");
    expect(run).toContain("outbox.release_unwired_failed");
    expect(deliveries.slice(0, 1400)).toContain("deliveriesStopped = true;");
  });
});
