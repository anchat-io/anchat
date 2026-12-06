/**
 * What the Storage card says about "Free up space" is what is TRUE, read from
 * the server's `storage.usage` answer and this phone's outbox — no timer.
 *
 * A failure seen on a test network: the card showed "Freeing up space…" until usage hit
 * 0 or 45 s passed, then silently gave the button back while the server was
 * still releasing (and, for the storage network's 15-26 s a file, would be for
 * minutes). Two facts that look alike were one boolean.
 */
import { freeingUpSpace, readStorageUsage } from "@/features/subscription/storageUsage";

describe("readStorageUsage", () => {
  it("reads used and releasing bytes as the server said them", () => {
    expect(readStorageUsage({ used_bytes: 300, releasing_bytes: 120 })).toEqual({
      usedBytes: 300,
      releasingBytes: 120,
    });
  });

  it("a server that says nothing is being released says 0: an answer", () => {
    expect(readStorageUsage({ used_bytes: 300, releasing_bytes: 0 })).toEqual({
      usedBytes: 300,
      releasingBytes: 0,
    });
  });

  it("an answer without releasing_bytes leaves it unknown — null, never 0", () => {
    // MUTATION: `?? 0` — an older server's answer reads as "nothing is being
    // released" and the card hands the button back mid-release.
    expect(readStorageUsage({ used_bytes: 300 })).toEqual({ usedBytes: 300, releasingBytes: null });
    expect(readStorageUsage({ used_bytes: 300, releasing_bytes: "12" })).toEqual({
      usedBytes: 300,
      releasingBytes: null,
    });
    expect(readStorageUsage({ used_bytes: 300, releasing_bytes: -1 })).toEqual({
      usedBytes: 300,
      releasingBytes: null,
    });
  });

  it("an answer with no usable used_bytes is no answer", () => {
    expect(readStorageUsage(null)).toBeNull();
    expect(readStorageUsage(undefined)).toBeNull();
    expect(readStorageUsage({})).toBeNull();
    expect(readStorageUsage({ used_bytes: "300" })).toBeNull();
    expect(readStorageUsage({ used_bytes: Number.NaN })).toBeNull();
  });
});

describe("freeingUpSpace", () => {
  it("shows the button when nothing is queued and the server reports nothing left", () => {
    expect(freeingUpSpace({ clearQueued: false, releasingBytes: 0 })).toEqual({
      freeing: false,
      bytesLeft: null,
    });
  });

  it("is freeing while the clear is still in this phone's outbox, with no bytes to name yet", () => {
    // Offline, or not yet acknowledged: the server has marked nothing.
    expect(freeingUpSpace({ clearQueued: true, releasingBytes: null })).toEqual({
      freeing: true,
      bytesLeft: null,
    });
    expect(freeingUpSpace({ clearQueued: true, releasingBytes: 0 })).toEqual({
      freeing: true,
      bytesLeft: null,
    });
  });

  it("is freeing while the server holds marked bytes it has not released, and names them", () => {
    // MUTATION: a timer, or `usedBytes === 0`, deciding — the button returns
    // while the server is still working.
    expect(freeingUpSpace({ clearQueued: false, releasingBytes: 5_000_000 })).toEqual({
      freeing: true,
      bytesLeft: 5_000_000,
    });
  });

  it("claims nothing from an unknown measurement", () => {
    // The server did not say and nothing is queued: the card cannot claim a
    // release it does not know of.
    expect(freeingUpSpace({ clearQueued: false, releasingBytes: null })).toEqual({
      freeing: false,
      bytesLeft: null,
    });
  });

  it("goes back to the button when both are settled", () => {
    const during = freeingUpSpace({ clearQueued: false, releasingBytes: 10 });
    const after = freeingUpSpace({ clearQueued: false, releasingBytes: 0 });
    expect(during.freeing).toBe(true);
    expect(after.freeing).toBe(false);
  });
});
