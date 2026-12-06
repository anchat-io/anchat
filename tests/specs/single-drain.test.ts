/**
 * One drain of the key reconcile queue at a time, and every caller waits for it
 * (seen on a phone: a settle and a chat's own request
 * reconciled the same conversation side by side, twice the work and each
 * refusing the other's session writes).
 *
 * RULE FOR THIS FILE: every case traces to that observation or to a property
 * stated in `singleDrain.ts`.
 */
import { singleDrain } from "@/shared/singleDrain";

const tick = () => new Promise(r => setTimeout(r, 0));

describe("a single drain", () => {
  it("runs again after a drain that found nothing to do — it is never left marked running", async () => {
    // An empty queue finishes the body before the caller stores the promise;
    // a marker cleared inside it would stay set and no drain would ever run.
    const queue: string[] = [];
    const done: string[] = [];
    const drain = singleDrain(
      () => queue.length > 0,
      async () => {
        done.push(queue.shift()!);
      },
      err => {
        throw err;
      },
    );

    await drain();
    queue.push("g1");
    await drain();

    expect(done).toEqual(["g1"]);
  });

  it("never runs two passes at once, and a second caller waits for the running drain", async () => {
    const queue = ["g1", "g2"];
    let running = 0;
    let most = 0;
    const drain = singleDrain(
      () => queue.length > 0,
      async () => {
        running += 1;
        most = Math.max(most, running);
        await tick();
        queue.shift();
        running -= 1;
      },
      err => {
        throw err;
      },
    );

    const first = drain();
    const second = drain();
    expect(second).toBe(first);
    await second;

    expect(most).toBe(1);
    expect(queue).toEqual([]);
  });

  it("drains work queued after its last look at the queue", async () => {
    const queue = ["g1"];
    const done: string[] = [];
    let arrived = false;
    const drain = singleDrain(
      () => {
        const has = queue.length > 0;
        // Work that lands right after the loop has seen an empty queue, before
        // the drain is clear: nothing else is coming for it.
        if (!has && !arrived) {
          arrived = true;
          queue.push("g2");
        }
        return has;
      },
      async () => {
        done.push(queue.shift()!);
      },
      err => {
        throw err;
      },
    );

    await drain();
    await tick();
    await tick();

    expect(done).toEqual(["g1", "g2"]);
  });

  it("does not restart itself after a pass that failed with work still queued", async () => {
    // Restarting on failure turns one throwing pass into a tight loop.
    let passes = 0;
    const drain = singleDrain(
      () => true,
      async () => {
        passes += 1;
        throw new Error("pass failed");
      },
      () => {},
    );

    await expect(drain()).rejects.toThrow("pass failed");
    await tick();
    await tick();

    expect(passes).toBe(1);
    // And the next caller can drain again: the failure left nothing marked running.
    await expect(drain()).rejects.toThrow("pass failed");
    expect(passes).toBe(2);
  });
});
