/**
 * Group-log tokens: the daily POPRF family a device pays
 * a private group's log with (one root per label, the UTC day the public info,
 * since).
 *
 * `tests/vectors/glog-voprf.json` (a TEST seed, never a namespace's) is held
 * here by the pin script's @noble/curves derivation and by the crypto core's
 * blind and finalize over the vectors' rounds and over an independent evaluator
 * (`helpers/poprfServer`), and on the server by
 * `serverless/introvoprf/glog_test.go` (which wrote it) and the TinyGo smoke.
 * Then the app's module (`glogToken.ts`): the day from the server clock, the
 * pinned root, the key id, the proof against the day's tweaked key, the one
 * correction on `GLOG_KEY_DAY`; and the glog family of `scripts/token-keys-lib.cjs`.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as core from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type * as GlogTokenModule from "@/data/crypto/v2/glogToken";
import {
  correctedGlogKeyDay,
  encodeGlogToken,
  glogDayOf,
  glogInfo,
  glogKeyDayFor,
  glogTokenHash,
  glogTokenInput,
  type GlogLabel,
  prepareGlogIssue,
  readGlogKeyPins,
} from "@/data/crypto/v2/glogToken";
import { tokenKeyId } from "@/data/crypto/v2/introToken";
import { blindEvaluateBatch, deriveRootKey, evaluate, tweakedKey } from "../helpers/poprfServer";

type Pin = { key_id: string; public_key: string };
const lib = require("../../scripts/token-keys-lib.cjs") as {
  FAMILIES: Record<string, { seedEnv: string; pins: string; roots: Record<string, string> }>;
  deriveRoots: (family: string, seed: Uint8Array) => Record<string, Pin>;
  mergeRoots: (
    file: Record<string, Record<string, Pin>>,
    namespace: string,
    family: string,
    roots: Record<string, Pin>,
  ) => Record<string, Record<string, Pin>>;
};

interface Vectors {
  seed: string;
  roots: { label: GlogLabel; root_label: string; public_key: string; key_id: string }[];
  tokens: {
    label: GlogLabel;
    key_day: number;
    info: string;
    public_key: string;
    key_id: string;
    tweaked_key: string;
    nonce: string;
    input: string;
    blind: string;
    blinded: string;
    evaluated: string;
    proof: string;
    token_hash: string;
    y: string;
    token: { d: number; t: string; y: string };
  }[];
}
const V = JSON.parse(
  readFileSync(resolve(__dirname, "../vectors/glog-voprf.json"), "utf8"),
) as Vectors;
const h = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** The TEST seed: ASCII "TEST-ONLY glog seed, not secret!". Never a namespace's. */
const TEST_SEED = h(V.seed);
const NS = "devnet/glog-test";
const DAY = 20772; // 2026-11-15 UTC
const enc = new TextEncoder();

const ROOT_LABEL: Record<GlogLabel, string> = {
  write: "anchat-glog-write-root-v1",
  read: "anchat-glog-read-root-v1",
};
const serverRoot = (label: GlogLabel) => deriveRootKey(TEST_SEED, enc.encode(ROOT_LABEL[label]));
const keyIdOf = (label: GlogLabel) => tokenKeyId(serverRoot(label).pk);
const PINS = { [NS]: lib.deriveRoots("glog", TEST_SEED) };

/** glogToken.ts with a pin file of our choosing in place of the build's. */
function withPins(pins: unknown): typeof GlogTokenModule {
  let mod!: typeof GlogTokenModule;
  jest.isolateModules(() => {
    jest.doMock("@deployment/glogKeys", () => pins);
    mod = require("@/data/crypto/v2/glogToken");
  });
  return mod;
}

