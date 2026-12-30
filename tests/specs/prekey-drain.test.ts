/**
 * The development build's prekey drain: a test tool that claims a
 * contact's one-time prekeys through the contact's door (`door.keys` with
 * `claim_prekeys`) to push their server pool below its low-water mark.
 * What is held: the count comes from prekeyPools.json, the pools offered are the
 * door's, a refusal stops the run, an exhausted pool ends it, nothing claimed is
 * kept, and the row and route are the development build's.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import pools from "@/data/crypto/v2/prekeyPools.json";
import {
  drainPrekeys,
  fetchesToCrossLowWater,
  type DrainPool,
} from "@/variants/development/drainPrekeys";
import { RpcError } from "@/infrastructure/sync/types";
import { DoorKeysAccountMismatchError } from "@/infrastructure/delivery/deliveryPorts";
import {
  DoorClaimMalformedError,
  makeDoorPrekeyClaimOnly,
} from "@/variants/development/prekeyClaimOnly";
import type { DoorClaimOnly } from "@/variants/devInfra";
import type { HeldDoor } from "@/infrastructure/delivery/interfaces";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function filesUnder(dir: string, re: RegExp): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (re.test(name)) out.push(relative(ROOT, p));
    }
  };
  walk(join(ROOT, dir));
  return out;
}

const INPUT = { peerUserId: "u-peer", deviceId: "d-peer", pool: "msg" as DrainPool };

/** A claim port whose answers are scripted; it records calls and the most in flight. */
function scriptedClaim(answer: (n: number) => DoorClaimOnly) {
  const calls: Array<[string, string, DrainPool]> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    calls,
    maxInFlight: () => maxInFlight,
    claim: async (peer: string, device: string, pool: DrainPool) => {
      calls.push([peer, device, pool]);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return answer(calls.length);
    },
  };
}

const CLAIMED: DoorClaimOnly = { kind: "claimed" };

describe("the count crosses the low-water mark, from prekeyPools.json", () => {
  it("is target - lowWater + 1 for each pool, the file's numbers", () => {
    // MUTATION: a literal, or `target - lowWater` (lands ON the mark, which
    // the server does not wake for: the comparison is strictly below).
    expect(fetchesToCrossLowWater("msg")).toBe(pools.msg.target - pools.msg.lowWater + 1);
    expect(fetchesToCrossLowWater("call")).toBe(pools.call.target - pools.call.lowWater + 1);
    expect(fetchesToCrossLowWater("msg")).toBe(81);
    expect(fetchesToCrossLowWater("call")).toBe(21);
    expect(pools.msg.target - fetchesToCrossLowWater("msg")).toBeLessThan(pools.msg.lowWater);
  });

  it("holds no pool literal of its own", () => {
    const src = read("src/variants/development/drainPrekeys.ts");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(src).toMatch(/from "@\/data\/crypto\/v2\/prekeyPools\.json"/);
    expect(code).not.toMatch(/\b(81|21|100|30|20|10)\b/);
  });
});

describe("the pools the tool offers are the pools a door claims from", () => {
  it("door-keys serves and claims msg and call, through the one claim prekeys-fetch used", () => {
    // MUTATION: a pool offered that the door refuses (VALIDATION_FAILED `pool`),
    // or a door claim that is not oh.ClaimOneTimePrekey (which owes the wake).
    const fn = read("serverless/door-keys/function.go");
    expect(fn).toMatch(/servedPools = map\[string\]bool\{"msg": true, "call": true\}/);
    expect(fn).toMatch(/oh\.ClaimOneTimePrekey\(userID, deviceID, pool\)/);
    expect(read("serverless/prekeys-fetch/function.go")).toMatch(
      /oh\.ClaimOneTimePrekey\(req\.UserID, req\.DeviceID, req\.Pool\)/,
    );
    // The wake is owed inside the claim, for whichever caller made it.
    const kb = read("serverless/oramahost/keybundle.go");
    const claim = kb.slice(kb.indexOf("func ClaimOneTimePrekey("), kb.indexOf("func oweLowWake("));
    expect(claim).toMatch(/PrekeyLowWakeOps\(userID, deviceID, pool\)/);
    expect(claim).toMatch(/SendPrekeyLowWake\(userID, deviceID\)/);
    expect(claim).toMatch(/oweLowWake\(userID, deviceID, pool\)/);
    const screen = read("src/variants/development/DrainPrekeysScreen.tsx");
    expect(screen).toMatch(/const POOLS: DrainPool\[\] = \["msg", "call"\];/);
  });
});

