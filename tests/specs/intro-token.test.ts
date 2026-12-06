/**
 * Intro and lookup tokens: RFC 9497 POPRF, ristretto255-SHA512,
 * since (one root per purpose, the month the public
 * info).
 *
 * `tests/vectors/poprf.json` through the crypto core's Node addon (the Rust that
 * runs on the phone) and an @noble/curves server (tests/helpers/poprfServer.ts):
 * the RFC's own Appendix A.1.3 verbatim, all three vectors, our roots, tweaked
 * keys, tokens and day-sized batches, and every refusal the client side can meet.
 * Then the app's module (`introToken.ts`): a request is never sent for a purpose
 * this build pins no root for, an answer under a root it does not pin is refused
 * by name, an answer proved under another month's info does not verify, and the
 * pin file has one shape. `cargo test` (poprf_vectors.rs) and the Go server
 * (serverless/introvoprf, which wrote the file) read the same vectors.
 *
 * The VOPRF that stays (the directory's key) is held to Appendix A.1.2
 * (`voprf.json`) here too.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as core from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type * as IntroTokenModule from "@/data/crypto/v2/introToken";
import {
  correctedIntroKeyEpoch,
  currentIntroKeyEpoch,
  encodeIntroToken,
  type IntroTokenError,
  type PendingIntroIssue,
  pinnedTokenRoot,
  prepareIntroIssue,
  readIntroKeyPins,
  tokenInfo,
  tokenInput,
  tokenKeyId,
  tokenRootPurpose,
} from "@/data/crypto/v2/introToken";
import { blindEvaluateBatch, deriveRootKey, evaluate, tweakedKey } from "../helpers/poprfServer";

type Pin = { key_id: string; public_key: string };
const lib = require("../../scripts/token-keys-lib.cjs") as {
  FAMILIES: Record<string, { seedEnv: string; pins: string; roots: Record<string, string> }>;
  deriveKeyPairPoprf: (seed: Uint8Array, keyInfo: Uint8Array) => { sk: bigint; pk: Uint8Array };
  keyId: (pk: Uint8Array) => string;
  parseSeedHex: (text: unknown, name: string) => Uint8Array;
  deriveRoots: (family: string, seed: Uint8Array) => Record<string, Pin>;
  mergeRoots: (
    file: Record<string, Record<string, Pin>>,
    namespace: string,
    family: string,
    roots: Record<string, Pin>,
  ) => Record<string, Record<string, Pin>>;
};

const P = JSON.parse(readFileSync(resolve(__dirname, "../vectors/poprf.json"), "utf8")) as Record<
  string,
  any
>;
const V = JSON.parse(readFileSync(resolve(__dirname, "../vectors/voprf.json"), "utf8")) as Record<
  string,
  any
>;
const h = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hs = (a: string[]) => a.map(h);
const ascii = (s: string) => new TextEncoder().encode(s);

beforeAll(() => core.rngHealthCheck());

describe("the core and the noble server against poprf.json", () => {
  it("pass RFC 9497 Appendix A.1.3 verbatim (POPRF), the batch of two included", () => {
    // MUTATION: the mode byte, the tweaked key (pkS + m·G), the info in the
    // proof's key or in Finalize's hash drifting changes a value the RFC states.
    const rfc = P.rfc9497;
    expect(rfc.vectors).toHaveLength(3);
    const key = deriveRootKey(h(rfc.seed), h(rfc.key_info));
    expect(hex(key.pk)).toBe(rfc.pk);
    for (const v of rfc.vectors) {
      const info = h(v.info);
      const inputs = hs(v.inputs);
      const blinded = inputs.map(
        (x: Uint8Array, i: number) =>
          core.poprfBlindDerand(x, info, h(rfc.pk), h(v.blinds[i])).blindedElement,
      );
      expect(blinded.map(hex)).toEqual(v.blinded);
      const ans = blindEvaluateBatch(key, blinded, info, h(v.proof_random_scalar));
      expect(ans.evaluated.map(hex)).toEqual(v.evaluated);
      expect(hex(ans.proof)).toBe(v.proof);
      const outputs = core.poprfFinalizeBatch(
        h(rfc.pk),
        info,
        inputs,
        hs(v.blinds),
        blinded,
        hs(v.evaluated),
        h(v.proof),
      );
      expect(outputs.map(hex)).toEqual(v.outputs);
      expect(inputs.map((x: Uint8Array) => hex(evaluate(key, x, info)))).toEqual(v.outputs);
      if (inputs.length === 1) {
        expect(
          hex(
            core.poprfFinalize(
              h(rfc.pk),
              info,
              inputs[0],
              h(v.blinds[0]),
              blinded[0],
              h(v.evaluated[0]),
              h(v.proof),
            ),
          ),
        ).toBe(v.outputs[0]);
      }
    }
  });

  it("derive each root, and each tweaked key, as the server does", () => {
    for (const r of P.roots) {
      const k = deriveRootKey(h(r.seed), ascii(r.label));
      expect(hex(k.pk)).toBe(r.public_key);
      expect(tokenKeyId(k.pk)).toBe(r.key_id);
    }
    const rootOf = (family: string) => h(P.roots.find((r: any) => r.name === family).public_key);
    for (const i of P.infos) {
      expect(hex(tokenInfo(i.family, i.epoch))).toBe(hex(ascii(i.info)));
      expect(hex(core.poprfTweakedKey(rootOf(i.family), ascii(i.info)))).toBe(i.tweaked_key);
      const r = P.roots.find((x: any) => x.name === i.family);
      expect(hex(tweakedKey(deriveRootKey(h(r.seed), ascii(r.label)), ascii(i.info)))).toBe(
        i.tweaked_key,
      );
    }
  });

  it("build, blind and finalize each intro and lookup token", () => {
    for (const t of P.tokens) {
      const input =
        t.family === "intro"
          ? core.introTokenInput(t.epoch, h(t.nonce))
          : core.lookupTokenInput(t.epoch, h(t.nonce));
      expect(hex(input)).toBe(t.input);
      expect(input.length).toBe(
        t.family === "intro" ? P.constants.token_input_bytes : P.constants.lookup_token_input_bytes,
      );
      const info = tokenInfo(t.family, t.epoch);
      expect(Buffer.from(info).toString()).toBe(t.info);
      const state = core.poprfBlindDerand(input, info, h(t.public_key), h(t.blind));
      expect(hex(state.blindedElement)).toBe(t.blinded);
      const y = core.poprfFinalize(
        h(t.public_key),
        info,
        input,
        state.blind,
        state.blindedElement,
        h(t.evaluated),
        h(t.proof),
      );
      expect(hex(y)).toBe(t.y);
      expect(hex(core.sha256(input))).toBe(t.token_hash);
      expect(tokenKeyId(h(t.public_key))).toBe(t.key_id);
    }
  });

  it("finalize a FREE intro day (20) and a lookup day (50) under one proof", () => {
    for (const b of P.batch) {
      const ys = core.poprfFinalizeBatch(
        h(b.public_key),
        ascii(b.info),
        hs(b.inputs),
        hs(b.blinds),
        hs(b.blinded),
        hs(b.evaluated),
        h(b.proof),
      );
      expect(ys.map(hex)).toEqual(b.ys);
      expect(ys).toHaveLength(b.n);
    }
  });

  it("name each client-side refusal", () => {
    // MUTATION: verify against the root instead of the tweaked key, map a failed
    // proof to AnswerMalformed (or InvalidInput), or accept a non-canonical
    // element, and a refusal changes its name or becomes a token.
    let seen = 0;
    for (const r of P.refusals) {
      if (r.op === "blind") {
        seen++;
        expect(() =>
          core.poprfBlindDerand(h(r.input), ascii(r.info), h(r.public_key), h(r.blind)),
        ).toThrow(expect.objectContaining({ kind: "InvalidInput" }));
      } else if (r.op === "finalize") {
        seen++;
        const run = () =>
          core.poprfFinalizeBatch(
            h(r.public_key),
            ascii(r.info),
            hs(r.inputs),
            hs(r.blinds),
            hs(r.blinded),
            hs(r.evaluated),
            h(r.proof),
          );
        if (r.expect === "ok") expect(run().map(hex)).toEqual(r.outputs);
        else if (r.expect === "proof_invalid") expect(run).toThrow(core.CryptoProofError);
        else if (r.expect === "answer_malformed") {
          expect(run).toThrow(expect.objectContaining({ kind: "AnswerMalformed" }));
        } else if (r.expect === "invalid_input") {
          expect(run).toThrow(expect.objectContaining({ kind: "InvalidInput" }));
        } else throw new Error(`unknown expectation ${r.expect}`);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(19);
  });

  it("draws a fresh blind from the gated CSPRNG each time", () => {
    const t = P.tokens[0];
    const input = core.introTokenInput(t.epoch, h(t.nonce));
    const a = core.poprfBlind(input, ascii(t.info), h(t.public_key));
    const b = core.poprfBlind(input, ascii(t.info), h(t.public_key));
    expect(hex(a.blind)).not.toBe(hex(b.blind));
    expect(hex(a.blindedElement)).not.toBe(hex(b.blindedElement));
  });
});

describe("the core against voprf.json (the directory's VOPRF)", () => {
  it("passes RFC 9497 Appendix A.1.2 verbatim, and names each refusal", () => {
    const rfc = V.rfc9497;
    for (const v of rfc.vectors) {
      const inputs = hs(v.inputs);
      const blinded = inputs.map(
        (x: Uint8Array, i: number) => core.voprfBlindDerand(x, h(v.blinds[i])).blindedElement,
      );
      expect(blinded.map(hex)).toEqual(v.blinded);
      const outputs = core.voprfFinalizeBatch(
        h(rfc.pk),
        inputs,
        hs(v.blinds),
        blinded,
        hs(v.evaluated),
        h(v.proof),
      );
      expect(outputs.map(hex)).toEqual(v.outputs);
    }
    let seen = 0;
    for (const r of V.refusals) {
      if (r.op === "blind") {
        seen++;
        expect(() => core.voprfBlindDerand(h(r.input), h(r.blind))).toThrow(
          expect.objectContaining({ kind: "InvalidInput" }),
        );
      } else if (r.op === "finalize") {
        seen++;
        const run = () =>
          core.voprfFinalizeBatch(
            h(r.public_key),
            hs(r.inputs),
            hs(r.blinds),
            hs(r.blinded),
            hs(r.evaluated),
            h(r.proof),
          );
        if (r.expect === "ok") expect(run().map(hex)).toEqual(r.outputs);
        else if (r.expect === "proof_invalid") expect(run).toThrow(core.CryptoProofError);
        else if (r.expect === "answer_malformed") {
          expect(run).toThrow(expect.objectContaining({ kind: "AnswerMalformed" }));
        } else expect(run).toThrow(expect.objectContaining({ kind: "InvalidInput" }));
      }
    }
    expect(seen).toBeGreaterThanOrEqual(16);
  });
});

/** introToken.ts with a pin file of our choosing in place of the build's. */
function withPins(pins: unknown): typeof IntroTokenModule {
  let mod!: typeof IntroTokenModule;
  jest.isolateModules(() => {
    jest.doMock("@deployment/introKeys", () => pins);
    mod = require("@/data/crypto/v2/introToken");
  });
  return mod;
}

