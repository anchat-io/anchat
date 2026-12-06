/**
 * What holds the profile pass's door question
 * to the scheduler's.
 *
 * The pass asks `depositDoor(userId, type)` before it queues profile mail to a contact; the
 * scheduler plans and seals through `pairwiseDoorFor` on its door port. They used to be two rules
 * (the pass asked the roster reader's `readableDoorFor`), and every profile spec stubs the
 * question, so CompositionRoot's one line could say `async () => true` again — or point at another
 * rule, or another door source — and every spec would stay green while the Seeker re-queued its
 * 27 grants per boot. Held here:
 *
 *   1. `depositDoorState` answers by `pairwiseDoorFor`, the scheduler's own rule, and says
 *      `relations-not-wired` by name before the doors exist;
 *   2. CompositionRoot hands the pass `depositDoorState` over `accountRelations.ports.doors` —
 *      the very port `lateBoundPorts` gives the scheduler.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { depositDoorState, pairwiseDoorFor } from "@/infrastructure/delivery/DepositScheduler";
import type { DoorSource, HeldDoor } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";

const reply = { replyDoorToken: "r", replyDoorId: "rd", replyDoorExpiresAtMin: 9 };
const contactDoor: HeldDoor = { doorId: "c", token: "t", expiresMin: 9, handshake: null };
const introDoor: HeldDoor = {
  doorId: "i",
  token: "t",
  expiresMin: 9,
  handshake: { ...reply, paysIntroToken: true },
};

/** A door source that hands `door` and records what it was asked. */
function source(door: HeldDoor | null) {
  const asked: Array<{ userId: string; firstContact: boolean | undefined }> = [];
  const doors: Pick<DoorSource, "openDoorFor"> = {
    openDoorFor: async (userId, opts) => {
      asked.push({ userId, firstContact: opts?.firstContact });
      return door;
    },
  };
  return { doors, asked };
}

afterEach(() => jest.restoreAllMocks());

describe("depositDoorState is the scheduler's rule, asked", () => {
  it.each([
    ["a contact door, a grant", contactDoor, "profile.grant", "open"],
    ["a contact door, a want", contactDoor, "profile.want", "open"],
    // A grant is a first contact's event: an intro door carries it (`isIntroHandshakeEvent`).
    ["an intro door, a grant", introDoor, "profile.grant", "open"],
    // A want or a notice through an intro door is dropped DEPOSIT_KIND_MISPLACED: no door.
    // MUTATION (the reader rule `readableDoorFor`): an intro door is refused for a grant.
    ["an intro door, a want", introDoor, "profile.want", "none"],
    ["an intro door, a notice", introDoor, "profile.changed", "none"],
    ["no door", null, "profile.grant", "none"],
  ] as const)("%s → %s", async (_name, door, type, expected) => {
    const s = source(door);
    expect(await depositDoorState(() => s.doors)("erin", type)).toBe(expected);
    // The same answer the scheduler plans by.
    expect((await pairwiseDoorFor(s.doors, "erin", type)).door !== null).toBe(expected === "open");
  });

  it("asks for a first contact's door exactly when the scheduler does", async () => {
    const s = source(contactDoor);
    await depositDoorState(() => s.doors)("erin", "profile.grant");
    await depositDoorState(() => s.doors)("erin", "profile.want");
    // MUTATION (`firstContact` not passed): a grant is judged by a door the scheduler would not use.
    expect(s.asked).toEqual([
      { userId: "erin", firstContact: true },
      { userId: "erin", firstContact: false },
    ]);
  });

  it("says `relations-not-wired` before the doors exist, never `none`", async () => {
    // MUTATION (an unbuilt source read as `none`): every contact settled door-less at admission.
    expect(await depositDoorState(() => null)("erin", "profile.grant")).toBe("relations-not-wired");
  });

  it("a question logs no copy turned away; the scheduler's refusal is its own", async () => {
    const info = jest.spyOn(logger, "info");
    const s = source(introDoor);
    expect(await depositDoorState(() => s.doors)("erin", "profile.want")).toBe("none");
    expect(info.mock.calls.filter(c => c[0] === "delivery.intro_door_not_for_event")).toEqual([]);
    expect(await pairwiseDoorFor(s.doors, "erin", "profile.want")).toEqual({
      door: null,
      introDoorRefused: true,
    });
  });
});

describe("CompositionRoot asks it on the scheduler's own door port", () => {
  const ROOT = join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts");
  // Whole comment lines removed: a comment may name what it replaced.
  const code = readFileSync(ROOT, "utf8")
    .split("\n")
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

  it("the profile pass's door question is depositDoorState over accountRelations.ports.doors", () => {
    const start = code.indexOf("new ProfileDistribution({");
    expect(start).toBeGreaterThan(-1);
    const construction = code.slice(start, code.indexOf("\n  });", start));
    // MUTATION (`depositDoor: async () => "open"`, or the reader rule, or another door source):
    //   the Seeker's grants are queued again to contacts the plane cannot reach.
    expect(construction).toMatch(
      /depositDoor: depositDoorState\(\(\) => accountRelations\?\.ports\.doors \?\? null\)/,
    );
    expect(construction).toMatch(/relationsWired: \(\) => whenRelationsWired\(\)/);
  });

  it("the scheduler's port is the same object: lateBoundPorts over accountRelations.ports", () => {
    expect(code).toMatch(/ports: lateBoundPorts\(\(\) => accountRelations\?\.ports \?\? null\)/);
  });

  it("the relations being built runs the pass that waited for them", () => {
    const at = code.indexOf("accountRelations = built;");
    expect(at).toBeGreaterThan(-1);
    // MUTATION (not told): a pass that met `relations-not-wired` at admission waits for the next
    //   conversation, door or foreground event.
    expect(code.slice(at, at + 400)).toMatch(/profileDistribution\.relationsWired\(\)/);
  });

  it("a door stored un-settles that account's doors in the pass", () => {
    expect(code).toMatch(
      /emitter\.on\(DOORS_CHANGED, payload => profileDistribution\.doorsChanged\(payload\?\.userId\)\)/,
    );
  });
});
