/**
 * A sibling device's signing key, as the writer of this account's slot asks for
 * it before a standing slot's number counts (`ownDeviceKeyResolver`): a listed
 * device's key, a removed device, a device no roster ever listed, and a key that
 * cannot be had now are four different answers.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ownDeviceKeyResolver } from "@/infrastructure/grouplog/ownDevice";

const KEY = new Uint8Array(32).fill(4);

/** A chain whose head lists `now`, and that listed `before` at some link. */
const roster = (now: string[], before: string[] = []) => ({
  deviceIds: () => now,
  everListed: (id: string) => now.includes(id) || before.includes(id),
});

describe("a sibling's signing key", () => {
  it("a device the head lists: its key, from the resolver the roster's credential is checked by", async () => {
    const asked: string[] = [];
    const resolve = ownDeviceKeyResolver({
      roster: roster(["d1", "d2"]),
      signerKey: async id => {
        asked.push(id);
        return KEY;
      },
      onFailure: () => undefined,
    });
    expect(await resolve("d2")).toEqual({ kind: "key", key: KEY });
    expect(asked).toEqual(["d2"]);
  });

  it("a device an older link listed and the head does not was removed; one no link listed is unknown", async () => {
    const signerKey = jest.fn(async () => KEY);
    const resolve = ownDeviceKeyResolver({
      roster: roster(["d1"], ["d2"]),
      signerKey,
      onFailure: () => undefined,
    });
    expect(await resolve("d2")).toEqual({ kind: "removed" });
    // MUTATION: every unlisted device answered `removed` — a sibling this device's
    // roster view has not caught up with is passed over, and this device writes below it.
    expect(await resolve("d9")).toEqual({ kind: "unknown" });
    // Neither is asked of the network: the roster alone says so.
    expect(signerKey).not.toHaveBeenCalled();
  });

  it("a listed device whose key is not served, or whose read fails, is unavailable — never removed", async () => {
    const failures: unknown[] = [];
    const none = ownDeviceKeyResolver({
      roster: roster(["d1", "d2"]),
      signerKey: async () => null,
      onFailure: err => failures.push(err),
    });
    expect(await none("d2")).toEqual({ kind: "unavailable" });
    const offline = ownDeviceKeyResolver({
      roster: roster(["d1", "d2"]),
      signerKey: async () => {
        throw new Error("offline");
      },
      onFailure: err => failures.push(err),
    });
    // MUTATION: a failed read answered `removed` — offline, a sibling's slot is
    // passed over and this device writes below it.
    expect(await offline("d2")).toEqual({ kind: "unavailable" });
    expect(failures).toHaveLength(1);
  });
});

describe("the wiring", () => {
  const flat = (p: string) =>
    readFileSync(join(__dirname, "..", "..", "src", ...p.split("/")), "utf8").replace(/\s+/g, " ");

  it("the slot's writer resolves a sibling through this account's verified chain and credential resolver", () => {
    expect(flat("infrastructure/CompositionRoot.ts")).toContain(
      "ownDeviceKey: ownDeviceKeyResolver({ roster: ownRosterChain, signerKey: id => accountSignerKey(deliveryUserId, id),",
    );
    expect(flat("infrastructure/grouplog/wiring.ts")).toContain("ownDeviceKey: d.ownDeviceKey,");
  });

  it("the chain answers `everListed` from every link it holds, not the head alone", () => {
    expect(flat("infrastructure/grouplog/ownDevice.ts")).toContain(
      "return this.held().some(link => link.devices.some(d => d.deviceId === deviceId));",
    );
  });
});
