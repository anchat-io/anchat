/**
 * The private directory, client side.
 *
 * A stranger is found by an exact username or pair code through a lookup that
 * carries no session, never sends the name, is paid with a lookup token, and
 * answers a sealed, signed intro record. Real crypto core, real SQLite for the
 * stub, and an in-process RFC 9497 server (`helpers/voprfServer.ts`, first held
 * to the RFC's own vectors) behind a RECORDING double of the two anonymous calls.
 *
 * `tests/vectors/directory.json` (S3's, Go and TS) is not in this clone yet: the
 * evaluations here are the RFC construction under a test key, and the property
 * that matters across languages — the client's unblinded `y` IS the server's
 * non-blinded Evaluate of the same input, so the client's tag is the stored tag
 * — is asserted directly.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

import * as core from "@/data/crypto/core";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  directoryInput,
  directoryTag,
  finishDirectoryEvaluation,
  INTRO_RECORD_BYTES,
  INTRO_RECORD_PADDED_BYTES,
  introRecordKey,
  normalizeDirectoryValue,
  openIntroRecord,
  pinnedDirectoryKey,
  prepareDirectoryEvaluation,
  readDirectoryKeyPins,
  sealIntroRecord,
  signIntroRecord,
  verifyIntroRecord,
  type DirectoryForm,
  type IntroRecordFields,
} from "@/data/crypto/v2/directoryLookup";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  directoryReadings,
  privateLookup,
  type AnonymousInvoke,
  type IntroDoorAnswer,
  type PrivateLookupDeps,
} from "@/core/use-cases/directory/privateLookup";
import { applyPeerProfile } from "@/infrastructure/profile/profileRows";
import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";
import { knownPeerName, peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";

import { count, makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  blindEvaluateBatch,
  evaluate,
  voprfKeyFromScalar,
  type VoprfServerKey,
} from "../helpers/voprfServer";

// The test namespace's directory key, and another namespace pinned to ANOTHER key
// (an answer proved under the server's key fails there: a per-user key).
jest.mock("@deployment/directoryKeys", () => {
  const { voprfKeyFromScalar: k } = require("../helpers/voprfServer");
  const b64 = (hex: string) =>
    Buffer.from(k(Uint8Array.from(Buffer.from(hex, "hex"))).pk).toString("base64");
  return {
    "devnet/test-ns": { public_key: b64("0b".repeat(31) + "05") },
    "devnet/other-ns": { public_key: b64("0c".repeat(31) + "05") },
  };
});

const SERVER_KEY = voprfKeyFromScalar(Uint8Array.from(Buffer.from("0b".repeat(31) + "05", "hex")));
const NS = "devnet/test-ns";

const V = JSON.parse(readFileSync(resolve(__dirname, "../vectors/voprf.json"), "utf8")) as Record<
  string,
  any
>;
const h = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

beforeAll(() => core.rngHealthCheck());

describe("the in-process server double", () => {
  it("answers RFC 9497 Appendix A.1.2 byte for byte", () => {
    // MUTATION: a wrong composite, challenge or Finalize transcript in the helper — every
    // later answer here would be one the Go server would never make.
    const rfc = V.rfc9497;
    const key = voprfKeyFromScalar(h(rfc.sk));
    expect(hex(key.pk)).toBe(rfc.pk);
    for (const v of rfc.vectors) {
      const out = blindEvaluateBatch(key, v.blinded.map(h), h(v.proof_random_scalar));
      expect(out.evaluated.map(hex)).toEqual(v.evaluated);
      expect(hex(out.proof)).toBe(v.proof);
      expect(v.inputs.map((x: string) => hex(evaluate(key, h(x))))).toEqual(v.outputs);
    }
  });
});

// --- directoryLookup.ts ---------------------------------------------------------

describe("the name, in the one form the server tags", () => {
  it("normalises a username to lower case and a code to upper case, and nothing else has a form", () => {
    expect(normalizeDirectoryValue("username", "Maria_K")).toBe("maria_k");
    expect(normalizeDirectoryValue("username", "9maria")).toBeNull();
    expect(normalizeDirectoryValue("username", "a".repeat(33))).toBeNull();
    expect(normalizeDirectoryValue("code", " abc234 ")).toBe("ABC234");
    expect(normalizeDirectoryValue("code", "ABCI23")).toBeNull();
    expect(directoryReadings(" @Maria ")).toEqual([{ form: "username", normalized: "maria" }]);
    expect(directoryReadings("abc234")).toEqual([
      { form: "username", normalized: "abc234" },
      { form: "code", normalized: "ABC234" },
    ]);
    expect(directoryReadings("ab cd")).toEqual([]);
    expect(directoryReadings(" @ ")).toEqual([]);
  });

  it("builds x, the tag and the record key exactly as the stored tag needs them", () => {
    // MUTATION: a label, a field order or the HKDF info changed — the client's tag would not
    // be the stored tag, and every lookup would find no one.
    const x = directoryInput("username", "maria");
    expect(hex(x)).toBe(hex(canonicalBytes(["anchat-directory-v1", "username", "maria"])));
    expect(() => directoryInput("username", "Maria")).toThrow(/normalised/);
    const y = evaluate(SERVER_KEY, x);
    expect(directoryTag(y)).toBe(hex(sha256(canonicalBytes(["anchat-directory-tag-v1", y]))));
    expect(hex(introRecordKey(y, "username"))).toBe(
      hex(
        hkdf(
          sha256,
          y,
          new Uint8Array(0),
          canonicalBytes(["anchat-intro-record-v2", "username"]),
          32,
        ),
      ),
    );
    expect(hex(introRecordKey(y, "code"))).not.toBe(hex(introRecordKey(y, "username")));
  });
});

describe("one evaluation: the proof under the pinned key, then y", () => {
  const values = [
    { form: "username" as const, normalized: "abc234" },
    { form: "code" as const, normalized: "ABC234" },
  ];

  it("unblinds to the server's own Evaluate of the same input, both forms under one proof", () => {
    // MUTATION: finalize with the wrong input or blind — y would differ from what the server
    // stores, and the tag would match nothing.
    const { blinded, pending } = prepareDirectoryEvaluation(NS, values);
    expect(blinded).toHaveLength(2);
    const ans = blindEvaluateBatch(SERVER_KEY, blinded.map(fromBase64));
    const secrets = finishDirectoryEvaluation(pending, {
      evaluated: ans.evaluated.map(toBase64),
      proof: toBase64(ans.proof),
    });
    expect(secrets.map(s => s.form)).toEqual(["username", "code"]);
    for (const s of secrets) {
      expect(hex(s.y)).toBe(hex(evaluate(SERVER_KEY, directoryInput(s.form, s.normalized))));
      expect(s.tag).toBe(directoryTag(s.y));
    }
  });

  it("a proof under another key, or an altered one, is DIRECTORY_PROOF_INVALID", () => {
    // MUTATION: catch the proof failure as malformed (or skip the check) and a server
    // evaluating one searcher under a key of its own would go unnoticed.
    const { blinded, pending } = prepareDirectoryEvaluation("devnet/other-ns", values);
    const ans = blindEvaluateBatch(SERVER_KEY, blinded.map(fromBase64));
    expect(() =>
      finishDirectoryEvaluation(pending, {
        evaluated: ans.evaluated.map(toBase64),
        proof: toBase64(ans.proof),
      }),
    ).toThrow(expect.objectContaining({ code: "DIRECTORY_PROOF_INVALID" }));

    const p2 = prepareDirectoryEvaluation(NS, values);
    const a2 = blindEvaluateBatch(SERVER_KEY, p2.blinded.map(fromBase64));
    const proof = Uint8Array.from(a2.proof);
    proof[5] ^= 1;
    expect(() =>
      finishDirectoryEvaluation(p2.pending, {
        evaluated: a2.evaluated.map(toBase64),
        proof: toBase64(proof),
      }),
    ).toThrow(expect.objectContaining({ code: "DIRECTORY_PROOF_INVALID" }));
  });

  it("an answer of the wrong shape is DIRECTORY_ANSWER_MALFORMED, never a proof failure", () => {
    const { blinded, pending } = prepareDirectoryEvaluation(NS, values);
    const ans = blindEvaluateBatch(SERVER_KEY, blinded.map(fromBase64));
    const good = { evaluated: ans.evaluated.map(toBase64), proof: toBase64(ans.proof) };
    for (const bad of [
      null,
      { ...good, evaluated: good.evaluated.slice(1) },
      { ...good, proof: good.proof.slice(0, 20) },
      { ...good, proof: `${good.proof}\n` },
      {
        ...good,
        evaluated: [
          good.evaluated[0],
          "f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        ],
      },
    ]) {
      expect(() => finishDirectoryEvaluation(pending, bad)).toThrow(
        expect.objectContaining({ code: "DIRECTORY_ANSWER_MALFORMED" }),
      );
    }
  });

  it("a namespace this build pins no key for is refused before anything is blinded", () => {
    expect(() => prepareDirectoryEvaluation("devnet/example-ns", values)).toThrow(
      expect.objectContaining({ code: "DIRECTORY_KEY_NOT_PINNED" }),
    );
    expect(() => pinnedDirectoryKey("nowhere")).toThrow(
      expect.objectContaining({ code: "DIRECTORY_KEY_NOT_PINNED" }),
    );
  });
});

describe("keys/directoryKeys.json of the config overlay", () => {
  it("has one shape: one public key per namespace", () => {
    // MUTATION: drop a check in readDirectoryKeyPins and a malformed list loads.
    const pk = toBase64(SERVER_KEY.pk);
    expect(readDirectoryKeyPins({ "devnet/example-ns": { public_key: pk } }).size).toBe(1);
    expect(readDirectoryKeyPins({}).size).toBe(0);
    for (const bad of [
      [],
      { "devnet/example-ns": pk },
      { "Anchat v1": { public_key: pk } },
      { "devnet/example-ns": { public_key: pk.slice(0, 40) } },
      { "devnet/example-ns": { public_key: pk, key_epoch: 202611 } },
    ]) {
      expect(() => readDirectoryKeyPins(bad)).toThrow(
        expect.objectContaining({ code: "DIRECTORY_KEY_LIST_MALFORMED" }),
      );
    }
    const raw = JSON.parse(
      readFileSync(resolve(__dirname, "../fixtures/config/keys/directoryKeys.json"), "utf8"),
    );
    expect(() => readDirectoryKeyPins(raw)).not.toThrow();
  });
});

// --- the sealed, signed record --------------------------------------------------

const B_USER = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const B_DEVICE = "dev-b1";
const B_KEYS = core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x31));
const OTHER_KEYS = core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x32));
const DOOR = "cap.v1.intro-door-token-of-b";
const DOOR_ID = "b0000000000000000000000000000001";

const fields = (form: DirectoryForm, over: Partial<IntroRecordFields> = {}): IntroRecordFields => ({
  suite: CURRENT_SUITE.id,
  form,
  userId: B_USER,
  introDoorId: DOOR_ID,
  introDoorToken: DOOR,
  doorExpiresMin: 29_400_000,
  publishedMin: 29_390_000,
  deviceId: B_DEVICE,
  ...over,
});

const secretFor = (form: DirectoryForm, normalized: string) => {
  const y = evaluate(SERVER_KEY, directoryInput(form, normalized));
  return { y, tag: directoryTag(y), recordKey: introRecordKey(y, form) };
};

const rosterOfB = (over: Partial<{ userId: string; key: Uint8Array | null }> = {}) => ({
  userId: over.userId ?? B_USER,
  identityKeyOf: (d: string) =>
    d === B_DEVICE ? (over.key === undefined ? B_KEYS.publicKey : over.key) : null,
});

describe("the intro record", () => {
  it("seals to exactly 2048 bytes and opens to the signed fields", () => {
    const { recordKey } = secretFor("username", "bob");
    const blob = sealIntroRecord(signIntroRecord(fields("username"), B_KEYS.secretKey), recordKey);
    expect(blob).toHaveLength(INTRO_RECORD_BYTES);
    const opened = openIntroRecord(blob, recordKey, "username");
    expect(opened).toMatchObject(fields("username"));
    expect(() => verifyIntroRecord(opened, rosterOfB())).not.toThrow();
  });

  it("anything that does not open is INTRO_RECORD_ABSENT: another name's key, random bytes", () => {
    // MUTATION: open the random slot as malformed (or as found) — "no such name", Invite Only
    // and vanished would become distinguishable from each other.
    const { recordKey } = secretFor("username", "bob");
    const blob = sealIntroRecord(signIntroRecord(fields("username"), B_KEYS.secretKey), recordKey);
    expect(() => openIntroRecord(blob, secretFor("username", "bab").recordKey, "username")).toThrow(
      expect.objectContaining({ code: "INTRO_RECORD_ABSENT" }),
    );
    expect(() => openIntroRecord(core.randomBytes(2048), recordKey, "username")).toThrow(
      expect.objectContaining({ code: "INTRO_RECORD_ABSENT" }),
    );
  });

  it("a record that opens and is not this answer is INTRO_RECORD_MALFORMED", () => {
    const { recordKey } = secretFor("code", "ABC234");
    // A username record sealed under the code's key: the form is bound.
    const wrongForm = sealIntroRecord(
      signIntroRecord(fields("username"), B_KEYS.secretKey),
      recordKey,
    );
    expect(() => openIntroRecord(wrongForm, recordKey, "code")).toThrow(
      expect.objectContaining({ code: "INTRO_RECORD_MALFORMED" }),
    );
    // Padding that is not zeros.
    const nonce = new Uint8Array(24).fill(9);
    const plain = canonicalBytes([
      "anchat-intro-record-v2",
      1,
      "code",
      B_USER,
      DOOR_ID,
      DOOR,
      1,
      1,
      B_DEVICE,
      new Uint8Array(64),
    ]);
    const padded = new Uint8Array(INTRO_RECORD_PADDED_BYTES);
    new DataView(padded.buffer).setUint32(0, plain.length, false);
    padded.set(plain, 4);
    padded[padded.length - 1] = 1;
    const blob = new Uint8Array(2048);
    blob.set(nonce);
    blob.set(core.secretboxSeal(recordKey, nonce, padded), 24);
    expect(() => openIntroRecord(blob, recordKey, "code")).toThrow(
      expect.objectContaining({ code: "INTRO_RECORD_MALFORMED", reason: "padding is not zeros" }),
    );
  });

  it("a record under a suite this build does not know is UnsupportedSuiteError, not malformed", () => {
    const { recordKey } = secretFor("code", "ABC234");
    const nonce = new Uint8Array(24).fill(7);
    const plain = canonicalBytes([
      "anchat-intro-record-v2",
      99,
      "code",
      B_USER,
      DOOR_ID,
      DOOR,
      1,
      1,
      B_DEVICE,
      new Uint8Array(64),
    ]);
    const padded = new Uint8Array(INTRO_RECORD_PADDED_BYTES);
    new DataView(padded.buffer).setUint32(0, plain.length, false);
    padded.set(plain, 4);
    const blob = new Uint8Array(2048);
    blob.set(nonce);
    blob.set(core.secretboxSeal(recordKey, nonce, padded), 24);
    expect(() => openIntroRecord(blob, recordKey, "code")).toThrow(UnsupportedSuiteError);
  });

  it("a record is the account's only if its door's roster lists the signer and the signature holds", () => {
    // MUTATION: skip any of the three checks and a record moved between accounts, or signed by
    // a device the account never listed, would be believed.
    const { recordKey } = secretFor("username", "bob");
    const forged = openIntroRecord(
      sealIntroRecord(signIntroRecord(fields("username"), OTHER_KEYS.secretKey), recordKey),
      recordKey,
      "username",
    );
    expect(() => verifyIntroRecord(forged, rosterOfB())).toThrow(
      expect.objectContaining({
        code: "INTRO_RECORD_UNSIGNED",
        reason: "the signature does not verify",
      }),
    );
    const good = openIntroRecord(
      sealIntroRecord(signIntroRecord(fields("username"), B_KEYS.secretKey), recordKey),
      recordKey,
      "username",
    );
    expect(() => verifyIntroRecord(good, rosterOfB({ key: null }))).toThrow(
      expect.objectContaining({ reason: "the signer is not on the roster" }),
    );
    expect(() =>
      verifyIntroRecord(good, rosterOfB({ userId: "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d" })),
    ).toThrow(expect.objectContaining({ reason: "the door's account is not the record's" }));
  });
});

// --- privateLookup: the flow behind a recording double ---------------------------

interface Sent {
  op: string;
  payload: Record<string, unknown>;
  options: { withoutSession?: unknown; timeoutMs?: number };
}

/** The anonymous calls, answered by the in-process server, every request recorded. */
function directoryServer(key: VoprfServerKey = SERVER_KEY) {
  const records = new Map<string, Uint8Array>();
  const sent: Sent[] = [];
  const invoke: AnonymousInvoke = async <Req extends Record<string, unknown>, Res>(
    op: string,
    payload: Req,
    options: { withoutSession: true; timeoutMs: number },
  ): Promise<Res> => {
    sent.push({ op, payload, options });
    if (op === "directory.evaluate") {
      const out = blindEvaluateBatch(key, (payload.blinded as string[]).map(fromBase64));
      return { evaluated: out.evaluated.map(toBase64), proof: toBase64(out.proof) } as Res;
    }
    if (op === "directory.find") {
      // The same 2048 bytes for a hit and a miss.
      return {
        records: (payload.tags as string[]).map(t =>
          toBase64(records.get(t) ?? core.randomBytes(2048)),
        ),
      } as Res;
    }
    throw new Error(`unexpected ${op}`);
  };
  return {
    sent,
    invoke,
    /** What the account's primary publishes: the record sealed under the name's own y. */
    publish(
      form: DirectoryForm,
      normalized: string,
      signer = B_KEYS.secretKey,
      over: Partial<IntroRecordFields> = {},
    ) {
      const s = secretFor(form, normalized);
      records.set(s.tag, sealIntroRecord(signIntroRecord(fields(form, over), signer), s.recordKey));
    },
  };
}

