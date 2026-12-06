/**
 * The sessions a device keeps with one peer device (migration 0071).
 *
 * One active — the session it sends on — and a bounded few retained to read
 * with. What each rule prevents is written next to it; the end-to-end case
 * (two devices starting sessions with each other at once) lives in
 * direct-message-v2.test.ts.
 */
import {
  KEEP_RETAINED,
  RatchetSessionRepository,
  type RatchetSessionWrite,
} from "@/data/repositories/RatchetSessionRepository";
import { ConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const PEER = "bob";
const DEVICE = "android-1";

let db: TestDb;
let repo: RatchetSessionRepository;

beforeEach(() => {
  db = makeTestDb();
  repo = new RatchetSessionRepository(db as never);
});
afterEach(() => db.close());

function row(sessionId: string, updatedAt = "2026-09-24T12:00:00.000Z"): RatchetSessionWrite {
  return {
    peer_user_id: PEER,
    peer_device_id: DEVICE,
    session_id: sessionId,
    handshake_id: null,
    sealed_state: `state-${sessionId}`,
    sealed_header_keys: `keys-${sessionId}`,
    send_highwater: 0,
    updated_at: updatedAt,
  };
}

async function sessions(): Promise<Array<[string, number]>> {
  return (await repo.listForPeer(PEER, "fresh")).map(r => [r.session_id, r.active]);
}

async function arrive(sessionId: string, updatedAt?: string): Promise<void> {
  // A handshake: stored beside what is there, then answered on.
  await repo.saveReceived(row(sessionId, updatedAt), "new", db.tx());
  await repo.activate(PEER, DEVICE, sessionId, db.tx());
}

describe("a device's sessions with one peer device", () => {
  it("keeps the session it replaced, to read with", async () => {
    await repo.saveSend(row("s-mine"), "absent", db.tx());
    await arrive("s-theirs");
    // Before 0071 the handshake overwrote s-mine — and envelopes the peer had
    // already sealed under it could never open again.
    expect(await sessions()).toEqual([
      ["s-theirs", 1],
      ["s-mine", 0],
    ]);
    expect((await repo.find(PEER, DEVICE, "fresh"))!.session_id).toBe("s-theirs");
  });

  it("answers on the session the peer last wrote on", async () => {
    await repo.saveSend(row("s-mine"), "absent", db.tx());
    await arrive("s-theirs");
    // A message arrives on the retained one: that is where the peer is.
    const mine = (await repo.findSession(PEER, DEVICE, "s-mine", "fresh"))!;
    await repo.saveReceived(
      row("s-mine"),
      { sessionId: "s-mine", version: mine.row_version },
      db.tx(),
    );
    await repo.activate(PEER, DEVICE, "s-mine", db.tx());
    expect((await repo.find(PEER, DEVICE, "fresh"))!.session_id).toBe("s-mine");
  });

  it("never has two active sessions with one device", async () => {
    await repo.saveSend(row("s-1"), "absent", db.tx());
    // A second send starting a session of its own finds one active and starts over.
    await expect(repo.saveSend(row("s-2"), "absent", db.tx())).rejects.toBeInstanceOf(
      ConcurrentStateWrite,
    );
    const active = (await sessions()).filter(([, a]) => a === 1);
    expect(active).toHaveLength(1);
  });

  it("refuses to store one handshake's session twice", async () => {
    await repo.saveReceived(row("s-1"), "new", db.tx());
    await expect(repo.saveReceived(row("s-1"), "new", db.tx())).rejects.toBeInstanceOf(
      ConcurrentStateWrite,
    );
  });

  it(`keeps at most ${KEEP_RETAINED} retained, dropping the oldest`, async () => {
    await repo.saveSend(row("s-0", "2026-09-24T10:00:00.000Z"), "absent", db.tx());
    for (let i = 1; i <= KEEP_RETAINED + 2; i++) {
      await arrive(`s-${i}`, `2026-09-24T10:0${i}:00.000Z`);
    }
    const held = await sessions();
    expect(held.filter(([, a]) => a === 0)).toHaveLength(KEEP_RETAINED);
    // The newest is active; the two oldest went.
    expect(held[0]).toEqual([`s-${KEEP_RETAINED + 2}`, 1]);
    expect(held.map(([id]) => id)).not.toContain("s-0");
    expect(held.map(([id]) => id)).not.toContain("s-1");
  });

  it("retires the active session without losing it (the archive reset)", async () => {
    await repo.saveSend(row("s-1"), "absent", db.tx());
    await repo.retireActive(PEER, DEVICE, db.tx());
    // Nothing to send on — the next send starts a new session with a handshake —
    // but the old one still reads what the peer already sealed under it.
    expect(await repo.find(PEER, DEVICE, "fresh")).toBeNull();
    expect(await repo.findSession(PEER, DEVICE, "s-1", "fresh")).not.toBeNull();
    await repo.saveSend(row("s-2"), "absent", db.tx());
    expect(await sessions()).toEqual([
      ["s-2", 1],
      ["s-1", 0],
    ]);
  });

  it("forgets only the session that failed its proof", async () => {
    await repo.saveSend(row("s-good"), "absent", db.tx());
    await arrive("s-bad");
    await repo.deleteSession(PEER, DEVICE, "s-bad", db.tx());
    expect(await sessions()).toEqual([["s-good", 0]]);
  });

  it("forgets every session with a device its account removed", async () => {
    await repo.saveSend(row("s-1"), "absent", db.tx());
    await arrive("s-2");
    await repo.deleteForPeerExcept(PEER, ["some-other-device"], db.tx());
    expect(await sessions()).toEqual([]);
  });

  it("drops retained sessions nobody wrote on for a month, never the active one", async () => {
    // Kept past that, a retained session only holds keys a stale copy of it
    // could use.
    await repo.saveSend(row("s-old", "2026-08-01T00:00:00.000Z"), "absent", db.tx());
    await arrive("s-recent", "2026-09-20T00:00:00.000Z");
    await arrive("s-active", "2026-08-02T00:00:00.000Z");
    const pruned = await repo.pruneRetainedIdle("2026-08-25T00:00:00.000Z", db.tx());
    expect(pruned).toBe(1);
    // The active session is older than the cutoff too, and stays.
    expect(await sessions()).toEqual([
      ["s-active", 1],
      ["s-recent", 0],
    ]);
  });

  it("names the active session for the sender-key bookkeeping", async () => {
    await repo.saveSend(row("s-1"), "absent", db.tx());
    await arrive("s-2");
    expect(await repo.sessionIdsFor([PEER], "fresh")).toEqual(
      new Map([[`${PEER}:${DEVICE}`, "s-2"]]),
    );
  });
});