/** A log-issue server over the TEST seed: issues today and tomorrow, else GLOG_KEY_DAY. */
function server(serverNowMs: () => number) {
  const calls: number[] = [];
  const issue = async (req: { label: GlogLabel; key_day: number; blinded: string[] }) => {
    calls.push(req.key_day);
    const today = glogDayOf(serverNowMs());
    if (req.key_day !== today && req.key_day !== today + 1) {
      throw Object.assign(new Error("GLOG_KEY_DAY"), {
        code: "GLOG_KEY_DAY",
        details: { current: today },
      });
    }
    const ans = blindEvaluateBatch(
      serverRoot(req.label),
      req.blinded.map(b => fromBase64(b)),
      glogInfo(req.label, req.key_day),
    );
    return {
      key_day: req.key_day,
      key_id: keyIdOf(req.label),
      evaluated: ans.evaluated.map(e => toBase64(e)),
      proof: toBase64(ans.proof),
    };
  };
  return { issue, calls };
}

const at = (y: number, mo: number, d: number, hh = 0, mm = 0, ss = 0, ms = 0) =>
  Date.UTC(y, mo - 1, d, hh, mm, ss, ms);
const clockAt = (ms: number) => ({ nowMs: () => ms });

beforeAll(() => core.rngHealthCheck());

describe("glog-voprf.json, across implementations", () => {
  it("the pin script and the noble server derive each root as the Go server does", () => {
    // MUTATION: one root label for both labels, or DeriveKeyPair under VOPRF, and a root moves.
    expect(Object.keys(lib.FAMILIES.glog.roots).sort()).toEqual(["read", "write"]);
    const pins = lib.deriveRoots("glog", TEST_SEED);
    for (const r of V.roots) {
      expect(r.root_label).toBe(ROOT_LABEL[r.label]);
      expect(lib.FAMILIES.glog.roots[r.label]).toBe(r.root_label);
      expect(hex(serverRoot(r.label).pk)).toBe(r.public_key);
      expect(pins[r.label]).toEqual({ key_id: r.key_id, public_key: toBase64(h(r.public_key)) });
    }
  });

  it("builds each token's info, input and spent hash as the server does", () => {
    for (const t of V.tokens) {
      expect(Buffer.from(glogInfo(t.label, t.key_day)).toString()).toBe(t.info);
      expect(t.info).toBe(`anchat-glog-${t.label}-v1:${t.key_day}`);
      const x = glogTokenInput(t.label, h(t.nonce));
      expect(hex(x)).toBe(t.input);
      expect(Buffer.from(x.subarray(0, x.length - 32)).toString()).toBe(
        `anchat-glog-${t.label}-v1`,
      );
      expect(glogTokenHash(t.key_day, x)).toBe(t.token_hash);
    }
  });

  it("blinds and finalizes each round through the core to the y the Go server evaluates", () => {
    // MUTATION: a client input or info that differs from the server's (a day inside the
    // input, the day left out of the info, another label) finalizes to a y the server
    // never recomputes.
    for (const t of V.tokens) {
      const x = h(t.input);
      const info = glogInfo(t.label, t.key_day);
      expect(hex(core.poprfTweakedKey(h(t.public_key), info))).toBe(t.tweaked_key);
      expect(hex(tweakedKey(serverRoot(t.label), info))).toBe(t.tweaked_key);
      const state = core.poprfBlindDerand(x, info, h(t.public_key), h(t.blind));
      expect(hex(state.blindedElement)).toBe(t.blinded);
      const y = core.poprfFinalize(
        h(t.public_key),
        info,
        x,
        state.blind,
        state.blindedElement,
        h(t.evaluated),
        h(t.proof),
      );
      expect(hex(y)).toBe(t.y);
      expect(hex(evaluate(serverRoot(t.label), x, info))).toBe(t.y);
    }
  });

  it("finishes a live issuance into the token the server redeems, with its wire form", () => {
    const m = withPins(PINS);
    for (const t of V.tokens.filter(tk => tk.key_day === DAY)) {
      const x = glogTokenInput(t.label, h(t.nonce));
      const info = glogInfo(t.label, DAY);
      const state = core.poprfBlind(x, info, h(t.public_key));
      const ans = blindEvaluateBatch(serverRoot(t.label), [state.blindedElement], info);
      const [tok] = m.finishGlogIssue(
        {
          label: t.label,
          keyDay: DAY,
          namespace: NS,
          items: [{ nonce: h(t.nonce), input: x, ...state }],
        },
        {
          key_day: DAY,
          key_id: t.key_id,
          evaluated: [toBase64(ans.evaluated[0])],
          proof: toBase64(ans.proof),
        },
        NS,
      );
      expect(hex(tok.output)).toBe(t.y);
      expect(tok.tokenHash).toBe(t.token_hash);
      expect(encodeGlogToken(tok)).toEqual(t.token);
    }
  });
});

