/**
 * The device proves to the gateway that it runs the genuine
 * build on genuine hardware, and the session's token carries
 * the verdict (`att`).
 *
 * The binding is the gateway's own formula, SHA-256(challenge ‖ device_id)
 * (core/pkg/gateway/auth AttestationBinding); the platform proofs come from the
 * device-key stub, which records what each was made over.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import * as deviceKeyStub from "anchat-device-key";
import { NetworkError, SDKError } from "@orama-network/orama";

import {
  ANDROID_REATTEST_SECONDS,
  ATTEST_PLATFORM_MS,
  IOS_REKEY_QUIET_SECONDS,
  attestationBinding,
  attestationNeed,
  ensureAttested,
  iosRefreshAssertion,
  scopedAttestationApi,
  type AttestationDeps,
} from "@/infrastructure/auth/deviceAttestation";
import { appAttestKeyIdName } from "@/infrastructure/auth/deviceSessionKey";
import { logger } from "@/infrastructure/logger";

jest.mock("expo-application", () => ({ nativeBuildVersion: "7" }));

const stub = deviceKeyStub as unknown as {
  __attestCalls: { kind: string; binding: string; keyId?: string }[];
  __failAttest: (code: string | null) => void;
  __androidChain: (chain: string[] | null) => void;
};
const keychain = (SecureStore as unknown as { __store: Map<string, string> }).__store;
const ALICE = "AliceSoLAddress1111111111111111111111111111";
const NOW = 1_790_000_000;
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A token with these claims (unsigned: the app only reads its own token). */
function token(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ sub: ALICE, ...claims })}.sig`;
}

type Answer = { status: number; body: Record<string, unknown> } | { throws: Error };

/**
 * A gateway that answers the attestation routes as scripted, recording every
 * call and the token each was presented with. A refusal reaches the module as
 * the SDK raises it (`SDKError.fromResponse`), a transport failure as the
 * SDK's NetworkError.
 */
function gateway(answers: Record<string, Answer>) {
  const calls: { path: string; body: unknown }[] = [];
  const presented: string[] = [];
  let jwt = token({ did: "device-thumbprint" });
  const adopted: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer = async (path: string, body: unknown): Promise<any> => {
    calls.push({ path, body });
    const scripted = answers[path];
    if (!scripted) throw new Error(`unscripted ${path}`);
    if ("throws" in scripted) throw scripted.throws;
    if (scripted.status !== 200) throw SDKError.fromResponse(scripted.status, scripted.body);
    return scripted.body;
  };
  const deps: AttestationDeps = {
    jwt: () => jwt,
    api: bearer => {
      presented.push(bearer);
      return {
        challenge: () => answer("/v1/attest/challenge", {}),
        ios: params => answer("/v1/attest/ios", params),
        android: params => answer("/v1/attest/android", params),
      };
    },
    adopt: async next => {
      adopted.push(next);
      jwt = next;
    },
  };
  return { deps, calls, presented, adopted, setJwt: (next: string) => (jwt = next) };
}

const CHALLENGE = { status: 200, body: { challenge: "c-123", device_id: "device-thumbprint" } };
const ATTESTED = {
  status: 200,
  body: {
    access_token: token({
      did: "device-thumbprint",
      att: { p: "android", app: "com.example.anchat.dev", v: "7", at: NOW },
    }),
    attestation: { platform: "android", app_version: "7" },
  },
};

const setPlatform = (os: "ios" | "android") => {
  (Platform as { OS: string }).OS = os;
};

/** Keep an App Attest key for the session's device, attested `ageSeconds` ago. */
const holdIosKey = (ageSeconds: number, did = "device-thumbprint") =>
  keychain.set(
    appAttestKeyIdName(ALICE),
    JSON.stringify({ did, keyId: "old", attestedAt: nowSeconds() - ageSeconds }),
  );

// Each test two hours after the last: the hour a namespace that attests
// nothing is not asked again (NOT_CONFIGURED_RECHECK_MS) never reaches the next.
const realNow = Date.now.bind(Date);
let shifted = 0;
beforeEach(() => {
  shifted += 2 * 3600_000;
  jest.spyOn(Date, "now").mockImplementation(() => realNow() + shifted);
  stub.__attestCalls.length = 0;
  stub.__failAttest(null);
  stub.__androidChain(null);
  keychain.clear();
  setPlatform("ios");
});
afterAll(() => setPlatform("ios"));

describe("the binding", () => {
  it("is SHA-256(challenge ‖ device_id), the gateway's own formula, in standard base64", async () => {
    const expected = createHash("sha256").update("c-123device-thumbprint", "utf8").digest("base64");
    // MUTATION: the device id before the challenge, or base64url — the proof is
    // over other bytes, and the gateway refuses it.
    expect(await attestationBinding("c-123", "device-thumbprint")).toBe(expected);
  });
});

describe("whether the session needs an attestation", () => {
  const need = (jwt: string | null, over: Partial<Parameters<typeof attestationNeed>[0]> = {}) =>
    attestationNeed({
      jwt,
      platform: "android",
      build: "7",
      iosKeyAttestedAt: null,
      nowSeconds: NOW,
      ...over,
    }).kind;
  const att = (claim: Record<string, unknown>) =>
    token({
      did: "d",
      att: { p: "android", app: "com.example.anchat.dev", v: "7", at: NOW, ...claim },
    });

  it("a session bound to no device cannot attest", () => {
    expect(need(null)).toBe("no_device");
    expect(need(token({}))).toBe("no_device");
  });

  it("an unattested session attests", () => {
    expect(need(token({ did: "d" }))).toBe("attest");
  });

  it("an Android attestation is renewed after an app update and before its interval runs out", () => {
    expect(need(att({}))).toBe("none");
    // MUTATION: ignoring the version — an updated app is judged as its old build.
    expect(need(att({ v: "6" }))).toBe("attest");
    // MUTATION: no margin — a token reaches the gateway with its attestation lapsed.
    expect(need(att({ at: NOW - ANDROID_REATTEST_SECONDS + 60 }))).toBe("attest");
    expect(need(att({ at: NOW - 3600 }))).toBe("none");
  });

  it("an iOS key whose assertions are refused is replaced, but never twice within the quiet", () => {
    const ios = (
      attestedAgo: number | null,
      over: Partial<Parameters<typeof attestationNeed>[0]> = {},
    ) =>
      need(token({ did: "d" }), {
        platform: "ios",
        iosKeyAttestedAt: attestedAgo === null ? null : NOW - attestedAgo,
        ...over,
      });
    // No key held: attest one.
    expect(ios(null)).toBe("attest");
    // A key attested a moment ago whose refresh came back without `att`:
    // MUTATION: replaced at once — a gateway that refuses every assertion gets
    // a new App Attest key each quarter-hour refresh.
    expect(ios(60)).toBe("ios_assertion_refused");
    // MUTATION: never replaced — a key the gateway no longer takes keeps the
    // install unattested for good.
    expect(ios(IOS_REKEY_QUIET_SECONDS + 1)).toBe("attest");
    // The gateway's word that one is owed is held to the same quiet.
    const attested = token({
      did: "d",
      att: { p: "ios", app: "T.com.example.anchat.dev", at: NOW },
    });
    const iosRequired = (ago: number) =>
      attestationNeed({
        jwt: attested,
        platform: "ios",
        build: "7",
        iosKeyAttestedAt: NOW - ago,
        nowSeconds: NOW,
        required: true,
      }).kind;
    expect(iosRequired(60)).toBe("ios_assertion_refused");
    expect(iosRequired(IOS_REKEY_QUIET_SECONDS + 1)).toBe("attest");
  });

  it("a refresh that sent no assertion owes a refresh that does, never a new key", () => {
    // Apple could not answer, a deadline: no assertion went out, so the
    // gateway refused nothing. MUTATION: read as refused — an Apple hiccup an
    // hour after attesting burns a new App Attest key.
    const old = IOS_REKEY_QUIET_SECONDS + 1;
    expect(
      need(token({ did: "d" }), {
        platform: "ios",
        iosKeyAttestedAt: NOW - old,
        iosAssertionSent: false,
      }),
    ).toBe("ios_assertion_not_sent");
    expect(
      need(token({ did: "d" }), {
        platform: "ios",
        iosKeyAttestedAt: NOW - old,
        iosAssertionSent: true,
      }),
    ).toBe("attest");
  });
});

describe("attesting", () => {
  it("on Android: the chain over the binding, and the attested token becomes the session's", async () => {
    setPlatform("android");
    const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": ATTESTED });
    const outcome = await ensureAttested(ALICE, gw.deps);
    expect(outcome).toMatchObject({ outcome: "attested", platform: "android", appVersion: "7" });
    const binding = await attestationBinding("c-123", "device-thumbprint");
    expect(stub.__attestCalls).toEqual([expect.objectContaining({ kind: "android", binding })]);
    expect(gw.calls[1]).toEqual({
      path: "/v1/attest/android",
      body: { challenge: "c-123", chain: [`leaf-over-${binding}`, "intermediate", "root"] },
    });
    // The session's own token, presented as it is.
    expect(gw.presented).toEqual([token({ did: "device-thumbprint" })]);
    // MUTATION: the answer's token not adopted — every request goes on with the
    // unattested one.
    expect(gw.adopted).toEqual([ATTESTED.body.access_token]);
  });

  describe("a chain the gateway refused", () => {
    const REFUSED = { status: 403, body: { code: "ATTESTATION_INVALID", error: "x" } };
    const chains = JSON.parse(
      readFileSync(join(__dirname, "../vectors/android-attestation-chains.json"), "utf8"),
    ) as Record<string, { chain: string[] }>;

    it("logs the facts of the chain this phone sent, beside the code the gateway gave", async () => {
      setPlatform("android");
      stub.__androidChain(chains["tegu_sdk36_SB_EC_2026_ROOT"].chain);
      const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
      const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": REFUSED });
      expect(await ensureAttested(ALICE, gw.deps)).toEqual({
        outcome: "refused",
        code: "ATTESTATION_INVALID",
      });
      // MUTATION: the chain not read on a refusal — the log holds one code for
      // fifteen checks, as before.
      const facts = warn.mock.calls.find(c => c[0] === "attest.chain_facts");
      expect(facts?.[1]).toMatchObject({
        code: "ATTESTATION_INVALID",
        chain: {
          length: 5,
          // Not the binding the vector was made over: the fact is said, not hidden.
          leaf: { attestation_security_level: "strongbox", challenge_matches: false },
        },
      });
      warn.mockRestore();
    });

    it("a chain this app cannot read is logged as an error, and the refusal stands", async () => {
      setPlatform("android");
      const error = jest.spyOn(logger, "error").mockImplementation(() => {});
      const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": REFUSED });
      // The stub's default chain names the binding and is not DER.
      expect(await ensureAttested(ALICE, gw.deps)).toEqual({
        outcome: "refused",
        code: "ATTESTATION_INVALID",
      });
      const unreadable = error.mock.calls.filter(c => c[0] === "attest.chain_unreadable");
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0][2]).toEqual({ code: "ATTESTATION_INVALID" });
      error.mockRestore();
    });

    it("an answer the gateway could not give is not a refusal, and the chain is not read", async () => {
      setPlatform("android");
      stub.__androidChain(chains["tegu_sdk36_SB_EC_2026_ROOT"].chain);
      const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
      const gw = gateway({
        "/v1/attest/challenge": CHALLENGE,
        "/v1/attest/android": { status: 503, body: { code: "SERVICE_UNAVAILABLE", error: "x" } },
      });
      expect(await ensureAttested(ALICE, gw.deps)).toMatchObject({ outcome: "unavailable" });
      expect(warn.mock.calls.map(c => c[0])).not.toContain("attest.chain_facts");
      warn.mockRestore();
    });

    it("iOS has no chain: a refusal logs none", async () => {
      const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
      const error = jest.spyOn(logger, "error").mockImplementation(() => {});
      const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": REFUSED });
      await ensureAttested(ALICE, gw.deps);
      expect(warn.mock.calls.map(c => c[0])).not.toContain("attest.chain_facts");
      expect(error.mock.calls.map(c => c[0])).not.toContain("attest.chain_unreadable");
      warn.mockRestore();
      error.mockRestore();
    });
  });

  it("on iOS: the App Attest key, kept with when it was attested, only once the gateway accepted it", async () => {
    const accepted = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": ATTESTED });
    await ensureAttested(ALICE, accepted.deps);
    const binding = await attestationBinding("c-123", "device-thumbprint");
    expect(accepted.calls[1]).toEqual({
      path: "/v1/attest/ios",
      body: { challenge: "c-123", keyId: "key-1", attestation: `attestation-over-${binding}` },
    });
    // MUTATION: no time kept — a key just attested is replaced at its first
    // refused assertion, and the quiet never holds.
    expect(JSON.parse(keychain.get(appAttestKeyIdName(ALICE))!)).toEqual({
      did: "device-thumbprint",
      keyId: "key-1",
      attestedAt: nowSeconds(),
    });

    keychain.clear();
    const refused = gateway({
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/ios": { status: 403, body: { code: "ATTESTATION_INVALID", error: "x" } },
    });
    // MUTATION: the key kept though refused — the install never attests again.
    expect(await ensureAttested(ALICE, refused.deps)).toEqual({
      outcome: "refused",
      code: "ATTESTATION_INVALID",
    });
    expect(keychain.get(appAttestKeyIdName(ALICE))).toBeUndefined();
    expect(refused.adopted).toEqual([]);
  });

  it("a binding the platform calls invalid is this app's bug, thrown — never a refusal", async () => {
    setPlatform("android");
    stub.__failAttest("ATTEST_BINDING_INVALID");
    const gw = gateway({ "/v1/attest/challenge": CHALLENGE });
    await expect(ensureAttested(ALICE, gw.deps)).rejects.toMatchObject({
      code: "ATTEST_BINDING_INVALID",
    });
  });

  it("names each other outcome: unavailable, a platform that made no proof", async () => {
    const down = gateway({ "/v1/attest/challenge": { status: 503, body: {} } });
    expect(await ensureAttested(ALICE, down.deps)).toEqual({
      outcome: "unavailable",
      reason: "challenge_503",
    });

    // MUTATION: a transport failure taken for a refusal — a phone that lost
    // the network is told its device is not genuine.
    const offline = gateway({
      "/v1/attest/challenge": { throws: new NetworkError("request timed out", "TIMEOUT") },
    });
    expect(await ensureAttested(ALICE, offline.deps)).toEqual({
      outcome: "unavailable",
      reason: "challenge_timeout",
    });

    stub.__failAttest("ATTEST_UNSUPPORTED");
    const unsupported = gateway({ "/v1/attest/challenge": CHALLENGE });
    expect(await ensureAttested(ALICE, unsupported.deps)).toEqual({
      outcome: "failed",
      code: "ATTEST_UNSUPPORTED",
    });

    stub.__failAttest("ATTEST_UNAVAILABLE");
    const apple = gateway({ "/v1/attest/challenge": CHALLENGE });
    expect(await ensureAttested(ALICE, apple.deps)).toEqual({
      outcome: "unavailable",
      reason: "apple_unavailable",
    });
  });

  it("anything the SDK did not raise is this app's bug, thrown", async () => {
    setPlatform("android");
    const gw = gateway({ "/v1/attest/challenge": { throws: new TypeError("x is undefined") } });
    // MUTATION: every failure read as the gateway's — a bug here is logged as
    // an unavailable gateway and never seen.
    await expect(ensureAttested(ALICE, gw.deps)).rejects.toThrow(TypeError);
  });

  it("a namespace that attests nothing is not asked again for an hour, unless it says it requires one", async () => {
    setPlatform("android");
    const off = gateway({
      "/v1/attest/challenge": { status: 409, body: { code: "ATTESTATION_NOT_CONFIGURED" } },
    });
    expect(await ensureAttested(ALICE, off.deps)).toEqual({ outcome: "not_configured" });
    expect(await ensureAttested(ALICE, off.deps)).toEqual({ outcome: "not_configured" });
    // MUTATION: asked on every refresh — a 409 round trip each quarter hour.
    expect(off.calls).toHaveLength(1);
    await ensureAttested(ALICE, off.deps, { required: true });
    expect(off.calls).toHaveLength(2);
  });

  it("signs only this session's own device, never the one a challenge names", async () => {
    setPlatform("android");
    const gw = gateway({
      "/v1/attest/challenge": {
        status: 200,
        body: { challenge: "c-9", device_id: "a-scripted-session" },
      },
    });
    // MUTATION: the binding taken from the answer — a genuine phone attests a
    // script's session with its own hardware.
    expect(await ensureAttested(ALICE, gw.deps)).toEqual({ outcome: "foreign_challenge" });
    expect(stub.__attestCalls).toEqual([]);
  });

  it("drops an attested token when the session changed during the proof, or is not this session's", async () => {
    setPlatform("android");
    /** The gateway, with something done to the session once the proof is answered. */
    const changing = (
      after: (gw: ReturnType<typeof gateway>) => void,
      attested: Answer = ATTESTED,
    ) => {
      const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": attested });
      const api = gw.deps.api;
      gw.deps.api = bearer => {
        const routes = api(bearer);
        return {
          ...routes,
          android: async params => {
            const answer = await routes.android(params);
            after(gw);
            return answer;
          },
        };
      };
      return gw;
    };
    // Signed out and in as someone else while the Keystore worked.
    const switched = changing(gw => gw.setJwt(token({ sub: "Bob", did: "bobs-device" })));
    // MUTATION: adopted anyway — Alice's attested token over Bob's session.
    expect(await ensureAttested(ALICE, switched.deps)).toEqual({ outcome: "session_changed" });
    expect(switched.adopted).toEqual([]);

    // Signed in again with the same device key: a new session.
    const resigned = changing(gw => gw.setJwt(token({ did: "device-thumbprint", sid: "s-2" })));
    // MUTATION: the session id not compared — the old session's attested
    // token written over the new one.
    expect(await ensureAttested(ALICE, resigned.deps)).toEqual({ outcome: "session_changed" });

    const foreign = changing(() => undefined, {
      status: 200,
      body: {
        access_token: token({ sub: "Mallory", did: "device-thumbprint", att: { p: "android" } }),
      },
    });
    // MUTATION: an answer's token adopted unread — the gateway's word for whose
    // session this now is.
    await expect(ensureAttested(ALICE, foreign.deps)).rejects.toThrow(/not this session/);
    expect(foreign.adopted).toEqual([]);
  });

  it("the gateway's word that an attestation is owed outweighs this app's reckoning", async () => {
    setPlatform("android");
    const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": ATTESTED });
    gw.setJwt(
      token({
        did: "device-thumbprint",
        att: { p: "android", app: "com.example.anchat.dev", v: "7", at: nowSeconds() },
      }),
    );
    expect(await ensureAttested(ALICE, gw.deps)).toEqual({ outcome: "not_needed", need: "none" });
    // MUTATION: `required` ignored — a shorter policy interval locks the phone out.
    expect(await ensureAttested(ALICE, gw.deps, { required: true })).toMatchObject({
      outcome: "attested",
    });
  });

  it("on iOS a sign-in attests a new key; a refresh replaces a held one only past the quiet", async () => {
    holdIosKey(60);
    const refresh = gateway({});
    // MUTATION: a new key at once — Apple counts one each quarter hour.
    expect(await ensureAttested(ALICE, refresh.deps)).toEqual({
      outcome: "not_needed",
      need: "ios_assertion_refused",
    });
    expect(refresh.calls).toEqual([]);

    holdIosKey(IOS_REKEY_QUIET_SECONDS + 1);
    const replaced = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": ATTESTED });
    expect(await ensureAttested(ALICE, replaced.deps)).toMatchObject({ outcome: "attested" });

    // A key kept before the time was: may be replaced.
    keychain.set(
      appAttestKeyIdName(ALICE),
      JSON.stringify({ did: "device-thumbprint", keyId: "older" }),
    );
    const untimed = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": ATTESTED });
    expect(await ensureAttested(ALICE, untimed.deps)).toMatchObject({ outcome: "attested" });

    holdIosKey(60);
    // MUTATION: a sign-in treated as a refresh — after a reinstall (the
    // Keychain stays, the App Attest key does not) iOS never attests again.
    const signIn = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": ATTESTED });
    expect(await ensureAttested(ALICE, signIn.deps, { signIn: true })).toMatchObject({
      outcome: "attested",
    });

    holdIosKey(60, "an-older-device-key");
    const newKey = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": ATTESTED });
    // MUTATION: the key id read per account — a session on a new device key
    // is held to a key attested for the old one.
    expect(await ensureAttested(ALICE, newKey.deps)).toMatchObject({ outcome: "attested" });
  });

  it("a session that needs none asks the gateway nothing", async () => {
    const gw = gateway({});
    gw.setJwt(token({ did: "d", att: { p: "ios", app: "TEAM.com.example.anchat.dev", at: NOW } }));
    expect(await ensureAttested(ALICE, gw.deps)).toEqual({ outcome: "not_needed", need: "none" });
    expect(gw.calls).toEqual([]);
  });

  it("a platform that never answers ends at its deadline, never holding the renewal", async () => {
    jest.useFakeTimers({ doNotFake: ["Date", "setImmediate"] });
    try {
      setPlatform("android");
      stub.__failAttest("HANG");
      const gw = gateway({ "/v1/attest/challenge": CHALLENGE });
      const outcome = ensureAttested(ALICE, gw.deps);
      // The binding is hashed by the platform's crypto, which answers on a
      // later turn of the event loop: the deadline is armed once the native
      // call has begun, not before.
      while (stub.__attestCalls.length === 0) await new Promise(r => setImmediate(r));
      await jest.advanceTimersByTimeAsync(ATTEST_PLATFORM_MS + 1);
      // MUTATION: no deadline on the native call — a stalled App Attest
      // request holds every renewal behind it.
      await expect(outcome).resolves.toEqual({ outcome: "unavailable", reason: "deadline" });
    } finally {
      stub.__failAttest(null);
      jest.useRealTimers();
    }
  });

  it("a caller told one is owed does not take a joined attempt's 'nothing owed' for an answer", async () => {
    setPlatform("android");
    const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": ATTESTED });
    gw.setJwt(
      token({
        did: "device-thumbprint",
        att: { p: "android", app: "com.example.anchat.dev", v: "7", at: nowSeconds() },
      }),
    );
    const [refresh, refused] = await Promise.all([
      ensureAttested(ALICE, gw.deps),
      ensureAttested(ALICE, gw.deps, { required: true }),
    ]);
    expect(refresh).toEqual({ outcome: "not_needed", need: "none" });
    // MUTATION: joined as is — the refused socket waits a quiet window and a
    // renewal for an attestation it could have had now.
    expect(refused).toMatchObject({ outcome: "attested" });
  });

  it("two callers at once make one attestation", async () => {
    setPlatform("android");
    const gw = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/android": ATTESTED });
    const [a, b] = await Promise.all([
      ensureAttested(ALICE, gw.deps),
      ensureAttested(ALICE, gw.deps),
    ]);
    expect(a).toEqual(b);
    // MUTATION: no single flight — two challenges, two keys, one spent for nothing.
    expect(gw.calls.filter(c => c.path === "/v1/attest/challenge")).toHaveLength(1);
  });
});

describe("an iOS refresh's assertion", () => {
  const request = async (deviceId = "device-thumbprint") => ({
    proofId: "proof-1",
    deviceId,
    clientDataHash: new Uint8Array(32).fill(7),
  });
  const hash64 = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

  it("is made by the key attested for the refresh's device, over the bytes the SDK names", async () => {
    holdIosKey(60);
    const assertion = await iosRefreshAssertion(ALICE)(await request());
    // MUTATION: over other bytes, or by another key — the gateway refuses it
    // and the refreshed token carries no attestation.
    expect(assertion).toBe(`assertion-old-${hash64}`);
    expect(stub.__attestCalls).toEqual([{ kind: "ios-assert", keyId: "old", binding: hash64 }]);
  });

  it("is none when this install holds no key for that device", async () => {
    holdIosKey(60, "an-older-device-key");
    // MUTATION: the key read per account — a new device key's refresh asserts
    // with a key attested for the old one.
    expect(await iosRefreshAssertion(ALICE)(await request())).toBeUndefined();
    expect(stub.__attestCalls).toEqual([]);
  });

  it("forgets a key Apple no longer has, so the attestation after the refresh makes a new one", async () => {
    holdIosKey(60);
    stub.__failAttest("ATTEST_KEY_INVALID");
    expect(await iosRefreshAssertion(ALICE)(await request())).toBeUndefined();
    // MUTATION: the key kept — every refresh asserts with a key that cannot,
    // and the install stays unattested until the quiet runs out.
    expect(keychain.get(appAttestKeyIdName(ALICE))).toBeUndefined();
  });

  it("keeps the key when Apple could not answer now, and never fails the refresh", async () => {
    holdIosKey(60);
    stub.__failAttest("ATTEST_UNAVAILABLE");
    expect(await iosRefreshAssertion(ALICE)(await request())).toBeUndefined();
    // MUTATION: forgotten on an outage — a new key at the next attestation for
    // a key that was fine.
    expect(keychain.get(appAttestKeyIdName(ALICE))).toBeDefined();
  });

  it("is remembered as sent or not, so a token without att is read for what it is", async () => {
    holdIosKey(IOS_REKEY_QUIET_SECONDS + 1);
    stub.__failAttest("ATTEST_UNAVAILABLE");
    expect(await iosRefreshAssertion(ALICE)(await request())).toBeUndefined();
    stub.__failAttest(null);
    // The refreshed token came back without att: none was sent, so none was
    // refused. MUTATION: no memory of it — a new key for Apple's hiccup.
    const gw = gateway({});
    expect(await ensureAttested(ALICE, gw.deps)).toEqual({
      outcome: "not_needed",
      need: "ios_assertion_not_sent",
    });
    expect(gw.calls).toEqual([]);
    // Sent, and the token still without att: refused, and past the quiet the
    // key is replaced.
    expect(await iosRefreshAssertion(ALICE)(await request())).toBeDefined();
    const sent = gateway({ "/v1/attest/challenge": CHALLENGE, "/v1/attest/ios": ATTESTED });
    expect(await ensureAttested(ALICE, sent.deps)).toMatchObject({ outcome: "attested" });
  });

  it("a binding the platform calls invalid is a bug, thrown", async () => {
    holdIosKey(60);
    stub.__failAttest("ATTEST_BINDING_INVALID");
    await expect(iosRefreshAssertion(ALICE)(await request())).rejects.toMatchObject({
      code: "ATTEST_BINDING_INVALID",
    });
  });
});

describe("the attestation routes, scoped to the session they attest", () => {
  it("present the session's token as it is, and a 401 is an answer — never a renewal", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), auth: headers.get("Authorization") });
      return new Response(JSON.stringify({ error: "expired", code: "TOKEN_EXPIRED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const jwt = token({ did: "device-thumbprint" });
    await expect(scopedAttestationApi(jwt, fetchImpl).challenge()).rejects.toMatchObject({
      httpStatus: 401,
    });
    // MUTATION: through the session's own client — a 401 renews, the renewal
    // joins the attestation in flight, and both wait.
    expect(seen).toEqual([
      { url: expect.stringMatching(/\/v1\/attest\/challenge$/), auth: `Bearer ${jwt}` },
    ]);
  });
});

describe("where the app attests", () => {
  const source = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

  it("never through the session's own client: its token is adopted only once checked", () => {
    const attestation = source("src/infrastructure/auth/deviceAttestation.ts");
    // MUTATION: the session's AuthClient — it writes the attested token of a
    // session that ended during the proof over the one that replaced it.
    expect(attestation).not.toMatch(
      /getClient\(\)\.auth|gatewayFetch|gatewayCredential|renewGatewaySession/,
    );
    expect(attestation).toMatch(/api: jwt => scopedAttestationApi\(jwt\)/);
    expect(attestation).toMatch(/storage: new MemoryStorage\(\)/);
  });

  it("right after a sign-in binds the device, and after every tier-1 refresh, before the token is handed on", () => {
    const signIn = source("src/features/auth/services/WalletAuthService.ts");
    // MUTATION: no attestation at sign-in — the session's first call reaches an
    // enforcing namespace unattested.
    expect(signIn).toMatch(
      /auth\.setDeviceSigner\(signer\);[\s\S]*?await step\("attest", \(\) => attestSignIn\(params\.address\)\);/,
    );
    // The sign-in's outcome is a new session's (a new App Attest key on iOS), said by name and
    // recorded for the gateway's first refusal to act on.
    // MUTATION: attestSignIn without signIn — an iOS reinstall proves the new session with a key
    // that proves nothing for it.
    expect(source("src/infrastructure/auth/deviceAttestation.ts")).toMatch(
      /export async function attestSignIn\([\s\S]*?attestSession\(address, \{ signIn: true \}\);[\s\S]*?"attest\.sign_in_outcome"/,
    );
    const manager = source("src/infrastructure/auth/JwtSessionManager.ts");
    // MUTATION: attesting after the refresh's token was emitted — the socket
    // keeps the unattested one.
    expect(manager).toMatch(
      /await refreshWithDeviceKey\([\s\S]*?\);[\s\S]*?await attestSession\(auth\.walletAddress\);[\s\S]*?const tier1Jwt = getConnectionLayer\(\)\.getJwt\(\);/,
    );
  });
});
