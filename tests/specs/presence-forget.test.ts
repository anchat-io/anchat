/**
 * Presence this device stopped hearing is forgotten, and said as nothing. After a block the blocker kept seeing the other user
 * "online" until the last heartbeat aged out, then "recently" (seen on a
 * phone): presence the relationship no longer carries.
 */
import { UserRepository } from "@/data/repositories/UserRepositories";
import { getStatusDisplay } from "@/shared/chatUtils";
import { headerPresenceStatus } from "@/presentation/hooks/presenceFreshness";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const colors = { success: "green", textSecondary: "grey" };

describe("getStatusDisplay", () => {
  it("says nothing when nothing is known", () => {
    // MUTATION: falling through to the default says "offline", a fact.
    expect(getStatusDisplay(null, null, colors).label).toBe("");
  });

  it("still says offline for a peer known to be offline", () => {
    expect(getStatusDisplay("OFFLINE", null, colors).label).toBe("offline");
  });
});

describe("headerPresenceStatus", () => {
  const now = Date.parse("2026-10-16T10:00:30.000Z");
  const fresh = "2026-10-16T10:00:00.000Z";

  it("hands the header nothing when nothing is known", () => {
    // The header said "offline" after a block (seen on a phone).
    // MUTATION: collapsing to "OFFLINE" here is the bug itself.
    expect(headerPresenceStatus(false, null, null, now)).toBeNull();
  });

  it("keeps online and offline as they are", () => {
    expect(headerPresenceStatus(false, "ONLINE", fresh, now)).toBe("ONLINE");
    expect(headerPresenceStatus(true, null, null, now)).toBe("ONLINE");
    expect(headerPresenceStatus(false, "OFFLINE", fresh, now)).toBe("OFFLINE");
    // A heartbeat that aged out is offline, not unknown: it says when.
    expect(headerPresenceStatus(false, "ONLINE", "2026-10-16T09:00:00.000Z", now)).toBe("OFFLINE");
  });
});

describe("UserRepository.forgetPresence", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  it("clears status and last seen, leaving the rest of the row", async () => {
    const at = "2026-10-16T10:00:00.000Z";
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, status, last_seen, created_at, updated_at)
         VALUES ('peer', 'peer', 'ONLINE', ?, ?, ?)`,
      )
      .run(at, at, at);
    const emitted: string[] = [];
    f.emitter.on("presence_changed:global", () => void emitted.push("presence"));
    const repo = new UserRepository(f.db as never);
    await f.db.runInTransaction(tx => repo.forgetPresence("peer", tx));
    expect(
      f.raw.prepare(`SELECT username, status, last_seen FROM users WHERE user_id = 'peer'`).get(),
    ).toEqual({ username: "peer", status: null, last_seen: null });
    // The presence loaders re-read on this topic.
    await new Promise(r => setImmediate(r));
    expect(emitted).toEqual(["presence"]);
  });
});