describe("glogToken.ts", () => {
  it("picks the key day from the server clock, across the day's turn", () => {
    const last = at(2026, 11, 15, 23, 59, 59, 999);
    const turn = at(2026, 11, 16);
    expect(glogDayOf(last)).toBe(DAY);
    expect(glogDayOf(turn)).toBe(DAY + 1);
    expect(glogKeyDayFor(clockAt(last), "today")).toBe(DAY);
    expect(glogKeyDayFor(clockAt(last), "tomorrow")).toBe(DAY + 1);
    expect(glogKeyDayFor(clockAt(turn), "today")).toBe(DAY + 1);
    expect(() => glogDayOf(Number.NaN)).toThrow(RangeError);
  });

  it("asks for nothing under a root this build does not pin", () => {
    // MUTATION: drop the pin check from prepareGlogIssue and a request goes out for
    // tokens the app could never accept.
    // The build's own file pins example-ns only (token-keys --family glog).
    expect(() => prepareGlogIssue("write", DAY, 64, "devnet/anchat-unpinned")).toThrow(
      expect.objectContaining({ code: "GLOG_KEY_NOT_PINNED" }),
    );
    const m = withPins(PINS);
    expect(() => m.prepareGlogIssue("read", DAY, 1, "devnet/other-ns")).toThrow(
      expect.objectContaining({ code: "GLOG_KEY_NOT_PINNED" }),
    );
    expect(() =>
      withPins({ [NS]: { write: PINS[NS].write } }).prepareGlogIssue("read", DAY, 1, NS),
    ).toThrow(expect.objectContaining({ code: "GLOG_KEY_NOT_PINNED" }));
    // A pinned root serves any day: nothing is pinned per day any more. Which days
    // the server takes is its own rule (GLOG_KEY_DAY), and a day must be a day.
    expect(m.prepareGlogIssue("write", DAY + 2, 1, NS).request.key_day).toBe(DAY + 2);
    expect(() => m.prepareGlogIssue("write", 19000, 1, NS)).toThrow(RangeError);
    const { request, pending } = m.prepareGlogIssue("write", DAY, 64, NS);
    expect(request).toMatchObject({ label: "write", key_day: DAY });
    expect(new Set(request.blinded).size).toBe(64);
    expect(pending.items).toHaveLength(64);
    expect(() => m.prepareGlogIssue("write", DAY, 0, NS)).toThrow(RangeError);
    expect(() => m.prepareGlogIssue("write", DAY, 65, NS)).toThrow(RangeError);
  });

  it("checks the proof against the pinned root's tweaked key for the label and day", async () => {
    // MUTATION: skip the proof, check it against the root itself, or leave the day out of
    // the info, and a server could answer one device under a key or a day of its own.
    const m = withPins(PINS);
    const code = (answer: unknown, label: GlogLabel = "write") => {
      const { request, pending } = m.prepareGlogIssue(label, DAY, 3, NS);
      try {
        m.finishGlogIssue(
          pending,
          (answer as (b: string[]) => unknown)(request.blinded) as never,
          NS,
        );
      } catch (e) {
        return (e as { code?: string }).code ?? String(e);
      }
      return "accepted";
    };
    const answerUnder =
      (label: GlogLabel, day: number, keyId = keyIdOf("write")) =>
      (blinded: string[]) => {
        const ans = blindEvaluateBatch(
          serverRoot(label),
          blinded.map(b => fromBase64(b)),
          glogInfo(label, day),
        );
        return {
          key_day: DAY,
          key_id: keyId,
          evaluated: ans.evaluated.map(e => toBase64(e)),
          proof: toBase64(ans.proof),
        };
      };
    expect(code(answerUnder("write", DAY))).toBe("accepted");
    // Tomorrow's info, the read root: valid proofs, not under the pinned root and the day.
    expect(code(answerUnder("write", DAY + 1))).toBe("GLOG_PROOF_INVALID");
    expect(code(answerUnder("read", DAY))).toBe("GLOG_PROOF_INVALID");
    expect(code(answerUnder("read", DAY, keyIdOf("read")), "read")).toBe("accepted");
    // An answer naming a root this build does not pin (the read root's id for a write).
    expect(code(answerUnder("read", DAY, keyIdOf("read")))).toBe("GLOG_KEY_ID_UNKNOWN");
    const altered = (blinded: string[]) => {
      const a = answerUnder("write", DAY)(blinded);
      const p = fromBase64(a.proof);
      p[2] ^= 1;
      return { ...a, proof: toBase64(p) };
    };
    expect(code(altered)).toBe("GLOG_PROOF_INVALID");
    const shaped =
      (f: (a: ReturnType<ReturnType<typeof answerUnder>>) => unknown) => (blinded: string[]) =>
        f(answerUnder("write", DAY)(blinded));
    expect(code(shaped(a => ({ ...a, key_day: DAY + 1 })))).toBe("GLOG_ANSWER_MALFORMED");
    expect(code(shaped(a => ({ ...a, key_id: undefined })))).toBe("GLOG_ANSWER_MALFORMED");
    expect(code(shaped(a => ({ ...a, key_id: a.key_id.slice(2) })))).toBe("GLOG_ANSWER_MALFORMED");
    expect(code(shaped(a => ({ ...a, evaluated: a.evaluated.slice(1) })))).toBe(
      "GLOG_ANSWER_MALFORMED",
    );
    expect(code(shaped(a => ({ ...a, proof: `${a.proof}\n` })))).toBe("GLOG_ANSWER_MALFORMED");
    expect(code(shaped(() => null))).toBe("GLOG_ANSWER_MALFORMED");
  });

  it("re-selects the day once on GLOG_KEY_DAY { current }, and only once", async () => {
    const m = withPins(PINS);
    // The device's server clock is a second behind the turn; the server is past it.
    const deviceMs = at(2026, 11, 15, 23, 59, 59, 500);
    const serverMs = at(2026, 11, 16, 0, 0, 0, 500);
    const s = server(() => serverMs);
    // The device asks "today" as 20772; the server's today is 20773 (it issues 20773
    // and 20774), so 20772 is GLOG_KEY_DAY { current: 20773 } and the device asks
    // 20773, once.
    const today = await m.issueGlogTokens(
      { issue: s.issue, clock: clockAt(deviceMs), namespace: NS },
      "read",
      "today",
      4,
    );
    expect(s.calls).toEqual([DAY, DAY + 1]);
    expect(today.every(t => t.keyDay === DAY + 1 && t.label === "read")).toBe(true);
    for (const t of today) {
      expect(hex(t.output)).toBe(
        hex(
          evaluate(serverRoot("read"), glogTokenInput("read", t.nonce), glogInfo("read", DAY + 1)),
        ),
      );
    }
    // The prefetch at the same instant: 20773 is the server's today, issued as is.
    const s2 = server(() => serverMs);
    await m.issueGlogTokens(
      { issue: s2.issue, clock: clockAt(deviceMs), namespace: NS },
      "write",
      "tomorrow",
      2,
    );
    expect(s2.calls).toEqual([DAY + 1]);

    // A server that refuses the corrected day too: thrown, no third request.
    const calls: number[] = [];
    const stubborn = async (req: { key_day: number }) => {
      calls.push(req.key_day);
      throw Object.assign(new Error("GLOG_KEY_DAY"), {
        code: "GLOG_KEY_DAY",
        details: { current: DAY + 1 },
      });
    };
    await expect(
      m.issueGlogTokens(
        { issue: stubborn, clock: clockAt(deviceMs), namespace: NS },
        "read",
        "today",
        1,
      ),
    ).rejects.toMatchObject({ code: "GLOG_KEY_DAY" });
    expect(calls).toEqual([DAY, DAY + 1]);

    // A prefetch corrected to the server's tomorrow asks once more, and no third time.
    const calls3: number[] = [];
    const ahead = async (req: { key_day: number }) => {
      calls3.push(req.key_day);
      throw Object.assign(new Error("GLOG_KEY_DAY"), {
        code: "GLOG_KEY_DAY",
        details: { current: DAY + 1 },
      });
    };
    await expect(
      m.issueGlogTokens(
        { issue: ahead, clock: clockAt(deviceMs), namespace: NS },
        "read",
        "tomorrow",
        1,
      ),
    ).rejects.toMatchObject({ code: "GLOG_KEY_DAY" });
    expect(calls3).toEqual([DAY + 1, DAY + 2]);

    // Any other refusal is thrown as it came, with no retry.
    const calls4: number[] = [];
    const other = async (req: { key_day: number }) => {
      calls4.push(req.key_day);
      throw Object.assign(new Error("GLOG_COUNT_MISMATCH"), {
        code: "GLOG_COUNT_MISMATCH",
        details: {},
      });
    };
    await expect(
      m.issueGlogTokens(
        { issue: other, clock: clockAt(deviceMs), namespace: NS },
        "read",
        "today",
        1,
      ),
    ).rejects.toMatchObject({ code: "GLOG_COUNT_MISMATCH" });
    expect(calls4).toEqual([DAY]);
  });

  it("refuses a GLOG_KEY_DAY more than a day from the server clock, or one without a day", () => {
    // MUTATION: take any `current` and a server steers one device onto a key day
    // nobody else uses, and links its tokens.
    const clock = clockAt(at(2026, 11, 15, 12));
    const refusal = (current: unknown) => ({ code: "GLOG_KEY_DAY", details: { current } });
    expect(correctedGlogKeyDay(refusal(DAY + 1), "today", clock)).toBe(DAY + 1);
    expect(correctedGlogKeyDay(refusal(DAY - 1), "tomorrow", clock)).toBe(DAY);
    expect(() => correctedGlogKeyDay(refusal(DAY + 2), "today", clock)).toThrow(
      expect.objectContaining({ code: "GLOG_KEY_DAY_IMPLAUSIBLE" }),
    );
    expect(() => correctedGlogKeyDay(refusal(202611), "today", clock)).toThrow(
      expect.objectContaining({ code: "GLOG_KEY_DAY_IMPLAUSIBLE" }),
    );
    expect(() => correctedGlogKeyDay(refusal("20773"), "today", clock)).toThrow(
      expect.objectContaining({ code: "GLOG_ANSWER_MALFORMED" }),
    );
    expect(correctedGlogKeyDay({ code: "GLOG_BUDGET" }, "today", clock)).toBeNull();
    expect(correctedGlogKeyDay(new Error("x"), "today", clock)).toBeNull();
  });

  it("the pin file has one shape: per namespace, one root per label", () => {
    // MUTATION: drop a check in readGlogKeyPins and a malformed pin loads.
    const write = PINS[NS].write;
    const read = PINS[NS].read;
    expect(readGlogKeyPins({}).size).toBe(0);
    expect(readGlogKeyPins({ "devnet/ns": { write } }).get("devnet/ns")?.write?.keyId).toBe(
      write.key_id,
    );
    expect(readGlogKeyPins({ "devnet/ns": { write } }).get("devnet/ns")?.read).toBeUndefined();
    expect(
      hex(readGlogKeyPins({ "devnet/ns": { write, read } }).get("devnet/ns")!.read!.publicKey),
    ).toBe(hex(serverRoot("read").pk));
    const bad: unknown[] = [
      [],
      null,
      { ns: [] },
      { "devnet/ns": {} },
      { "devnet/ns": { write: [] } },
      { "devnet/ns": { write: [write] } },
      { "devnet/ns": { intro: write } },
      { "N S": { write } },
      { "devnet/ns": { write: { ...write, key_id: read.key_id } } },
      { "devnet/ns": { write: { ...write, public_key: write.public_key.slice(0, 40) } } },
      { "devnet/ns": { write: { ...write, note: "x" } } },
      // The old per-day list is not a pin file any more.
      { "devnet/ns": { write: [{ day: DAY, public_key: write.public_key }] } },
    ];
    for (const b of bad) {
      expect(() => readGlogKeyPins(b)).toThrow(
        expect.objectContaining({ code: "GLOG_KEY_LIST_MALFORMED" }),
      );
    }
    // The example overlay's file, pinned by token-keys' own derivation; a real
    // overlay is held to the same reader by `pnpm config:check`.
    const pinned = JSON.parse(
      readFileSync(resolve(__dirname, "../fixtures/config/keys/glogKeys.json"), "utf8"),
    );
    // Pinned for example-ns by token-keys; it must read under the one shape.
    expect([...readGlogKeyPins(pinned).keys()]).toEqual([
      "devnet/example-ns",
      "testnet/example-ns",
    ]);
  });
});

