/**
 * An iOS refresh carries its App Attest proof, through the SDK
 * (in the SDK since 0.3.9, kept in 0.3.12).
 *
 * `device-attestation` holds the assertion the app makes. This spec holds what
 * the gateway receives: it runs the REAL SDK `AuthClient` over a scripted
 * gateway and reads the refresh request it sends, so "the refresh carries the
 * proof" is measured on the wire shape, not on a mock of the SDK.
 *
 *   refresh body = { refresh_token, namespace, device_proof: { iat, id, sig, app_attest } }
 *   app_attest   = App Attest assertion over SHA-256(device_proof.id ‖ device id)
 *
 * The expected hash is computed here with node:crypto, from the formula the
 * gateway documents (core/pkg/gateway/auth AttestationBinding), never by the
 * SDK's own function: a spec that asked the SDK what the SDK should send would
 * pass on any binding.
 *
 * `IOS_REFRESH_PROVEN` (scripts/attest-policy-lib.cjs) is true since a test on a
 * phone (an iPhone kept `att` across 23 refreshes over ~22 h).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import * as deviceKeyStub from "anchat-device-key";
import {
  AuthClient,
  HttpClient,
  MemoryStorage,
  deviceIdOf,
  type AppAttestAssertionProvider,
} from "@orama-network/orama";

import { logger } from "@/infrastructure/logger";
import {
  attestationNeed,
  ensureAttested,
  noteRefreshAttestation,
  refreshAssertionFor,
  type AttestationDeps,
} from "@/infrastructure/auth/deviceAttestation";
import {
  appAttestKeyIdName,
  deviceSignerFor,
  refreshWithDeviceKey,
} from "@/infrastructure/auth/deviceSessionKey";

jest.mock("expo-application", () => ({ nativeBuildVersion: "7" }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const stub = deviceKeyStub as unknown as {
  __keys: Map<string, Uint8Array>;
  __attestCalls: { kind: string; binding: string; keyId?: string }[];
  __failAttest: (code: string | null) => void;
};
const keychain = (SecureStore as unknown as { __store: Map<string, string> }).__store;
const ALICE = "AliceSoLAddress1111111111111111111111111111";
const NOW = 1_790_000_000;
const nowSeconds = () => Math.floor(Date.now() / 1000);

const setPlatform = (os: "ios" | "android") => {
  (Platform as { OS: string }).OS = os;
};

/** A token with these claims (unsigned: the app only reads its own token). */
function token(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ sub: ALICE, ...claims })}.sig`;
}

/** The gateway's formula, SHA-256(proof id ‖ device id), standard base64. */
const bindingOf = (proofId: string, deviceId: string) =>
  createHash("sha256").update(proofId).update(deviceId).digest("base64");

interface RefreshRequest {
  refresh_token: string;
  namespace: string;
  device_proof: { iat: number; id: string; sig: string; app_attest?: string };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A session bound to ALICE's device key, refreshed through a gateway that answers as scripted. */
async function session(answers: Array<(deviceId: string) => Response>) {
  const signer = await deviceSignerFor(ALICE);
  const deviceId = await deviceIdOf(signer.publicJwk);
  const storage = new MemoryStorage();
  await storage.set("refreshToken", "refresh-1");
  await storage.set("namespace", "example-ns");
  await storage.set("deviceId", deviceId);
  const requests: RefreshRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toMatch(/\/v1\/auth\/refresh$/);
    requests.push(JSON.parse(String(init?.body)) as RefreshRequest);
    const answer = answers[requests.length - 1];
    if (!answer) throw new Error(`unscripted refresh #${requests.length}`);
    return answer(deviceId);
  }) as typeof fetch;
  const auth = new AuthClient({
    httpClient: new HttpClient({
      baseURL: "https://gateway.test",
      maxRetries: 0,
      timeout: 5_000,
      fetch: fetchImpl,
    }),
    storage,
  });
  return { auth, deviceId, requests };
}

/** A refresh answer whose token is attested (`att`), as the gateway's is for a proven iOS refresh. */
const attested = (deviceId: string) =>
  json(200, {
    access_token: token({
      did: deviceId,
      att: { p: "ios", app: "TEAMID.com.example.anchat.dev", at: NOW },
    }),
  });

/** A refresh answer whose token carries no `att`. */
const unattested = (deviceId: string) => json(200, { access_token: token({ did: deviceId }) });

/** The App Attest key this install attested for `deviceId`, an hour and a minute ago. */
const holdIosKey = (deviceId: string) =>
  keychain.set(
    appAttestKeyIdName(ALICE),
    JSON.stringify({ did: deviceId, keyId: "held", attestedAt: nowSeconds() - 3660 }),
  );