const TOKEN: IntroToken = {
  purpose: "lookup",
  keyEpoch: 202611,
  nonce: new Uint8Array(32).fill(1),
  output: new Uint8Array(64).fill(2),
  tokenHash: "aa".repeat(32),
};

function tokens(n = 10) {
  let left = n;
  return {
    taken: () => n - left,
    refusedCodes: [] as string[],
    refused(_t: IntroToken, code: string) {
      this.refusedCodes.push(code);
    },
    take: jest.fn(async (purpose: string) => {
      expect(purpose).toBe("lookup");
      if (left === 0) throw new TokensExhaustedError("lookup", null, null);
      left -= 1;
      return TOKEN;
    }),
  };
}

function doors(answer: Partial<IntroDoorAnswer> = {}) {
  const read = jest.fn(async (token: string): Promise<IntroDoorAnswer> => {
    expect(token).toBe(DOOR);
    return { ...rosterOfB(), tier: "PREMIUM", ...answer };
  });
  return { read };
}

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

function deps(
  over: Partial<PrivateLookupDeps> & { server?: ReturnType<typeof directoryServer> } = {},
) {
  const server = over.server ?? directoryServer();
  return {
    server,
    d: {
      namespace: NS,
      invoke: server.invoke,
      tokens: tokens(),
      introDoors: doors(),
      db,
      now: () => new Date("2026-11-08T10:00:00Z"),
      ...over,
    } as PrivateLookupDeps,
  };
}