describe("scripts/token-keys (the glog family)", () => {
  it("never changes a pinned root, and keeps the intro family's file apart", () => {
    // MUTATION: let mergeRoots overwrite a pinned root and a seed change would
    // silently invalidate every token in flight.
    const merged = lib.mergeRoots({}, NS, "glog", PINS[NS]);
    expect(merged).toEqual(PINS);
    expect(readGlogKeyPins(merged).get(NS)?.write?.keyId).toBe(keyIdOf("write"));
    const other = lib.deriveRoots("glog", new Uint8Array(32).fill(1));
    expect(() => lib.mergeRoots(merged, NS, "glog", other)).toThrow(/rotation/);
    expect(lib.FAMILIES.glog.pins).toBe("glogKeys");
    expect(lib.FAMILIES.glog.seedEnv).toBe("GLOG_OPRF_SEED");
    expect(() => lib.mergeRoots({}, NS, "glog", { intro: PINS[NS].write })).toThrow(/label/);
  });

  it("the script refuses to run without the family's seed, and writes nothing", () => {
    for (const [family, file, env] of [
      ["glog", "glogKeys.json", "GLOG_OPRF_SEED"],
      ["intro", "introKeys.json", "INTRO_OPRF_SEED"],
    ]) {
      // A config overlay of its own, holding the example overlay's pin file.
      const overlay = mkdtempSync(join(tmpdir(), "token-keys-"));
      mkdirSync(join(overlay, "keys"));
      const pinsPath = join(overlay, "keys", file);
      copyFileSync(resolve(__dirname, `../fixtures/config/keys/${file}`), pinsPath);
      const before = readFileSync(pinsPath, "utf8");
      const childEnv: NodeJS.ProcessEnv = { ...process.env, ANCHAT_CONFIG_DIR: overlay };
      delete childEnv[env];
      const r = spawnSync(
        process.execPath,
        [
          resolve(__dirname, "../../scripts/token-keys.mjs"),
          "--network",
          "example-devnet",
          "--namespace",
          "glog-test",
          "--family",
          family,
        ],
        { env: childEnv, encoding: "utf8" },
      );
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`${env} must be 64 hex characters`);
      expect(readFileSync(pinsPath, "utf8")).toBe(before);
      rmSync(overlay, { recursive: true, force: true });
    }
  });
});
