/**
 * The author's clock of a DM (`dmClock.ts`): positions that read
 * as time, never repeat, never go backwards on a device, and stay above every
 * position this device has seen — so a reply sorts after what it answers,
 * whichever phone's clock is behind.
 *
 * `dm_clock` is local migration 0207's (package C1), applied with the others.
 */
import {
  isPositionAhead,
  nextPosition,
  observePosition,
  positionMs,
  POSITION_PER_MS,
} from "@/infrastructure/delivery/dmClock";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
const C = "conv-1";
const T = 1_793_181_600_000;

beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

const next = (now: number) => f.db.runInTransaction(tx => nextPosition(tx, C, now));
const observe = (p: number) => f.db.runInTransaction(tx => observePosition(tx, C, p));

describe("the author's clock", () => {
  it("leads with wall time, to the millisecond", async () => {
    const p = await next(T);
    expect(p).toBe(T * POSITION_PER_MS);
    expect(positionMs(p)).toBe(T);
  });

  it("never hands out a position twice, within one millisecond or after the clock moved back", async () => {
    const a = await next(T);
    const b = await next(T);
    // MUTATION: the clock's row not written — the second act takes the first's place.
    expect(b).toBe(a + 1);
    const c = await next(T - 60_000);
    // MUTATION: wall time alone — a clock set back sorts a reply above nothing.
    expect(c).toBe(b + 1);
  });

  it("stays above every position it has seen", async () => {
    await next(T);
    const peers = (T + 5_000) * POSITION_PER_MS + 3;
    await observe(peers);
    // MUTATION: observing without the max — an older peer position lowers the clock.
    await observe(T * POSITION_PER_MS);
    expect(await next(T)).toBe(peers + 1);
  });

  it("is per conversation", async () => {
    await observe((T + 9_000) * POSITION_PER_MS);
    const other = await f.db.runInTransaction(tx => nextPosition(tx, "conv-2", T));
    expect(other).toBe(T * POSITION_PER_MS);
  });

  it("refuses a position past what its deposit could have been sealed at", () => {
    const depositedMin = Math.floor(T / 60_000);
    const edge = depositedMin * 60_000 + 60_000 + ACCEPT_WINDOW_MS;
    // MUTATION: no bound — a position a week ahead pins every later message below it.
    expect(isPositionAhead((edge + 1) * POSITION_PER_MS, depositedMin)).toBe(true);
    expect(isPositionAhead(edge * POSITION_PER_MS + 1023, depositedMin)).toBe(false);
    // An older position is a message sent late: accepted where its author put it.
    expect(isPositionAhead((T - 86_400_000) * POSITION_PER_MS, depositedMin)).toBe(false);
  });
});