describe("the run", () => {
  it("claims through the door port for the pool and device, one at a time, count times", async () => {
    const s = scriptedClaim(() => CLAIMED);
    const progress: number[] = [];
    const out = await drainPrekeys(
      { ...INPUT, count: 5 },
      { claim: s.claim, onProgress: n => progress.push(n) },
    );
    expect(out).toEqual({ kind: "done", claimed: 5 });
    expect(s.maxInFlight()).toBe(1);
    expect(progress).toEqual([1, 2, 3, 4, 5]);
    for (const c of s.calls) expect(c).toEqual(["u-peer", "d-peer", "msg"]);
  });

  it("stops at a refusal, names its code and reason, and does not retry", async () => {
    // MUTATION: a catch that carries on, or a retry of the refused claim.
    const s = scriptedClaim(n => {
      if (n === 3) {
        throw new RpcError({
          code: "RATE_LIMITED",
          message: "door_key_claim_budget",
          retryable: true,
          details: { reason: "door_key_claim_budget", retry_after: 1800 },
        });
      }
      return CLAIMED;
    });
    const out = await drainPrekeys(
      { ...INPUT, count: 10 },
      { claim: s.claim, onProgress: () => {} },
    );
    expect(out).toEqual({
      kind: "refused",
      claimed: 2,
      code: "RATE_LIMITED",
      message: "door_key_claim_budget",
      details: { reason: "door_key_claim_budget", retry_after: 1800 },
    });
    expect(s.calls).toHaveLength(3);
  });

  it("does not swallow a fault that is not a refusal", async () => {
    // MUTATION: a socket failure or a malformed answer read as a refusal or as a claim.
    const s = scriptedClaim(() => {
      throw new TypeError("boom");
    });
    await expect(
      drainPrekeys({ ...INPUT, count: 3 }, { claim: s.claim, onProgress: () => {} }),
    ).rejects.toThrow("boom");
  });

  it("ends when the server has no key left, without counting the empty answer", async () => {
    // MUTATION: the exhausted answer counted as a claim, or the run going on past it.
    const s = scriptedClaim(n => (n >= 3 ? { kind: "exhausted" } : CLAIMED));
    const out = await drainPrekeys(
      { ...INPUT, count: 9 },
      { claim: s.claim, onProgress: () => {} },
    );
    expect(out).toEqual({ kind: "exhausted", claimed: 2 });
    expect(s.calls).toHaveLength(3);
  });

  it("stops by name when there is no door, or the device serves no bundle", async () => {
    const noDoor = scriptedClaim(() => ({ kind: "no-open-door" }));
    expect(
      await drainPrekeys({ ...INPUT, count: 4 }, { claim: noDoor.claim, onProgress: () => {} }),
    ).toEqual({ kind: "no-door", claimed: 0 });
    expect(noDoor.calls).toHaveLength(1);
    const unpublished = scriptedClaim(n =>
      n === 2 ? { kind: "not-published", detail: "lapsed" } : CLAIMED,
    );
    expect(
      await drainPrekeys(
        { ...INPUT, count: 4 },
        { claim: unpublished.claim, onProgress: () => {} },
      ),
    ).toEqual({ kind: "not-published", claimed: 1, detail: "lapsed" });
  });

  it("stops when cancelled", async () => {
    const controller = new AbortController();
    const s = scriptedClaim(() => CLAIMED);
    const out = await drainPrekeys(
      { ...INPUT, count: 9 },
      {
        claim: s.claim,
        onProgress: n => n === 2 && controller.abort(),
        signal: controller.signal,
      },
    );
    expect(out).toEqual({ kind: "cancelled", claimed: 2 });
  });

  it("refuses a count that is not a positive integer", async () => {
    const s = scriptedClaim(() => CLAIMED);
    await expect(
      drainPrekeys({ ...INPUT, count: 0 }, { claim: s.claim, onProgress: () => {} }),
    ).rejects.toThrow(/count/);
  });
});

