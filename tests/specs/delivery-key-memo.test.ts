/**
 * This device's delivery keys, held between mailbox pages (`DeliveryKeyMemo`): read
 * once, kept until a renewal is adopted, the previous key's retention or another account — and
 * never past any of them. The writers of what a ring is read from are held to that list here.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";

import { DELIVERY_KEY_RETENTION_MS, deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { reconcileDeliveryKeysHeld } from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { DeliveryKeyMemo } from "@/infrastructure/delivery/deliveryKeyMemo";
import { logger } from "@/infrastructure/logger";
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";

beforeAll(() => runRngHealthCheck());
beforeEach(() => jest.spyOn(logger, "info").mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const key = (x: number, m: number) =>
  deliveryKeyFromSecrets(1, new Uint8Array(32).fill(x), new Uint8Array(64).fill(m));

/** A device: its stored keys, the credential's commitment, the signed-in account, the clock. */
function device() {
  const store = memoryDeliveryKeyStore()
    .put("delivery_key_current", { pair: key(1, 2), atMs: T0 })
    .put("delivery_key_pending", { pair: key(3, 4), atMs: T0 });
  const d = {
    store,
    committed: key(1, 2).hash,
    account: "root-a" as string | null,
    now: T0,
    reads: 0,
  };
  const memo = new DeliveryKeyMemo({
    accountOf: () => d.account,
    nowMs: () => d.now,
    read: async () => {
      d.reads++;
      return reconcileDeliveryKeysHeld(d.store, d.committed, d.now);
    },
  });
  return { d, memo };
}

describe("the ring, held", () => {
  it("is read once for many pages", async () => {
    const { d, memo } = device();
    for (let i = 0; i < 5; i++) expect((await memo.ring()).current.hash).toEqual(key(1, 2).hash);
    // MUTATION (no memo): five reads, two database turns and three Keychain items each.
    expect(d.reads).toBe(1);
  });

  it("a renewal adopted: the next page reads the ring the credential commits to now", async () => {
    const { d, memo } = device();
    await memo.ring();
    // `reviewOwnRoster` adopts the renewal (the credential now commits to the pending key) and
    // says OWN_CREDENTIAL_RENEWED; the composition root invalidates on it.
    d.committed = key(3, 4).hash;
    memo.invalidate("credential-renewed");
    const ring = await memo.ring();
    // MUTATION (not invalidated): the old key is current, every deposit sealed to the new one
    //   refused unopenable.
    expect(ring.current.hash).toEqual(key(3, 4).hash);
    expect(ring.previous?.hash).toEqual(key(1, 2).hash);
    expect(d.reads).toBe(2);
  });

  it("a read in flight when the renewal is adopted is answered but not kept", async () => {
    const { d, memo } = device();
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const slow = new DeliveryKeyMemo({
      accountOf: () => d.account,
      nowMs: () => d.now,
      read: async () => {
        d.reads++;
        const committed = d.committed;
        await gate;
        return reconcileDeliveryKeysHeld(d.store, committed, d.now);
      },
    });
    void memo;
    const first = slow.ring();
    d.committed = key(3, 4).hash;
    slow.invalidate("credential-renewed");
    release();
    expect((await first).current.hash).toEqual(key(1, 2).hash);
    // MUTATION (kept regardless of the generation): the old ring is held after the adoption.
    expect((await slow.ring()).current.hash).toEqual(key(3, 4).hash);
    expect(d.reads).toBe(2);
  });

  it("another account signed in: read again, never the first account's ring", async () => {
    const { d, memo } = device();
    await memo.ring();
    d.account = "root-b";
    d.store = memoryDeliveryKeyStore().put("delivery_key_current", { pair: key(5, 6), atMs: T0 });
    d.committed = key(5, 6).hash;
    // MUTATION (not keyed on the account): root-b's pages are opened with root-a's keys.
    expect((await memo.ring()).current.hash).toEqual(key(5, 6).hash);
  });

  it("no account: nothing held", async () => {
    const { d, memo } = device();
    d.account = null;
    await memo.ring();
    await memo.ring();
    expect(d.reads).toBe(2);
  });

  it("held no longer than the previous key's retention", async () => {
    const { d, memo } = device();
    d.committed = key(3, 4).hash;
    d.now = T0 + DAY;
    // The adoption moved the old key to previous at T0 + DAY.
    expect((await memo.ring()).previous?.hash).toEqual(key(1, 2).hash);
    d.now = T0 + DAY + DELIVERY_KEY_RETENTION_MS - 1;
    expect((await memo.ring()).previous).not.toBeNull();
    expect(d.reads).toBe(1);
    d.now = T0 + DAY + DELIVERY_KEY_RETENTION_MS;
    // MUTATION (no `ringUntilMs`): the retired key keeps opening deposits past its retention.
    expect((await memo.ring()).previous).toBeNull();
    expect(d.store.peek("delivery_key_previous")).toBeNull();
  });

  it("concurrent pages share one read", async () => {
    const { d, memo } = device();
    await Promise.all([memo.ring(), memo.ring(), memo.ring()]);
    expect(d.reads).toBe(1);
  });
});

describe("every writer of what a ring is read from invalidates it", () => {
  const SRC = join(__dirname, "..", "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap(n => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
    });
  const all = files(SRC).map(p => ({ path: relative(SRC, p), text: readFileSync(p, "utf8") }));

  it("the credential changes only by an adopted renewal, which says OWN_CREDENTIAL_RENEWED", () => {
    const adopters = all.filter(f => /\.adoptRenewal\(/.test(f.text)).map(f => f.path);
    // A new adopter must emit the event the memo is invalidated on (or invalidate it itself).
    expect(adopters).toEqual(["core/use-cases/deviceIdentity/reviewOwnRoster.ts"]);
    const review = all.find(f => f.path === adopters[0])!.text;
    expect(review).toMatch(
      /adoptRenewal\([\s\S]{0,400}?if \(adopted\) tx\.emit\(OWN_CREDENTIAL_RENEWED\)/,
    );
  });

  it("the stored keys move only at their first draw, a pending key, or the reconcile itself", () => {
    const writers = all
      .filter(f => /\.write\("delivery_key_(current|previous|pending)"/.test(f.text))
      .map(f => f.path)
      .sort();
    // `ensureDeviceKeys`: the first key, before any ring can be read (no credential yet).
    // `runRosterIntent`: a pending key, which the ring holds only once a renewal is adopted.
    // `secretStore`: the reconcile the memo's own read runs.
    expect(writers).toEqual([
      "core/use-cases/deviceIdentity/ensureDeviceKeys.ts",
      "core/use-cases/deviceIdentity/runRosterIntent.ts",
      "data/crypto/v2/secretStore.ts",
    ]);
  });

  it("the composition root invalidates on the adoption, declared a command, and when the stack ends", () => {
    const root = all.find(f => f.path === "infrastructure/CompositionRoot.ts")!.text;
    expect(root).toContain("emitter.declareCommand(OWN_CREDENTIAL_RENEWED);");
    expect(root).toMatch(
      /emitter\.on\(OWN_CREDENTIAL_RENEWED, \(\) =>\s*deliveryKeyMemo\.invalidate\("credential-renewed"\)/,
    );
    expect(root).toContain('deliveryKeyMemo.invalidate("stack-ended")');
    // Every read of the ring goes through the memo: no other reconcile of the delivery keys.
    expect(root).not.toMatch(/reconcileDeliveryKeys\(/);
  });
});
