/**
 * The two ends of the low-pool wake agree.
 *
 * The server (TinyGo wasm) and the client (TypeScript) cannot import each other,
 * so what they must share is held here: the low-water marks come from ONE file
 * and the Go side is generated from it; the wake's names are the same on both
 * ends; the trigger the handler hangs on is the topic the fetch publishes; the
 * client has a handler for what it allows live.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { POOL_LOW_WATER, POOL_TARGETS } from "@/data/crypto/v2/prekeyGeneration";
import { PREKEYS_LOW_WAKE } from "@/infrastructure/sync/OneTimePrekeyKeeper";
import { isLiveEvent } from "@/infrastructure/sync/SyncEngine";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const goConst = (src: string, name: string): string => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|\\d+)`).exec(src);
  if (!m) throw new Error(`no constant ${name}`);
  return m[2] ?? m[1];
};

describe("the low-water marks are written once", () => {
  const generated = read("serverless", "oramahost", "prekeypools_gen.go");

  it("reach the server as the client holds them", () => {
    // MUTATION: a mark edited in the Go file alone — the server wakes at a count
    // the device does not act on, the note stands, and the pool drains unannounced.
    expect(Number(goConst(generated, "PrekeyLowWaterMsg"))).toBe(POOL_LOW_WATER.msg);
    expect(Number(goConst(generated, "PrekeyLowWaterCall"))).toBe(POOL_LOW_WATER.call);
  });

  it("are below their targets, as the generator insists", () => {
    expect(POOL_LOW_WATER.msg).toBeLessThan(POOL_TARGETS.msg);
    expect(POOL_LOW_WATER.call).toBeLessThan(POOL_TARGETS.call);
  });

  const generator = (root: string) =>
    spawnSync(
      "node",
      [join(ROOT, "scripts", "prekey-pools-codegen.mjs"), "--check", "--root", root],
      {
        encoding: "utf8",
      },
    );

  const dirs: string[] = [];
  afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

  /** A copy of the two files the generator reads and checks, to be changed. */
  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), "prekey-pools-"));
    dirs.push(dir);
    for (const f of [
      ["src", "data", "crypto", "v2", "prekeyPools.json"],
      ["serverless", "oramahost", "prekeypools_gen.go"],
    ]) {
      cpSync(join(ROOT, ...f), join(dir, ...f), { recursive: true });
    }
    return dir;
  }

  it("check passes on the repository as it is", () => {
    const r = generator(ROOT);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("check fails when the file changes and the Go side is not regenerated", () => {
    const dir = scratch();
    const file = join(dir, "src", "data", "crypto", "v2", "prekeyPools.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"lowWater": 20', '"lowWater": 25'));
    // MUTATION: --check comparing nothing — the two ends drift without a word.
    const r = generator(dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("DRIFT");
  });

  it("check fails when the generated file is edited by hand", () => {
    const dir = scratch();
    const file = join(dir, "serverless", "oramahost", "prekeypools_gen.go");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace("PrekeyLowWaterMsg  = 20", "PrekeyLowWaterMsg  = 21"),
    );
    expect(generator(dir).status).toBe(1);
  });

  it("refuses marks that cannot work: at or above the target, or not whole", () => {
    for (const bad of ['"lowWater": 100', '"lowWater": 0', '"lowWater": 2.5']) {
      const dir = scratch();
      const file = join(dir, "src", "data", "crypto", "v2", "prekeyPools.json");
      writeFileSync(file, readFileSync(file, "utf8").replace('"lowWater": 20', bad));
      const r = generator(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("lowWater");
    }
  });
});

describe("the wake's names agree on both ends", () => {
  const wake = read("serverless", "oramahost", "prekeywake.go");

  it("the live frame's type is the one the client takes", () => {
    // MUTATION: a renamed type on either side — the frame is refused as
    // forged ("sync.live_event_refused") and nothing looks.
    expect(goConst(wake, "PrekeysLowEvent")).toBe(PREKEYS_LOW_WAKE);
    expect(isLiveEvent(PREKEYS_LOW_WAKE, "user/u1/account", {})).toBe(true);
  });

  it("the push handler hangs on the topic the fetch publishes to", () => {
    const triggers = JSON.parse(read("serverless", "triggers.json")) as Record<string, string[]>;
    expect(triggers["prekey-low-push-handler"]).toEqual([
      `pubsub:${goConst(wake, "PrekeysLowTopic")}`,
    ]);
  });

  it("the push type is snake case, like the other types the client routes on", () => {
    expect(goConst(wake, "PrekeysLowPushType")).toBe("prekeys_low");
  });

  it("the composition root registers a handler for the frame, or it is dropped as unhandled", () => {
    // MUTATION: the registration removed — the frame passes the allow-list and
    // is then logged "sync.live_event_unhandled", looking exactly like a quiet pool.
    expect(read("src", "infrastructure", "CompositionRoot.ts")).toMatch(
      /registerHandler\(PREKEYS_LOW_WAKE,[\s\S]{0,200}oneTimePrekeyKeeper\.wake\(/,
    );
  });

  it("the handler is internal: no client names it over the gateway", () => {
    const yaml = read("serverless", "prekey-low-push-handler", "function.yaml");
    expect(yaml).toMatch(/^internal:\s*true\s*$/m);
    expect(yaml).toMatch(/^public:\s*false\s*$/m);
  });
});