/** Deps that fail the test if the gateway's attestation routes are asked for anything. */
const noAttestationRoute = (jwt: string): AttestationDeps => ({
  jwt: () => jwt,
  api: () => {
    throw new Error("an attested refresh must not ask the gateway to attest again");
  },
  adopt: async () => {
    throw new Error("an attested refresh has nothing to adopt");
  },
});

beforeEach(() => {
  stub.__keys.clear();
  stub.__attestCalls.length = 0;
  stub.__failAttest(null);
  keychain.clear();
  setPlatform("ios");
  jest.mocked(logger.info).mockClear();
  jest.mocked(logger.warn).mockClear();
});
afterAll(() => setPlatform("ios"));

describe("an iOS refresh, as the gateway receives it", () => {
  it("carries the App Attest assertion over SHA-256(its own proof id ‖ device id)", async () => {
    const { auth, deviceId, requests } = await session([attested]);
    holdIosKey(deviceId);

    await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));

    expect(requests).toHaveLength(1);
    const proof = requests[0].device_proof;
    // MUTATION: no provider set on the SDK client (setAppAttestAssertion left
    // out of refreshWithDeviceKey) — the refresh has no app_attest, and the
    // gateway drops `att` from the token it mints.
    expect(proof.app_attest).toBeDefined();
    // The platform was asked to assert over exactly the bytes the gateway
    // recomputes from the proof it received, by the key attested for the device.
    // MUTATION: the binding over another value (the refresh token, a
    // challenge) — the gateway cannot verify the assertion against this proof.
    const hash = bindingOf(proof.id, deviceId);
    expect(stub.__attestCalls).toEqual([{ kind: "ios-assert", keyId: "held", binding: hash }]);
    expect(proof.app_attest).toBe(`assertion-held-${hash}`);
    // The device proof is still the refresh's own (signature and single-use id).
    expect(proof.sig).toEqual(expect.any(String));
    expect(requests[0]).toMatchObject({ refresh_token: "refresh-1", namespace: "example-ns" });
  });

  it("is made again for every refresh, over that refresh's own proof id", async () => {
    const { auth, deviceId, requests } = await session([attested, attested, attested]);
    holdIosKey(deviceId);

    for (let i = 0; i < 3; i += 1) {
      await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));
    }

    const proofs = requests.map(r => r.device_proof);
    // MUTATION: an assertion made once and replayed — the gateway refuses a
    // proof id it has seen, and an assertion over another proof's id.
    expect(new Set(proofs.map(p => p.id)).size).toBe(3);
    expect(new Set(proofs.map(p => p.app_attest)).size).toBe(3);
    for (const proof of proofs) {
      expect(proof.app_attest).toBe(`assertion-held-${bindingOf(proof.id, deviceId)}`);
    }
    expect(stub.__attestCalls).toHaveLength(3);
  });

  it("keeps the attestation: the refreshed token carries att, and nothing attests again", async () => {
    const { auth, deviceId } = await session([attested]);
    holdIosKey(deviceId);

    const refreshed = await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));

    // The session's token after the refresh is the gateway's, with its verdict.
    expect(auth.getToken()).toBe(refreshed);
    // MUTATION: `att` ignored on iOS (attestationNeed) — every refresh would
    // attest again, with a new App Attest key each time.
    expect(
      attestationNeed({
        jwt: refreshed,
        platform: "ios",
        build: "7",
        iosKeyAttestedAt: nowSeconds() - 3660,
        iosAssertionSent: true,
        nowSeconds: nowSeconds(),
      }),
    ).toEqual({ kind: "none" });
    expect(await ensureAttested(ALICE, noAttestationRoute(refreshed))).toEqual({
      outcome: "not_needed",
      need: "none",
    });
  });

  it("makes a new assertion for the proof the SDK makes again after a clock-skew refusal", async () => {
    const { auth, deviceId, requests } = await session([
      () =>
        // The gateway's own shape (device_errors.go writeDeviceRefusal).
        json(401, {
          error: "device proof outside the window",
          code: "DEVICE_PROOF_CLOCK_SKEW",
          server_time: nowSeconds() + 3600,
        }),
      attested,
    ]);
    holdIosKey(deviceId);

    await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));

    // The refused proof is never replayed; the SDK proves again
    // on the gateway's clock, with a new id — and the assertion goes with it.
    expect(requests).toHaveLength(2);
    const [first, second] = requests.map(r => r.device_proof);
    expect(second.id).not.toBe(first.id);
    // MUTATION: the first assertion reused for the second proof — it is over
    // the refused proof's id, and the gateway refuses the refresh.
    expect(second.app_attest).toBe(`assertion-held-${bindingOf(second.id, deviceId)}`);
    expect(second.app_attest).not.toBe(first.app_attest);
  });

  it("sends none when this install holds no key for the device, and does not fail the refresh", async () => {
    const { auth, requests } = await session([unattested]);
    holdIosKey("an-older-device-key");

    await expect(refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE))).resolves.toEqual(
      expect.any(String),
    );

    // MUTATION: the key read per account, not per device — it asserts with a
    // key attested for another device and the gateway refuses the refresh.
    expect(requests[0].device_proof).not.toHaveProperty("app_attest");
    expect(stub.__attestCalls).toEqual([]);
  });

  it("sends none when Apple cannot answer now, and does not fail the refresh", async () => {
    const { auth, deviceId, requests } = await session([unattested]);
    holdIosKey(deviceId);
    stub.__failAttest("ATTEST_UNAVAILABLE");

    await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));

    expect(requests[0].device_proof).not.toHaveProperty("app_attest");
  });
});