const row = (id: string) =>
  db.raw
    .prepare(
      `SELECT username, handle_verified_for, display_name, profile_state FROM users WHERE user_id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;

describe("privateLookup: what reaches the server", () => {
  it("goes with no session, and no request carries the typed name in any form", async () => {
    // MUTATION: route a call through the account's socket (or authRpcInvoke without
    // withoutSession) and the server learns who searched; send the name and it learns for whom.
    const server = directoryServer();
    server.publish("username", "maria_k");
    const { d } = deps({ server });
    await privateLookup(" @Maria_K ", d);
    expect(server.sent.map(s => s.op)).toEqual(["directory.evaluate", "directory.find"]);
    for (const s of server.sent) {
      expect(s.options.withoutSession).toBe(true);
      expect(JSON.stringify(s.payload).toLowerCase()).not.toContain("maria");
    }
  });

  it("one token pays for both readings of a text: one evaluate of two elements, one find of two tags", async () => {
    // MUTATION: a token per reading doubles what a search costs; a second evaluate is a second spend.
    const server = directoryServer();
    const t = tokens();
    const { d } = deps({ server, tokens: t });
    expect(await privateLookup("abc234", d)).toEqual({ found: false });
    expect(t.taken()).toBe(1);
    expect((server.sent[0].payload.blinded as string[]).length).toBe(2);
    expect((server.sent[1].payload.tags as string[]).length).toBe(2);
    expect(server.sent[1].payload.lookup_token).toEqual(server.sent[0].payload.lookup_token);
  });

  it("a search takes a LOOKUP token, never a handle check's verify token", async () => {
    // MUTATION: privateLookup asks "verify" and a search spends the day's handle checks,
    // which then stop confirming @names on every screen.
    const server = directoryServer();
    const t = tokens();
    const { d } = deps({ server, tokens: t });
    await privateLookup("maria", d);
    expect(t.take.mock.calls).toEqual([["lookup"]]);
    // A wallet that answers with a token of another purpose is refused before anything is sent.
    const wrong = tokens();
    wrong.take.mockImplementationOnce(async () => ({ ...TOKEN, purpose: "verify" as const }));
    const other = directoryServer();
    await expect(privateLookup("maria", deps({ server: other, tokens: wrong }).d)).rejects.toThrow(
      "not a lookup token of the lookup root",
    );
    expect(other.sent).toEqual([]);
  });

  it("a text with no username shape and no code shape asks nothing and spends nothing", async () => {
    const server = directoryServer();
    const t = tokens();
    const { d } = deps({ server, tokens: t });
    for (const q of ["", " @ ", "ab cd", "9lives!"])
      expect(await privateLookup(q, d)).toEqual({ found: false });
    expect(server.sent).toEqual([]);
    expect(t.taken()).toBe(0);
  });

  it("no token left is LOOKUP_TOKENS_EXHAUSTED, and nothing is sent", async () => {
    const server = directoryServer();
    const { d } = deps({ server, tokens: tokens(0) });
    await expect(privateLookup("maria", d)).rejects.toMatchObject({
      code: "LOOKUP_TOKENS_EXHAUSTED",
    });
    expect(server.sent).toEqual([]);
  });

  it("a server refusal of the TOKEN is named to the wallet and thrown as it came", async () => {
    // MUTATION: swallow the refusal, or never tell the wallet, and a spent or forged
    // token is a search failure nobody can name in the log.
    const server = directoryServer();
    const t = tokens();
    const refusal = Object.assign(new Error("spent"), { code: "LOOKUP_TOKEN_SPENT" });
    const invoke: AnonymousInvoke = async () => {
      throw refusal;
    };
    const { d } = deps({ server, invoke, tokens: t });
    await expect(privateLookup("maria", d)).rejects.toBe(refusal);
    expect(t.refusedCodes).toEqual(["LOOKUP_TOKEN_SPENT"]);
  });

  it("a build that pins no directory key takes no token", async () => {
    const t = tokens();
    const { d, server } = deps({ namespace: "devnet/example-ns", tokens: t });
    await expect(privateLookup("maria", d)).rejects.toMatchObject({
      code: "DIRECTORY_KEY_NOT_PINNED",
    });
    expect(t.taken()).toBe(0);
    expect(server.sent).toEqual([]);
  });

  it("a proof under another key stops the lookup before find: nothing is read for that tag", async () => {
    const server = directoryServer(
      voprfKeyFromScalar(Uint8Array.from(Buffer.from("0d".repeat(31) + "05", "hex"))),
    );
    const { d } = deps({ server });
    await expect(privateLookup("maria", d)).rejects.toMatchObject({
      code: "DIRECTORY_PROOF_INVALID",
    });
    expect(server.sent.map(s => s.op)).toEqual(["directory.evaluate"]);
    expect(count(db, "users")).toBe(0);
  });
});

describe("privateLookup: what the device learns", () => {
  it("a name that opens is the account: a stub, the typed name as its verified handle, the door's tier and the intro door", async () => {
    // MUTATION: record the handle as typed (" @Maria_K ") or not at all.
    const server = directoryServer();
    server.publish("username", "maria_k");
    const { d } = deps({ server });
    const out = await privateLookup(" @Maria_K ", d);
    expect(out).toEqual({
      found: true,
      userId: B_USER,
      matched: "username",
      tier: "PREMIUM",
      introDoor: { doorId: DOOR_ID, token: DOOR, expiresMin: 29_400_000, signedBy: B_DEVICE },
    });
    expect(row(B_USER)).toEqual({
      username: "maria_k",
      handle_verified_for: "maria_k",
      display_name: null,
      profile_state: "profile-grant-missing",
    });
    expect(verifiedHandle(row(B_USER) as never)).toBe("@maria_k");
    expect(db.emitted.some(e => e.topic === "users_changed")).toBe(true);
  });

  it("a username before a code when both open; a code alone records nothing of the text", async () => {
    const server = directoryServer();
    server.publish("code", "ABC234");
    const { d } = deps({ server });
    expect(await privateLookup("abc234", d)).toMatchObject({ found: true, matched: "code" });
    expect(row(B_USER)).toMatchObject({ username: null, handle_verified_for: null });
    expect(knownPeerName(row(B_USER) as never)).toBeNull();
    expect(peerDisplayName(row(B_USER) as never)).toBe("User");

    server.publish("username", "abc234");
    expect(await privateLookup("abc234", d)).toMatchObject({ matched: "username" });
  });

  it("nothing opens: no account found, no row — no such name, Invite Only and vanished are one answer", async () => {
    const server = directoryServer();
    server.publish("username", "someone");
    const { d } = deps({ server });
    expect(await privateLookup("ghost", d)).toEqual({ found: false });
    expect(count(db, "users")).toBe(0);
  });

  it("a record its account's roster does not vouch for is INTRO_RECORD_UNSIGNED, and nothing is written", async () => {
    // MUTATION: drop verifyIntroRecord and a record sealed under a known name by anyone
    // would put any account id behind that name.
    const server = directoryServer();
    server.publish("username", "bob", OTHER_KEYS.secretKey);
    const { d } = deps({ server });
    await expect(privateLookup("bob", d)).rejects.toMatchObject({ code: "INTRO_RECORD_UNSIGNED" });
    expect(count(db, "users")).toBe(0);
  });

  it("a tier the door could not read is null, never FREE, and the tier is written nowhere", async () => {
    const server = directoryServer();
    server.publish("username", "tina");
    const { d } = deps({ server, introDoors: doors({ tier: null }) });
    expect(await privateLookup("tina", d)).toMatchObject({ found: true, tier: null });
    expect(JSON.stringify(db.raw.prepare(`SELECT * FROM users`).all())).not.toMatch(/PREMIUM|VIP/);
  });

  it("never overwrites a profile this device holds; a profile naming another username keeps its claim", async () => {
    db.raw
      .prepare(
        `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at, profile_version, profile_state)
         VALUES (?, 'carol', 'Carol', 1, 'OFFLINE', 't', 't', 3, NULL)`,
      )
      .run(B_USER);
    const server = directoryServer();
    server.publish("username", "somebody_else");
    const { d } = deps({ server });
    await privateLookup("somebody_else", d);
    expect(row(B_USER)).toMatchObject({
      username: "carol",
      handle_verified_for: null,
      display_name: "Carol",
    });
  });

  it("a LATER blob naming another username un-verifies the recorded handle", async () => {
    const server = directoryServer();
    server.publish("username", "marta");
    const { d } = deps({ server });
    await privateLookup("marta", d);
    const blob = (username: string, version: number) =>
      db.runInTransaction(tx =>
        applyPeerProfile(tx, B_USER, {
          tier: 1,
          digestHex: "d" + version,
          pairDigestHex: "pair",
          plaintext: {
            suite: 1,
            userId: B_USER,
            epoch: 1,
            version,
            username,
            displayName: "Marta K",
            bio: "",
            avatar: { kind: 0 as const },
            ghostTrail: false,
            screenshotBlock: false,
          },
        }),
      );
    await blob("marta", 1);
    expect(row(B_USER)).toMatchObject({ username: "marta", handle_verified_for: "marta" });
    await blob("marta_new", 2);
    expect(row(B_USER)).toMatchObject({ username: "marta_new", handle_verified_for: null });
  });

  it("a find answer that is not one 2048-byte record per tag is DIRECTORY_ANSWER_MALFORMED", async () => {
    const server = directoryServer();
    const invoke: AnonymousInvoke = async (op, payload, options) => {
      const real = await server.invoke(op, payload, options);
      if (op !== "directory.find") return real as never;
      return { records: [toBase64(new Uint8Array(100))] } as never;
    };
    const { d } = deps({ server, invoke });
    await expect(privateLookup("maria", d)).rejects.toMatchObject({
      code: "DIRECTORY_ANSWER_MALFORMED",
    });
  });

  it("the use case touches neither the related accounts' tier caches nor the account's socket", () => {
    const src = readFileSync(
      resolve(__dirname, "../../src/core/use-cases/directory/privateLookup.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/subscriptionService|SubscriptionService|tierCache/);
    expect(src).not.toMatch(/infra\.rpc|rpc\.invoke|["']user\.lookup["']/);
    const wiring = readFileSync(
      resolve(__dirname, "../../src/infrastructure/directory/directoryWiring.ts"),
      "utf8",
    );
    expect(wiring).toMatch(/withoutSession: options\.withoutSession/);
  });
});

describe("the request screen says what the send shares", () => {
  it("the compose screen shows exactly the agreed sentence, from the one constant", () => {
    const { REQUEST_SHARES_IDENTITY_TEXT } = require("@/shared/requestCopy");
    expect(REQUEST_SHARES_IDENTITY_TEXT).toBe(
      "Your name and photo will be shared with them when you send this request.",
    );
    const screen = readFileSync(
      resolve(__dirname, "../../src/features/chats/screens/ComposeScreen.tsx"),
      "utf8",
    );
    expect(screen).toContain("{REQUEST_SHARES_IDENTITY_TEXT}");
    expect(screen).not.toContain("will see who you are");
  });
});

describe("privateLookup: the account's own name", () => {
  it("is refused by name before any door is read, a token spent on the door, or a stub written", async () => {
    // MUTATION: drop the check (or run it after introDoors.read) — the search of one's own
    // name reads the account's own door, fails as `OwnAccountNotAPeerError` and the screen says
    // "Couldn't search right now" (SRCH-001).
    const server = directoryServer();
    server.publish("username", "maria_k");
    const door = doors();
    const { d } = deps({ server, introDoors: door, selfUserId: () => B_USER });
    await expect(privateLookup("maria_k", d)).rejects.toMatchObject({
      code: "SEARCH_OWN_ACCOUNT",
      name: "SearchedOwnAccountError",
    });
    expect(door.read).not.toHaveBeenCalled();
    expect(count(db, "users")).toBe(0);
  });

  it("another account is found as before, and a build with no own id asks nothing of it", async () => {
    // MUTATION: compare with `!==` — every stranger reads as the account itself.
    const server = directoryServer();
    server.publish("username", "maria_k");
    const { d } = deps({ server, selfUserId: () => "someone-else" });
    expect(await privateLookup("maria_k", d)).toMatchObject({ found: true, userId: B_USER });
    const { d: d2 } = deps({ server });
    expect(await privateLookup("maria_k", d2)).toMatchObject({ found: true, userId: B_USER });
  });
});
