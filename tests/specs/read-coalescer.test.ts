/**
 * A single-row patch that lands while a full read is in flight makes that read
 * run again.
 *
 * The bug: a message was taken back while the chat's mount read was in flight.
 * The patch for the deletion dropped the row, then the mount read - begun before
 * the deletion, so holding the older window - finished and wrote that window
 * over the list: the taken-back bubble came back as PENDING until some later
 * emit. The incremental-update rule requires that a patch
 * landing during a full read set the coalescer's rerun flag, so the read
 * reconciles at once; `useMessages.patchOne` never did.
 *
 * The scripted reads below stand for the enriched read: each one captures the
 * database as it is when it STARTS and writes that window when it ENDS, which is
 * exactly the shape that overwrites a patch.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
import { createReadCoalescer } from "@/presentation/hooks/readCoalescer";
import {
  mergeOptimistic,
  withDb,
  withoutMessage,
  type ListState,
} from "@/presentation/hooks/messageListState";
import type { DecryptedMessage } from "@/presentation/hooks/useMessages.types";

const CONV = "conv-1";

function row(id: string, sentAt: string): DecryptedMessage & { message_id: string } {
  return {
    message_id: id,
    conversation_id: CONV,
    sender_id: "me",
    sent_at: sentAt,
    decrypted_content: id,
    client_status: "PENDING",
  } as DecryptedMessage & { message_id: string };
}

/** A promise settled from outside, to hold a read open. */
function gate() {
  let open: () => void = () => {};
  const promise = new Promise<void>(r => (open = r));
  return { promise, open };
}

const settle = () => new Promise<void>(r => setImmediate(r));

describe("a patch landing during a full read makes it run again", () => {
  it("without a patch, a read runs once", async () => {
    let reads = 0;
    const c = createReadCoalescer(
      async () => {
        reads += 1;
      },
      () => false,
    );
    await c.schedule("mount");
    expect(reads).toBe(1);
  });

  it("a patch with no read in flight owes nothing", async () => {
    let reads = 0;
    const c = createReadCoalescer(
      async () => {
        reads += 1;
      },
      () => false,
    );
    c.patchLanded();
    await c.schedule("mount");
    expect(reads).toBe(1);
  });

  it("a patch landing while the read is in flight runs it once more", async () => {
    let reads = 0;
    const held = gate();
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        if (reads === 1) await held.promise;
      },
      () => false,
    );
    const done = c.schedule("mount");
    await settle();
    c.patchLanded();
    held.open();
    await done;
    expect(reads).toBe(2);
  });

  it("the mount read finishing after the take-back does not bring the bubble back", async () => {
    const mine = row("m-new", "2026-10-29T13:19:00.000Z");
    const older = row("m-old", "2026-10-29T10:00:00.000Z");
    // The database, and the list the screen shows.
    let database = [mine, older];
    let list: ListState = { db: [], placeholders: new Map() };
    const held = gate();
    let reads = 0;

    const c = createReadCoalescer(
      async () => {
        reads += 1;
        const window = database; // captured when the read STARTS
        if (reads === 1) await held.promise; // the mount read is slow
        list = withDb(list, window); // ...and written when it ENDS
      },
      () => false,
    );

    const mount = c.schedule("mount");
    await settle();

    // The take-back commits; its patch drops the row and tells the coalescer.
    database = [older];
    list = withoutMessage(list, mine.message_id);
    c.patchLanded();

    held.open();
    await mount;

    expect(reads).toBe(2);
    expect(mergeOptimistic(list.db, list.placeholders, CONV).map(m => m.message_id)).toEqual([
      "m-old",
    ]);
  });

  it("a burst of requests during one read still costs one trailing read", async () => {
    let reads = 0;
    const held = gate();
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        if (reads === 1) await held.promise;
      },
      () => false,
    );
    const first = c.schedule("mount");
    await settle();
    for (let i = 0; i < 30; i++) void c.schedule("messages-emit");
    c.patchLanded();
    c.patchLanded();
    held.open();
    await first;
    expect(reads).toBe(2);
  });

  it("a cancelled screen does not read again", async () => {
    let reads = 0;
    let cancelled = false;
    const held = gate();
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        await held.promise;
      },
      () => cancelled,
    );
    const done = c.schedule("mount");
    await settle();
    c.patchLanded();
    cancelled = true;
    held.open();
    await done;
    expect(reads).toBe(1);
  });

  it("the reason of the read is the last one asked for", async () => {
    const seen: string[] = [];
    const held = gate();
    let reads = 0;
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        seen.push(c.reason);
        if (reads === 1) await held.promise;
      },
      () => false,
    );
    // A patch with no read in flight asks for nothing, so it names nothing.
    c.patchLanded();
    expect(c.reason).toBe("mount");
    const done = c.schedule("mount");
    await settle();
    void c.schedule("users-changed");
    held.open();
    await done;
    expect(seen).toEqual(["mount", "users-changed"]);
  });

  it("the re-run a patch asks for is logged as patch-landed", async () => {
    const seen: string[] = [];
    const held = gate();
    let reads = 0;
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        seen.push(c.reason);
        if (reads === 1) await held.promise;
      },
      () => false,
    );
    const done = c.schedule("mount");
    await settle();
    c.patchLanded();
    held.open();
    await done;
    expect(seen).toEqual(["mount", "patch-landed"]);
  });

  it("a read that fails does not leave the coalescer wedged", async () => {
    let reads = 0;
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        if (reads === 1) throw new Error("read failed");
      },
      () => false,
    );
    await expect(c.schedule("mount")).rejects.toThrow("read failed");
    await c.schedule("again");
    expect(reads).toBe(2);
  });
});
