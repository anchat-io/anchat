/**
 * Every consumer of the door sockets reaches them with what its requests are for: the pool
 * itself goes only to the consumers that name a class on every call (the door reads, the sender
 * rosters, the prekey drain), and every other one is handed the pool with its class fixed. The
 * person's waits (a call, a friend code, a search, a payment's recipient check, a friend reached
 * again) are interactive; presence, profiles and the passes are not.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = readFileSync(
  join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
  "utf8",
);

/** The text from `from` to the next `to` after it. */
function between(from: string, to: string): string {
  const at = root.indexOf(from);
  expect(at).toBeGreaterThanOrEqual(0);
  return root.slice(at, root.indexOf(to, at));
}

describe("the door sockets' consumers, by class", () => {
  it("the pool itself goes only to the consumers that name a class on every call", () => {
    const raw = [...root.matchAll(/^.*delivery\.pool\b.*$/gm)].map(m => m[0].trim());
    for (const line of raw) {
      // MUTATION: presence handed `delivery.pool` itself — its polls ride unclassified.
      expect(line).toMatch(
        /^(caller: delivery\.pool,|tokens: delivery\.pool,|.*doorCallerFor\(delivery\.pool, |delivery\.pool\.callWithToken\(token, op, payload, \{)/,
      );
    }
  });

  it("presence and profiles can wait; a call's frames and capabilities are the person's", () => {
    expect(between("const backgroundDoors =", ";")).toContain(
      'doorCallerFor(delivery.pool, "background", "contact")',
    );
    expect(between("const doorCalls = {", "};")).toContain("backgroundDoors.call(");
    // MUTATION: presence wired with the person's caller — eight polls a minute ahead of a message.
    expect(between("presence: new PresenceByDoor(", ")")).toContain("caller: doorCalls");
    expect(root).toContain('pool: doorCallerFor(delivery.pool, "interactive", "contact"),');
    expect(
      [...root.matchAll(/doorCallerFor\(delivery\.pool, "interactive", "cap"\)/g)].length,
    ).toBe(2);
  });

  it("a friend code's check is the person's, read as the friend code's door", () => {
    // MUTATION: read as background — the person's "Add friend" waits behind every other read.
    expect(between("readQrDoor:", "peerTrust:")).toMatch(
      /rosters\.readReplyDoor\(token,\s*\{\s*cls: "interactive",\s*door: "qr"\s*\}\)/,
    );
  });

  it("the search and a friend reached again are the person's; the door pass's reach is not", () => {
    expect(between("introDoors: makeIntroDoorReader({", "usernameTags:")).toContain(
      'cls: "interactive"',
    );
    expect(root).toContain('const findIntroDoorByName = introDoorFinderAs("background");');
    expect(root).toContain('const findIntroDoorNow = introDoorFinderAs("interactive");');
    expect(between("reach: peerUserId =>", "\n")).toContain("findIntroDoorNow");
    expect(between("reconnect: peerUserId =>", "\n")).toContain("findIntroDoorNow");
    // MUTATION: the pass's reach of doorless contacts wired with the person's finder.
    expect(between('step: "reach_doorless",', "},")).toContain("findIntroDoorByName");
  });

  it("a payment's recipient check is the person's; the vanished members' pass is not", () => {
    expect(root).toContain('const askContactLiveness = contactLivenessAs("background");');
    expect(root).toContain('const askContactLivenessNow = contactLivenessAs("interactive");');
    expect(between("contactLiveness:", "\n")).toContain("askContactLivenessNow");
    expect(between("askDoor:", "\n")).toContain("askContactLiveness,");
  });
});
