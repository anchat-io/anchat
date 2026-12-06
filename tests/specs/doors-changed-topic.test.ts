/**
 * A contact's doors changed on ONE topic, `DOORS_CHANGED` with `{ userId }`, raised by
 * the door keeper and heard by the deposit scheduler (wireDelivery). Seen on a
 * phone: a hand-over raised `doors_changed:<user>`, which nothing listened to, so the
 * messages that waited for a door through a block stayed after the unblock.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DOORS_CHANGED, emitDoorsChanged } from "@/infrastructure/delivery/doorKeeper";
import { DOORS_CHANGED as SCHEDULER_TOPIC } from "@/infrastructure/delivery/DepositScheduler";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe("a contact's doors changed", () => {
  it("is raised as the scheduler's topic, naming the contact", () => {
    const emitted: Array<{ topic: string; payload: unknown }> = [];
    emitDoorsChanged({ emit: (topic, payload) => emitted.push({ topic, payload }) }, "bob");
    expect(SCHEDULER_TOPIC).toBe(DOORS_CHANGED);
    expect(emitted).toEqual([{ topic: DOORS_CHANGED, payload: { userId: "bob" } }]);
  });

  it("every raiser goes through emitDoorsChanged and the scheduler hears that topic", () => {
    const keeper = read("src/infrastructure/delivery/doorKeeper.ts");
    const handover = keeper.slice(keeper.indexOf('type: "door.handover"'));
    // MUTATION: the per-user topic back — the hand-over wakes nothing.
    expect(handover).toMatch(/emitDoorsChanged\(tx, sender\.userId\)/);
    // A door a group's box or rejoin request brought (the pair-door adapter).
    expect(read("src/infrastructure/grouplog/pairDoors.ts")).toMatch(
      /emitDoorsChanged\(tx, peer\)/,
    );
    expect(read("src/infrastructure/delivery/wireDelivery.ts")).toMatch(
      /emitter\.on\(DOORS_CHANGED,/,
    );
  });

  it("no source raises or hears a per-user doors topic", () => {
    for (const file of sources(join(ROOT, "src"))) {
      expect([file, readFileSync(file, "utf8").includes("doors_changed:")]).toEqual([file, false]);
    }
  });
});