describe("an Android refresh, as the gateway receives it", () => {
  it("carries no assertion: the gateway carries Android's attestation forward by itself", async () => {
    setPlatform("android");
    const { auth, deviceId, requests } = await session([unattested]);
    holdIosKey(deviceId);

    // MUTATION: the iOS provider on Android — an App Attest call on a phone
    // that has none.
    expect(refreshAssertionFor(ALICE)).toBeUndefined();
    await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));

    expect(requests[0].device_proof).not.toHaveProperty("app_attest");
    expect(stub.__attestCalls).toEqual([]);
  });
});

describe("the provider the app hands the SDK", () => {
  it("is the one platform dispatch: a provider on iOS, none on Android", () => {
    setPlatform("ios");
    const provider: AppAttestAssertionProvider | undefined = refreshAssertionFor(ALICE);
    expect(provider).toEqual(expect.any(Function));
    setPlatform("android");
    expect(refreshAssertionFor(ALICE)).toBeUndefined();
  });
});

describe("what a test on a phone reads of a refresh", () => {
  it("says a token that kept its attestation kept it, and how old that attestation is", () => {
    const at = nowSeconds() - 1200;
    const jwt = token({ did: "device", att: { p: "ios", app: "T.com.example.anchat.dev", at } });
    expect(noteRefreshAttestation(jwt)).toBe("kept");
    // MUTATION: logged only when dropped — a test on a phone could not tell a
    // refresh that kept `att` from one that never reached the check.
    expect(logger.info).toHaveBeenCalledWith("attest.refresh_kept", {
      platform: "ios",
      age_seconds: 1200,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("says a token that lost it lost it, and whether an assertion was sent for that refresh", async () => {
    // An iOS refresh that sent an assertion and still lost `att`: the gateway
    // did not take it (the fact enforce must not be switched on over).
    const { auth, deviceId } = await session([unattested]);
    holdIosKey(deviceId);
    const jwt = await refreshWithDeviceKey(auth, ALICE, refreshAssertionFor(ALICE));
    expect(noteRefreshAttestation(jwt)).toBe("dropped");
    // MUTATION: the refresh's own memory not read (absent reported as false,
    // or sent as true) — a dropped `att` is blamed on the wrong side.
    expect(logger.warn).toHaveBeenCalledWith("attest.refresh_dropped", {
      platform: "ios",
      assertion_sent: true,
    });
  });

  it("reports an assertion nobody made as absent (null), never as not sent, on Android", () => {
    setPlatform("android");
    expect(noteRefreshAttestation(token({ did: "device-b" }))).toBe("dropped");
    expect(logger.warn).toHaveBeenCalledWith("attest.refresh_dropped", {
      platform: "android",
      assertion_sent: null,
    });
  });

  it("a token of a session bound to no device is said to be that, not dropped", () => {
    expect(noteRefreshAttestation(token({}))).toBe("no_device");
    expect(noteRefreshAttestation(null)).toBe("no_device");
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("where a refresh is wired", () => {
  it("sets the provider on the SDK client, reads whether att was kept, and only then attests", () => {
    const manager = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/auth/JwtSessionManager.ts"),
      "utf8",
    );
    // MUTATION: the read after attestSession — a gateway that drops `att` on
    // every refresh looks like one that keeps it, because the attestation
    // that follows has already mended the token.
    expect(manager).toMatch(
      /await refreshWithDeviceKey\(\s*getConnectionLayer\(\)\.getClient\(\)\.auth,\s*auth\.walletAddress,\s*refreshAssertionFor\(auth\.walletAddress\),\s*\);\s*(?:\/\/[^\n]*\n\s*)*noteRefreshAttestation\(getConnectionLayer\(\)\.getJwt\(\)\);[\s\S]*?await attestSession\(auth\.walletAddress\);/,
    );
  });
});