describe("the door claim keeps nothing (makeDoorPrekeyClaimOnly)", () => {
  const DOOR: HeldDoor = { doorId: "door-1", token: "t", expiresMin: 9e9, handshake: null };

  function port(answer: unknown, door: HeldDoor | null = DOOR) {
    const sent: Array<{ door: HeldDoor; op: string; payload: Record<string, unknown> }> = [];
    const claim = makeDoorPrekeyClaimOnly({
      caller: {
        call: async (d, op, payload) => {
          sent.push({ door: d, op, payload });
          return answer;
        },
      },
      doors: { openDoorFor: async () => door },
    });
    return { claim, sent };
  }

  it("asks door.keys for one device's claim on the named pool, on the contact's door", async () => {
    const p = port({
      user_id: "u-peer",
      devices: [{ device_id: "d-peer", opk_exhausted: false, opk: { opk_id: "k" } }],
    });
    expect(await p.claim("u-peer", "d-peer", "call")).toEqual({ kind: "claimed" });
    expect(p.sent).toEqual([
      {
        door: DOOR,
        op: "door.keys",
        payload: { pool: "call", claim_prekeys: true, device_ids: ["d-peer"] },
      },
    ]);
  });

  it("reads opk_exhausted as exhausted and not_published by name", async () => {
    // MUTATION: an empty pool's answer (no opk) read as a claim.
    expect(
      await port({
        user_id: "u-peer",
        devices: [{ device_id: "d-peer", opk_exhausted: true }],
      }).claim("u-peer", "d-peer", "msg"),
    ).toEqual({ kind: "exhausted" });
    expect(
      await port({
        user_id: "u-peer",
        devices: [{ device_id: "d-peer", not_published: "no_mailbox" }],
      }).claim("u-peer", "d-peer", "msg"),
    ).toEqual({ kind: "not-published", detail: "no_mailbox" });
  });

  it("refuses an answer for another account, without the device, or with neither fact", async () => {
    await expect(
      port({ user_id: "u-other", devices: [] }).claim("u-peer", "d-peer", "msg"),
    ).rejects.toBeInstanceOf(DoorKeysAccountMismatchError);
    await expect(
      port({ user_id: "u-peer", devices: [] }).claim("u-peer", "d-peer", "msg"),
    ).rejects.toBeInstanceOf(DoorClaimMalformedError);
    await expect(
      port({ user_id: "u-peer", devices: [{ device_id: "d-peer" }] }).claim(
        "u-peer",
        "d-peer",
        "msg",
      ),
    ).rejects.toBeInstanceOf(DoorClaimMalformedError);
  });

  it("no door, or an intro door, is no-open-door and asks nothing", async () => {
    // MUTATION: an intro door read through — every claim would spend an intro token.
    const none = port({}, null);
    expect(await none.claim("u-peer", "d-peer", "msg")).toEqual({ kind: "no-open-door" });
    expect(none.sent).toHaveLength(0);
    const intro = port(
      {},
      {
        ...DOOR,
        handshake: {
          replyDoorToken: "r",
          replyDoorId: "rd",
          replyDoorExpiresAtMin: 1,
          paysIntroToken: true,
        },
      },
    );
    expect(await intro.claim("u-peer", "d-peer", "msg")).toEqual({ kind: "no-open-door" });
    expect(intro.sent).toHaveLength(0);
  });

  it("is the door read's lowest layer: no verifier, no cache, no roster version", () => {
    // MUTATION: the claim routed through readDoorKeys — its verifier holds the
    // judged roster and its cache feeds the opener; the drain must store nothing.
    const src = read("src/variants/development/prekeyClaimOnly.ts");
    const body = src.slice(src.indexOf("export function makeDoorPrekeyClaimOnly("));
    expect(body.length).toBeGreaterThan(0);
    expect(body).not.toMatch(
      /readDoorKeys|verifyServedKeys|cache\.put|afterRosterVersion|introTokenFor/,
    );
    expect(body).toMatch(/readableDoorFor\(deps\.doors, peerUserId\)/);
    expect(body.match(/deps\.caller\.call\(/g)).toHaveLength(1);
    // The composition hands it the socket pool and the door source, nothing else, and only
    // when the development app's hooks carry it (`@variant/dev-infra`).
    const root = read("src/infrastructure/CompositionRoot.ts");
    expect(root).toMatch(
      /prekeyClaimOnly:\s*devInfra\.prekeyClaimOnly\?\.\(\{\s*caller: delivery\.pool,\s*doors: transportDoorSource\(keeper\),\s*\}\) \?\? null/,
    );
    // MUTATION: the port back in the production code — the release bundle carries the drain's read.
    expect(root).not.toMatch(/makeDoorPrekeyClaimOnly/);
    expect(read("src/infrastructure/delivery/deliveryPorts.ts")).not.toMatch(
      /makeDoorPrekeyClaimOnly|door-claim-malformed/,
    );
  });
});

describe("what is claimed is not kept", () => {
  const FILES = [
    "src/variants/development/drainPrekeys.ts",
    "src/variants/development/drainTargets.ts",
    "src/variants/development/DrainPrekeysScreen.tsx",
  ];

  it("the run's only dependencies are the claim port, progress and the signal", async () => {
    // MUTATION: a repo, the db or the outbox reached from the run.
    const touched: string[] = [];
    const s = scriptedClaim(() => CLAIMED);
    const guarded = new Proxy(
      { claim: s.claim, onProgress: () => {} },
      {
        get: (t, k) => {
          if (k !== "claim" && k !== "onProgress" && k !== "signal") touched.push(String(k));
          return (t as never)[k];
        },
      },
    );
    await drainPrekeys({ ...INPUT, count: 2 }, guarded);
    expect(touched).toEqual([]);
  });

  it("no file of the tool opens a session, writes a row, queues anything or asks prekeys.fetch", () => {
    // MUTATION: establishSession / a repo write / an outbox row / the account-plane fetch.
    for (const f of FILES) {
      const src = read(f);
      expect(src).not.toMatch(/establishSession|sessionRepo|SessionRepository|ratchet/i);
      expect(src).not.toMatch(/\.execute\(|runInTransaction|\.enqueue\(|outbox/i);
      expect(src).not.toMatch(/OneTimePrekey.*Repository|devicePrekeySecret/i);
      expect(src).not.toMatch(/prekeys\.fetch"|rpc\.invoke\(|\.rpc\b/);
    }
    const screen = read(FILES[2]);
    expect(screen).toMatch(/getLocalFirstInfra\(\)\.doorPrekeyClaimOnly\(/);
  });
});

describe("the row and the route are the development app's alone", () => {
  it("the development app's tools draw the row; the production app's hold none", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const prod = require("@/variants/production/devTools").devTools;
    // MUTATION: a row in the production app's tools — the screen is one tap away in a store build.
    expect(prod.SettingsRows).toBeNull();
    // The development app's tools (a .tsx the suite does not load): their rows, by source.
    const rows = read("src/variants/development/devTools.tsx");
    expect(rows).toMatch(/^export const devTools: DevTools = \{[\s\S]*?\n {2}SettingsRows,\n/m);
    expect(rows).toContain(`label: "Drain a contact's prekeys (testing)"`);
    expect(rows).toContain(`route: "/dev-tools/drain-prekeys"`);
  });

  it("the route is in the developer routes, which the production app's bundle leaves out", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const variants = require("../../scripts/metro-variants.cjs");
    const route = join(ROOT, "src/app/dev-tools/drain-prekeys.tsx");
    const blocked = (variant: string) =>
      variants.variantBlockList(ROOT, variant).some((r: RegExp) => r.test(route));
    // MUTATION: the route outside the blocked directory — it exists in a store build.
    expect(blocked("production")).toBe(true);
    expect(blocked("development")).toBe(false);
    expect(read("src/app/dev-tools/drain-prekeys.tsx")).toMatch(/<DrainPrekeysScreen \/>/);
  });

  it("nothing else routes to the screen or imports it", () => {
    const users = filesUnder("src", /\.(ts|tsx)$/).filter(
      p =>
        !p.endsWith("DrainPrekeysScreen.tsx") && /DrainPrekeysScreen|drain-prekeys/.test(read(p)),
    );
    expect(users.sort()).toEqual([
      "src/app/dev-tools/drain-prekeys.tsx",
      "src/variants/development/devTools.tsx",
    ]);
  });

  it("the run refuses in a production build", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock("expo-constants", () => ({
        __esModule: true,
        default: {
          expoConfig: {
            extra: { appVariant: "production", anchatChannel: "direct", storePage: "none" },
          },
        },
      }));
      // The production build talks to testnet alone (env.ts assertVariantNetwork).
      const saved = {
        gateway: process.env.EXPO_PUBLIC_GATEWAY_BASE_URL,
        ntfy: process.env.EXPO_PUBLIC_NTFY_BASE_URL,
        namespace: process.env.EXPO_PUBLIC_NAMESPACE,
      };
      process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = "https://ns-example-ns.testnet.orama.test";
      process.env.EXPO_PUBLIC_NTFY_BASE_URL = "https://push.testnet.orama.test";
      process.env.EXPO_PUBLIC_NAMESPACE = "example-ns";
      // The bundle's variant, as metro.config.js inlines it: held equal to the native one.
      process.env.EXPO_PUBLIC_APP_VARIANT = "production";
      let mod: typeof import("@/variants/development/drainPrekeys");
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        mod = require("@/variants/development/drainPrekeys");
      } finally {
        process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = saved.gateway;
        process.env.EXPO_PUBLIC_NTFY_BASE_URL = saved.ntfy;
        process.env.EXPO_PUBLIC_NAMESPACE = saved.namespace;
        process.env.EXPO_PUBLIC_APP_VARIANT = "development";
      }
      // MUTATION: the gate dropped, or moved after the first claim.
      const s = scriptedClaim(() => CLAIMED);
      await expect(
        mod.drainPrekeys({ ...INPUT, count: 1 }, { claim: s.claim, onProgress: () => {} }),
      ).rejects.toThrow(/development build/);
      expect(s.calls).toHaveLength(0);
    });
  });
});