const B = P.batch[0];
const INTRO_ROOT = P.roots.find((r: any) => r.name === "intro");
const LOOKUP_ROOT = P.roots.find((r: any) => r.name === "lookup");
const pinOf = (r: any): Pin => ({ key_id: r.key_id, public_key: toBase64(h(r.public_key)) });
const PINS = { "devnet/vectors": { intro: pinOf(INTRO_ROOT) } };

/** The vectors' FREE-day request, as prepareIntroIssue would have made it. */
function pendingOfVectors(): PendingIntroIssue {
  return {
    purpose: "intro",
    keyEpoch: B.epoch,
    namespace: "devnet/vectors",
    items: B.nonces.map((n: string, i: number) => ({
      nonce: h(n),
      input: h(B.inputs[i]),
      blind: h(B.blinds[i]),
      blindedElement: h(B.blinded[i]),
    })),
  };
}

const answerOfVectors = () => ({
  key_epoch: B.epoch,
  key_id: B.key_id,
  evaluated: B.evaluated.map((e: string) => toBase64(h(e))),
  proof: toBase64(h(B.proof)),
});

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as IntroTokenError).code ?? (e as Error).name;
  }
  return "accepted";
};

describe("introToken.ts", () => {
  it("refuses to ask for a purpose this build pins no root for, by namespace", () => {
    // MUTATION: drop the pin check from prepareIntroIssue and a request goes out
    // for tokens the app could never accept, spending the day's budget.
    // The committed pin file pins example-ns only (token-keys); any other namespace pins nothing.
    expect(() => prepareIntroIssue(202611, 20, "devnet/anchat-unpinned")).toThrow(
      expect.objectContaining({ code: "INTRO_KEY_NOT_PINNED" }),
    );
    expect(() => pinnedTokenRoot("lookup", "devnet/anchat-x1")).toThrow(
      expect.objectContaining({ code: "LOOKUP_KEY_NOT_PINNED" }),
    );
    // Pinned, a root serves every month: there is no per-month pin left to miss.
    const m = withPins(PINS);
    for (const month of [202611, 202712, 209912]) {
      expect(m.prepareIntroIssue(month, 1, "devnet/vectors").request.key_epoch).toBe(month);
    }
    expect(() => m.prepareIntroIssue(202613, 1, "devnet/vectors")).toThrow(RangeError);
  });

  it("prepares a request of fresh blinded elements under the pinned root and the month's info", () => {
    const m = withPins(PINS);
    const { request, pending } = m.prepareIntroIssue(B.epoch, 20, "devnet/vectors");
    expect(request.key_epoch).toBe(B.epoch);
    expect(request.blinded).toHaveLength(20);
    expect(new Set(request.blinded).size).toBe(20);
    for (const b of request.blinded) expect(fromBase64(b)).toHaveLength(32);
    expect(pending.items.map(it => toBase64(it.blindedElement))).toEqual(request.blinded);
    expect(() => m.prepareIntroIssue(B.epoch, 0, "devnet/vectors")).toThrow(RangeError);
    expect(() => m.prepareIntroIssue(B.epoch, 65, "devnet/vectors")).toThrow(RangeError);
  });

  it("finishes the vectors' answer into the vectors' tokens", () => {
    const m = withPins(PINS);
    const tokens = m.finishIntroIssue(pendingOfVectors(), answerOfVectors(), "devnet/vectors");
    expect(tokens.map(t => hex(t.output))).toEqual(B.ys);
    expect(tokens.map(t => t.tokenHash)).toEqual(B.token_hashes);
    expect(tokens.every(tk => tk.purpose === "intro" && tk.keyEpoch === B.epoch)).toBe(true);
    const t = P.tokens[0];
    expect(
      encodeIntroToken({
        purpose: "intro",
        keyEpoch: t.epoch,
        nonce: h(t.nonce),
        output: h(t.y),
        tokenHash: t.token_hash,
      }),
    ).toEqual({ e: t.epoch, t: toBase64(h(t.nonce)), y: toBase64(h(t.y)) });
  });

  it("an answer under another month's info is INTRO_PROOF_INVALID; under an unpinned root INTRO_KEY_ID_UNKNOWN", () => {
    // MUTATION: verify against the root (or the answer's key) instead of the
    // pinned root's tweaked key for the request's month, and a server can steer a
    // device onto a month of its own, or a key of its own.
    const m = withPins(PINS);
    const root = deriveRootKey(h(INTRO_ROOT.seed), ascii(INTRO_ROOT.label));
    const { request, pending } = m.prepareIntroIssue(202611, 3, "devnet/vectors");
    const blinded = request.blinded.map(b => fromBase64(b));
    const answer = (info: Uint8Array, keyId = INTRO_ROOT.key_id) => {
      const a = blindEvaluateBatch(root, blinded, info);
      return {
        key_epoch: 202611,
        key_id: keyId,
        evaluated: a.evaluated.map(e => toBase64(e)),
        proof: toBase64(a.proof),
      };
    };
    expect(
      codeOf(() =>
        m.finishIntroIssue(pending, answer(tokenInfo("intro", 202612)), "devnet/vectors"),
      ),
    ).toBe("INTRO_PROOF_INVALID");
    expect(
      codeOf(() =>
        m.finishIntroIssue(pending, answer(tokenInfo("lookup", 202611)), "devnet/vectors"),
      ),
    ).toBe("INTRO_PROOF_INVALID");
    // An answer that names another root (a rotation this build does not know).
    expect(
      codeOf(() =>
        m.finishIntroIssue(
          pending,
          answer(tokenInfo("intro", 202611), LOOKUP_ROOT.key_id),
          "devnet/vectors",
        ),
      ),
    ).toBe("INTRO_KEY_ID_UNKNOWN");
    const tokens = m.finishIntroIssue(
      pending,
      answer(tokenInfo("intro", 202611)),
      "devnet/vectors",
    );
    for (const [i, tk] of tokens.entries()) {
      expect(hex(tk.output)).toBe(
        hex(evaluate(root, pending.items[i].input, tokenInfo("intro", 202611))),
      );
    }
  });

  it("an altered proof is INTRO_PROOF_INVALID; an answer of the wrong shape is INTRO_ANSWER_MALFORMED", () => {
    // MUTATION: catch the proof failure as malformed (or the reverse) and a server
    // that misbehaved reads as one that misspoke.
    const m = withPins(PINS);
    const code = (answer: unknown) =>
      codeOf(() => m.finishIntroIssue(pendingOfVectors(), answer as never, "devnet/vectors"));
    const proof = h(B.proof);
    proof[3] ^= 1;
    expect(code({ ...answerOfVectors(), proof: toBase64(proof) })).toBe("INTRO_PROOF_INVALID");
    expect(code({ ...answerOfVectors(), key_epoch: B.epoch + 1 })).toBe("INTRO_ANSWER_MALFORMED");
    const noKeyId: Record<string, unknown> = answerOfVectors();
    delete noKeyId.key_id;
    expect(code(noKeyId)).toBe("INTRO_ANSWER_MALFORMED");
    expect(code({ ...answerOfVectors(), key_id: B.key_id.toUpperCase() })).toBe(
      "INTRO_ANSWER_MALFORMED",
    );
    expect(code({ ...answerOfVectors(), evaluated: answerOfVectors().evaluated.slice(1) })).toBe(
      "INTRO_ANSWER_MALFORMED",
    );
    expect(code({ ...answerOfVectors(), proof: toBase64(h(B.proof).subarray(0, 63)) })).toBe(
      "INTRO_ANSWER_MALFORMED",
    );
    // A second spelling of the same bytes is not the server's encoding.
    expect(code({ ...answerOfVectors(), proof: `${answerOfVectors().proof}\n` })).toBe(
      "INTRO_ANSWER_MALFORMED",
    );
    // Decodes as base64, and is not a canonical element: the core's AnswerMalformed.
    const notCanonical = answerOfVectors();
    notCanonical.evaluated[0] = toBase64(
      h("f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
    );
    expect(code(notCanonical)).toBe("INTRO_ANSWER_MALFORMED");
    expect(code(answerOfVectors())).toBe("accepted");
  });

  it("names the UTC month of a server time", () => {
    expect(currentIntroKeyEpoch(Date.UTC(2026, 10, 30, 23, 59, 59, 999))).toBe(202611);
    expect(currentIntroKeyEpoch(Date.UTC(2026, 11, 1))).toBe(202612);
    expect(currentIntroKeyEpoch(Date.UTC(2027, 0, 1))).toBe(202701);
    expect(() => currentIntroKeyEpoch(Number.NaN)).toThrow(RangeError);
  });

  it("takes the server's month from INTRO_EPOCH_MISMATCH only when it is next to the device's", () => {
    // MUTATION: take any month the server names — with no per-month pin left, a
    // server could put one device on a month nobody else uses and know its tokens.
    const refusal = (current: unknown) => ({ code: "INTRO_EPOCH_MISMATCH", details: { current } });
    const dec31 = Date.UTC(2026, 11, 31, 23, 0);
    expect(correctedIntroKeyEpoch(refusal(202612), dec31)).toBe(202612);
    expect(correctedIntroKeyEpoch(refusal(202701), dec31)).toBe(202701);
    expect(correctedIntroKeyEpoch(refusal(202611), dec31)).toBe(202611);
    expect(codeOf(() => correctedIntroKeyEpoch(refusal(202702), dec31))).toBe(
      "INTRO_EPOCH_IMPLAUSIBLE",
    );
    expect(codeOf(() => correctedIntroKeyEpoch(refusal(203612), dec31))).toBe(
      "INTRO_EPOCH_IMPLAUSIBLE",
    );
    expect(codeOf(() => correctedIntroKeyEpoch(refusal(202613), dec31))).toBe(
      "INTRO_ANSWER_MALFORMED",
    );
    expect(correctedIntroKeyEpoch({ code: "INTRO_COUNT_MISMATCH" }, dec31)).toBeNull();
    expect(correctedIntroKeyEpoch(new Error("x"), dec31)).toBeNull();
  });
});

describe("keys/introKeys.json of the config overlay", () => {
  it("reads the file token-keys writes (the example overlay; `pnpm config:check` holds a real one)", () => {
    const raw = JSON.parse(
      readFileSync(resolve(__dirname, "../fixtures/config/keys/introKeys.json"), "utf8"),
    );
    const pins = readIntroKeyPins(raw);
    expect([...pins.keys()]).toEqual(["devnet/example-ns", "testnet/example-ns"]);
  });

  it("has one shape: per namespace, one root per purpose, its key id its own", () => {
    // MUTATION: drop a check in readIntroKeyPins and a malformed pin loads.
    const intro = pinOf(INTRO_ROOT);
    const lookup = pinOf(LOOKUP_ROOT);
    const ok = { "devnet/anchat-x1": { intro, lookup } };
    expect(hex(readIntroKeyPins(ok).get("devnet/anchat-x1")!.intro!.publicKey)).toBe(
      INTRO_ROOT.public_key,
    );
    expect(readIntroKeyPins(ok).get("devnet/anchat-x1")?.lookup?.keyId).toBe(LOOKUP_ROOT.key_id);
    // One purpose alone is a pin file: the other is not pinned there.
    expect(
      readIntroKeyPins({ "devnet/anchat-x1": { intro } }).get("devnet/anchat-x1")?.lookup,
    ).toBe(undefined);
    const bad: unknown[] = [
      [],
      { "devnet/anchat-x1": [] },
      { "devnet/anchat-x1": {} },
      { "devnet/anchat-x1": { intro: [intro] } },
      { "devnet/anchat-x1": { gift: intro } },
      { "Anchat X1": { intro } },
      { "devnet/anchat-x1": { intro: { ...intro, key_id: lookup.key_id } } },
      { "devnet/anchat-x1": { intro: { ...intro, key_id: intro.key_id.toUpperCase() } } },
      { "devnet/anchat-x1": { intro: { ...intro, public_key: intro.public_key.slice(0, 40) } } },
      { "devnet/anchat-x1": { intro: { ...intro, note: "x" } } },
      { "devnet/anchat-x1": { intro: { public_key: intro.public_key } } },
      // The old per-month list is not a pin file any more.
      { "devnet/anchat-x1": { intro: [{ key_epoch: 202611, public_key: intro.public_key }] } },
      // MUTATION: accept wallet purposes in a pin file and a `verify` pin of its own could
      // steer the handle checks onto a root directory.evaluate does not verify under.
      { "devnet/anchat-x1": { intro, verify: lookup } },
    ];
    for (const b of bad) {
      expect(() => readIntroKeyPins(b)).toThrow(
        expect.objectContaining({ code: "INTRO_KEY_LIST_MALFORMED" }),
      );
    }
  });
});

describe("verify tokens are the lookup root's", () => {
  it("a verify token's input label, info and pin are the lookup ones", () => {
    // MUTATION: a label, info or pin of its own for verify — directory.evaluate, which verifies
    // a token under the lookup root alone, refuses every handle check.
    const t = h("01".repeat(32));
    expect(hex(tokenInput("verify", 202611, t))).toBe(hex(core.lookupTokenInput(202611, t)));
    expect(Buffer.from(tokenInfo("verify", 202611)).toString()).toBe("anchat-lookup-key-v1:202611");
    expect(tokenRootPurpose("verify")).toBe("lookup");
    for (const p of ["intro", "lookup", "link"] as const) expect(tokenRootPurpose(p)).toBe(p);
    const m = withPins({
      "devnet/vectors": { intro: pinOf(INTRO_ROOT), lookup: pinOf(LOOKUP_ROOT) },
    });
    expect(m.pinnedTokenRoot("verify", "devnet/vectors").keyId).toBe(LOOKUP_ROOT.key_id);
    // No lookup pin: a verify request is LOOKUP_KEY_NOT_PINNED, before any request.
    expect(() =>
      withPins({ "devnet/vectors": { intro: pinOf(INTRO_ROOT) } }).prepareTokenIssue(
        "verify",
        202611,
        1,
        "devnet/vectors",
      ),
    ).toThrow(expect.objectContaining({ code: "LOOKUP_KEY_NOT_PINNED" }));
  });
});

describe("lookup tokens", () => {
  const lookupRoot = deriveRootKey(h(LOOKUP_ROOT.seed), ascii(LOOKUP_ROOT.label));
  const introRoot = deriveRootKey(h(INTRO_ROOT.seed), ascii(INTRO_ROOT.label));
  const pins = { "devnet/vectors": { intro: pinOf(INTRO_ROOT), lookup: pinOf(LOOKUP_ROOT) } };

  it('the input is "anchat-lookup-token-v1" ‖ u32be(month) ‖ t, 58 bytes, never the intro input', () => {
    // MUTATION: reuse the intro label and a lookup token would redeem as an intro token.
    const t = h("01".repeat(32));
    const x = core.lookupTokenInput(202611, t);
    expect(x).toHaveLength(58);
    expect(Buffer.from(x.subarray(0, 22)).toString()).toBe("anchat-lookup-token-v1");
    expect(hex(x.subarray(22, 26))).toBe("00031773");
    expect(hex(x.subarray(26))).toBe(hex(t));
    expect(hex(x)).not.toBe(hex(core.introTokenInput(202611, t)));
    expect(() => core.lookupTokenInput(202613, t)).toThrow(core.CryptoCoreError);
    expect(() => core.lookupTokenInput(202611, t.subarray(1))).toThrow(core.CryptoCoreError);
    expect(Buffer.from(tokenInfo("lookup", 202611)).toString()).toBe("anchat-lookup-key-v1:202611");
    expect(Buffer.from(tokenInfo("intro", 202611)).toString()).toBe("anchat-intro-key-v1:202611");
  });

  it("a namespace pinned for intro only is LOOKUP_KEY_NOT_PINNED for a lookup, before any request", () => {
    // MUTATION: fall back to the intro root and the day's lookup batch is spent on tokens the
    // server will never redeem as lookups.
    const m = withPins(PINS);
    expect(() => m.prepareTokenIssue("lookup", B.epoch, 5, "devnet/vectors")).toThrow(
      expect.objectContaining({ code: "LOOKUP_KEY_NOT_PINNED" }),
    );
  });

  it("issues under the lookup root: the request names its purpose, and each token is the server's Evaluate", () => {
    const m = withPins(pins);
    const { request, pending } = m.prepareTokenIssue("lookup", B.epoch, 3, "devnet/vectors");
    expect(request.purpose).toBe("lookup");
    expect(m.prepareIntroIssue(B.epoch, 1, "devnet/vectors").request.purpose).toBe("intro");
    const info = tokenInfo("lookup", B.epoch);
    const ans = blindEvaluateBatch(
      lookupRoot,
      request.blinded.map(b => fromBase64(b)),
      info,
    );
    const tokens = m.finishIntroIssue(
      pending,
      {
        key_epoch: B.epoch,
        key_id: LOOKUP_ROOT.key_id,
        evaluated: ans.evaluated.map(e => toBase64(e)),
        proof: toBase64(ans.proof),
      },
      "devnet/vectors",
    );
    expect(tokens).toHaveLength(3);
    for (const [i, tk] of tokens.entries()) {
      expect(tk.purpose).toBe("lookup");
      const x = core.lookupTokenInput(B.epoch, tk.nonce);
      expect(hex(x)).toBe(hex(pending.items[i].input));
      expect(hex(tk.output)).toBe(hex(evaluate(lookupRoot, x, info)));
      expect(tk.tokenHash).toBe(hex(core.sha256(x)));
    }
  });

  it("a lookup answer proved under the INTRO root is LOOKUP_PROOF_INVALID, or LOOKUP_KEY_ID_UNKNOWN when it says so", () => {
    const m = withPins(pins);
    const { request, pending } = m.prepareTokenIssue("lookup", B.epoch, 2, "devnet/vectors");
    const ans = blindEvaluateBatch(
      introRoot,
      request.blinded.map(b => fromBase64(b)),
      tokenInfo("lookup", B.epoch),
    );
    const answer = (keyId: string) => ({
      key_epoch: B.epoch,
      key_id: keyId,
      evaluated: ans.evaluated.map(e => toBase64(e)),
      proof: toBase64(ans.proof),
    });
    expect(
      codeOf(() => m.finishIntroIssue(pending, answer(LOOKUP_ROOT.key_id), "devnet/vectors")),
    ).toBe("LOOKUP_PROOF_INVALID");
    expect(
      codeOf(() => m.finishIntroIssue(pending, answer(INTRO_ROOT.key_id), "devnet/vectors")),
    ).toBe("LOOKUP_KEY_ID_UNKNOWN");
  });
});

describe("scripts/token-keys-lib.cjs (the intro family)", () => {
  it("derives the RFC's own POPRF key and the vectors' roots, with their key ids", () => {
    // MUTATION: DeriveKeyPair under the VOPRF context (or another root label) pins
    // keys the server never issues under.
    const rfc = P.rfc9497;
    expect(hex(lib.deriveKeyPairPoprf(h(rfc.seed), h(rfc.key_info)).pk)).toBe(rfc.pk);
    const roots = lib.deriveRoots("intro", h(INTRO_ROOT.seed));
    // The link root: the same derivation under its own label, computed
    // here by the spec's own POPRF server (introvoprf.DeriveLinkRoot on the server).
    const linkPk = deriveRootKey(h(INTRO_ROOT.seed), ascii("anchat-link-root-v1")).pk;
    const linkPin = { key_id: tokenKeyId(linkPk), public_key: toBase64(linkPk) };
    expect(roots).toEqual({ intro: pinOf(INTRO_ROOT), lookup: pinOf(LOOKUP_ROOT), link: linkPin });
    expect(lib.FAMILIES.intro).toEqual({
      seedEnv: "INTRO_OPRF_SEED",
      pins: "introKeys",
      roots: {
        intro: P.constants.intro_root_label,
        lookup: P.constants.lookup_root_label,
        link: "anchat-link-root-v1",
      },
    });
    // What it writes, the app reads.
    expect(
      readIntroKeyPins({ "devnet/example-ns": roots }).get("devnet/example-ns")?.intro?.keyId,
    ).toBe(INTRO_ROOT.key_id);
  });

  it("never changes a pinned root, and keeps other namespaces and labels", () => {
    // MUTATION: let mergeRoots overwrite a pinned root and a seed change would
    // silently invalidate every token in flight.
    const roots = lib.deriveRoots("intro", h(INTRO_ROOT.seed));
    const other = { "devnet/anchat-x": { intro: pinOf(LOOKUP_ROOT) } };
    const merged = lib.mergeRoots(other, "devnet/example-ns", "intro", roots);
    expect(merged["devnet/anchat-x"]).toEqual(other["devnet/anchat-x"]);
    expect(merged["devnet/example-ns"]).toEqual(roots);
    expect(lib.mergeRoots(merged, "devnet/example-ns", "intro", roots)).toEqual(merged);
    const changed = lib.deriveRoots("intro", h("11".repeat(32)));
    expect(() => lib.mergeRoots(merged, "devnet/example-ns", "intro", changed)).toThrow(/rotation/);
    expect(() => lib.mergeRoots({}, "devnet/example-ns", "intro", { write: roots.intro })).toThrow(
      /label/,
    );
    expect(() => lib.mergeRoots({}, "devnet/example-ns", "gift", roots)).toThrow(/family/);
    // The same name on testnet is another namespace with its own roots: a pin
    // under the name alone is refused, and devnet's pin is never testnet's.
    // MUTATION: the bare name accepted — one network's root read by the other.
    expect(() => lib.mergeRoots({}, "example-ns", "intro", roots)).toThrow(
      /<network>\/<namespace>/,
    );
    const both = lib.mergeRoots(merged, "testnet/example-ns", "intro", changed);
    expect(both["devnet/example-ns"]).toEqual(roots);
    expect(both["testnet/example-ns"]).toEqual(changed);
  });

  it("refuses a seed that is not 64 hex characters without echoing it", () => {
    const secret = "not-a-seed-but-secret";
    expect(() => lib.parseSeedHex(secret, "INTRO_OPRF_SEED")).toThrow(/64 hex/);
    try {
      lib.parseSeedHex(secret, "INTRO_OPRF_SEED");
    } catch (e) {
      expect((e as Error).message).not.toContain(secret);
    }
    expect(lib.parseSeedHex("07".repeat(32), "INTRO_OPRF_SEED")).toHaveLength(32);
  });
});
