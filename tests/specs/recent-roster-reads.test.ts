/**
 * What a seal may lean on instead of reading a peer's roster again: a read that BEGAN a few
 * seconds ago, verified a roster with the pinned anchor and no stall, left the copy level with
 * the announcement, and is still the copy held. Each test is one way a read must NOT stand in.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { RecentRosterReads } from "@/infrastructure/crypto/RecentRosterReads";

const PEER = "peer";
const OK: RefreshPeerTrustResult = { anchor: "matched", roster: "accepted", rosterVersion: 3 };
const LEVEL = { roster_version: 3, announced_version: 3 };

function reads(start = 1_000_000) {
  const clock = { ms: start };
  return { clock, recent: new RecentRosterReads(5_000, () => clock.ms) };
}

describe("a verified read stands in for a few seconds", () => {
  it("covers the same copy inside the window", () => {
    const { clock, recent } = reads();
    const began = recent.stamp();
    recent.noteRefresh(PEER, OK, LEVEL, began);
    clock.ms += 4_000;
    expect(recent.covers(PEER, LEVEL)).toBe(true);
  });

  it("is measured from when the read began, not when it answered", () => {
    const { clock, recent } = reads();
    const began = recent.stamp();
    // A slow answer: four seconds on the wire.
    clock.ms += 4_000;
    recent.noteRefresh(PEER, OK, LEVEL, began);
    clock.ms += 1_500;
    // MUTATION: stamped at the answer — still covered 5.5 s after the read was asked.
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });

  it("a clock that steps back does not stretch the window", () => {
    const { clock, recent } = reads();
    recent.noteRefresh(PEER, OK, LEVEL, recent.stamp());
    // The device clock is set back an hour.
    clock.ms -= 60 * 60 * 1000;
    // MUTATION: only `age > windowMs` — the read stays good for the hour the clock lost.
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });

  it("a read whose start is ahead of the clock at its answer is not noted", () => {
    const { clock, recent } = reads();
    const began = recent.stamp();
    clock.ms -= 10_000;
    recent.noteRefresh(PEER, OK, LEVEL, began);
    clock.ms += 10_000;
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });
});

describe("what never stands in", () => {
  it("a copy whose version moved since the read", () => {
    const { recent } = reads();
    recent.noteRefresh(PEER, OK, LEVEL, recent.stamp());
    // Another read since stored a newer roster, level with its announcement.
    // MUTATION: the version not compared — the seal goes out on a list it never saw verified.
    expect(recent.covers(PEER, { roster_version: 4, announced_version: 4 })).toBe(false);
  });

  it("a copy behind a newer announcement", () => {
    const { recent } = reads();
    recent.noteRefresh(PEER, OK, LEVEL, recent.stamp());
    expect(recent.covers(PEER, { roster_version: 3, announced_version: 4 })).toBe(false);
  });

  it("a read that left the copy behind its announcement", () => {
    const { recent } = reads();
    // MUTATION: noted anyway — the next seal skips the read that would catch up.
    recent.noteRefresh(PEER, OK, { roster_version: 3, announced_version: 4 }, recent.stamp());
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });

  it("a stalled roster", () => {
    const { recent } = reads();
    // MUTATION: `stalled` ignored — a roster past its expiry, what a withheld revocation looks like.
    recent.noteRefresh(PEER, { ...OK, stalled: true }, LEVEL, recent.stamp());
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });

  it("a substituted anchor", () => {
    const { recent } = reads();
    // MUTATION: the anchor ignored — a roster read under another account key.
    recent.noteRefresh(PEER, { ...OK, anchor: "substituted" }, LEVEL, recent.stamp());
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });

  it("a read that verified nothing, which also forgets the read before it", () => {
    const { recent } = reads();
    recent.noteRefresh(PEER, OK, LEVEL, recent.stamp());
    recent.noteRefresh(
      PEER,
      { anchor: "matched", roster: "refused", rosterVersion: null },
      LEVEL,
      recent.stamp(),
    );
    expect(recent.covers(PEER, LEVEL)).toBe(false);
  });
});

describe("the app's own wiring", () => {
  const read = (file: string) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

  it("the sender-trust refresh notes what it read, stamped before it asked", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    const refresh = root.slice(root.indexOf("const senderTrust = new SenderTrustRefresher({"));
    const body = refresh.slice(0, refresh.indexOf("reopen: async"));
    // MUTATION: the note removed — an admin's want to a requester reads the roster twice more.
    expect(body).toMatch(
      /const began = recentRosterReads\.stamp\(\);\s*const result = await refreshPeerTrustCoalesced\(userId\);[\s\S]*recentRosterReads\.noteRefresh\(\s*userId,\s*result,[\s\S]*began,\s*\)/,
    );
  });

  it("the seal and the address both stamp before they refresh", () => {
    const targets = read("src/infrastructure/crypto/directTargets.ts");
    expect(targets.match(/recentRosterReads\.stamp\(\)/g)).toHaveLength(2);
    expect(targets.match(/recentRosterReads\.noteRefresh\(/g)).toHaveLength(2);
  });
});
