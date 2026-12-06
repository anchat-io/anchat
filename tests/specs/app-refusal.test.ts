/**
 * The namespace refuses this build or this device.
 *
 * The gateway's attestation policy refuses the socket (a 4403 close, or the
 * 403 of its upgrade — which the platform's WebSocket does not hand over, so
 * the gateway is asked again over HTTP). ATTESTATION_REQUIRED means the policy
 * says this token owes an attestation: the app makes it whatever its own
 * reckoning says, and what the attestation answers is what the app shows
 * (AppRefusalBanner) — an attested token handed on to the socket, or a final
 * refusal that asks nothing more. An expired token is renewed instead (the
 * renewal attests), and the attestation itself never renews: a renewal waits
 * on the attestation, so one that waited on a renewal would wait on itself.
 *
 * Each test loads the modules afresh: the store and the quiet window are
 * module state.
 */
jest.mock("expo-application", () => ({ nativeBuildVersion: "7" }));

type Answer = { status: number; body: Record<string, unknown> };
const ALICE = "AliceSoLAddress1111111111111111111111111111";
const DID = "device-thumbprint";
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwtOf = (claims: Record<string, unknown>) =>
  `${b64({ alg: "none" })}.${b64({ sub: ALICE, did: DID, exp: 4_000_000_000, ...claims })}.sig`;
const UNATTESTED = jwtOf({});
const ATTESTED = jwtOf({ att: { p: "android", app: "com.example.anchat.dev", v: "7", at: 1 } });
const CHALLENGE: Answer = { status: 200, body: { challenge: "c-1", device_id: DID } };

function load() {
  let mods!: {
    attest: typeof import("@/infrastructure/auth/deviceAttestation");
    store: typeof import("@/state/stores/appRefusal");
    messages: typeof import("@/shared/errorMessages");
    stub: { __failAttest: (code: string | null) => void };
    sdk: typeof import("@orama-network/orama");
  };
  jest.isolateModules(() => {
    // The registry's own react-native: the attestation reads the platform there.
    (require("react-native").Platform as { OS: string }).OS = "android";
    mods = {
      attest: require("@/infrastructure/auth/deviceAttestation"),
      store: require("@/state/stores/appRefusal"),
      messages: require("@/shared/errorMessages"),
      stub: require("anchat-device-key"),
      // The SDK the module sees: its errors are told apart by class.
      sdk: require("@orama-network/orama"),
    };
  });
  return mods;
}

/**
 * The session and the gateway's attestation routes, answering as scripted: a
 * refusal as the SDK raises it (`sdk.SDKError.fromResponse`), a request that
 * never answered as its NetworkError.
 */
function session(
  sdk: typeof import("@orama-network/orama"),
  answers: Record<string, Answer | Error>,
  jwt = UNATTESTED,
) {
  const paths: string[] = [];
  const handedOn: string[] = [];
  let renewals = 0;
  let current = jwt;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer = async (path: string): Promise<any> => {
    paths.push(path);
    const scripted = answers[path];
    if (!scripted) throw new Error(`unscripted ${path}`);
    if (scripted instanceof Error) throw scripted;
    if (scripted.status !== 200) throw sdk.SDKError.fromResponse(scripted.status, scripted.body);
    return scripted.body;
  };
  return {
    paths,
    handedOn,
    renewals: () => renewals,
    deps: {
      jwt: () => current,
      api: () => ({
        challenge: () => answer("/v1/attest/challenge"),
        ios: () => answer("/v1/attest/ios"),
        android: () => answer("/v1/attest/android"),
      }),
      adopt: async (next: string) => {
        current = next;
      },
      renew: async () => {
        renewals++;
      },
      handOn: async (next: string) => void handedOn.push(next),
    },
  };
}

it("attests though this app reckons nothing owed, and hands the token on to the socket", async () => {
  const { attest, store, sdk } = load();
  // Attested by this app's reckoning (same build, fresh): the gateway's
  // interval, not ours, says it lapsed.
  const recent = jwtOf({
    att: { p: "android", app: "com.example.anchat.dev", v: "7", at: Math.floor(Date.now() / 1000) },
  });
  const s = session(
    sdk,
    {
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/android": { status: 200, body: { access_token: ATTESTED } },
    },
    recent,
  );
  await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
  // MUTATION: judged by this app's own reckoning — nothing owed, nothing made,
  // and the socket waits forever.
  expect(s.paths).toEqual(["/v1/attest/challenge", "/v1/attest/android"]);
  // MUTATION: adopted but not handed on — the socket stays on the refused token.
  expect(s.handedOn).toEqual([ATTESTED]);
  expect(store.appRefusalStore.get()).toBeNull();

  // Refused again at once, though attested: the gateway and its attestation
  // disagree. MUTATION: attesting again — a key and two posts per reconnect.
  await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
  expect(s.paths).toEqual(["/v1/attest/challenge", "/v1/attest/android"]);
});

it("an expired token is renewed, not attested — the renewal attests", async () => {
  const { attest, sdk } = load();
  const s = session(sdk, {}, jwtOf({ exp: 1 }));
  await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
  expect(s.renewals()).toBe(1);
  expect(s.paths).toEqual([]);
});

it("a refusal of the build is shown as one", async () => {
  const { attest, store, sdk } = load();
  const s = session(sdk, {
    "/v1/attest/challenge": CHALLENGE,
    "/v1/attest/android": { status: 403, body: { code: "APP_UPDATE_REQUIRED", error: "old" } },
  });
  await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
  expect(store.appRefusalStore.get()).toBe("APP_UPDATE_REQUIRED");
  expect(s.handedOn).toEqual([]);
});

it("a platform failure that may pass is asked again after the quiet, never shown as final", async () => {
  const { attest, store, stub, sdk } = load();
  stub.__failAttest("ATTEST_FAILED");
  try {
    const s = session(sdk, { "/v1/attest/challenge": CHALLENGE });
    await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
    // MUTATION: a passing Keystore error shown as "not the official app".
    expect(store.appRefusalStore.get()).toBeNull();
  } finally {
    stub.__failAttest(null);
  }
});

it("an updated app the gateway judges by its old attestation attests again; only a refusal of that is final", async () => {
  const { attest, store, sdk } = load();
  // The token still names build 6; the running build is 7.
  const old = jwtOf({ att: { p: "android", app: "com.example.anchat.dev", v: "6", at: 1 } });
  const s = session(
    sdk,
    {
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/android": { status: 200, body: { access_token: ATTESTED } },
    },
    old,
  );
  await attest.attestAfterRefusal(ALICE, "APP_UPDATE_REQUIRED", s.deps);
  // MUTATION: shown at once — the user who just updated is told to update.
  expect(store.appRefusalStore.get()).toBeNull();
  expect(s.handedOn).toEqual([ATTESTED]);
  // Refused again for the build just attested: the policy's word on it.
  await attest.attestAfterRefusal(ALICE, "APP_UPDATE_REQUIRED", s.deps);
  expect(store.appRefusalStore.get()).toBe("APP_UPDATE_REQUIRED");
});

it("an attestation request that never answers ends as unavailable, never holding the renewal", async () => {
  const { attest, sdk } = load();
  const s = session(sdk, {
    "/v1/attest/challenge": new sdk.NetworkError("request timed out after 15000ms", "TIMEOUT"),
  });
  // MUTATION: the timeout thrown on — sign-in fails instead of going on unattested.
  await expect(attest.ensureAttested(ALICE, s.deps, { required: true })).resolves.toEqual({
    outcome: "unavailable",
    reason: "challenge_timeout",
  });
});

it("a phone that cannot attest at all cannot be verified, and is asked nothing more", async () => {
  const { attest, store, stub, sdk } = load();
  stub.__failAttest("ATTEST_UNSUPPORTED");
  try {
    const s = session(sdk, { "/v1/attest/challenge": CHALLENGE });
    await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
    // MUTATION: logged only — the namespace enforces, and the user is told
    // nothing about why nothing is sent.
    expect(store.appRefusalStore.get()).toBe("ATTESTATION_INVALID");
    await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
    expect(s.paths).toEqual(["/v1/attest/challenge"]);
  } finally {
    stub.__failAttest(null);
  }
});

it("an attestation that did not finish is not tried again on the next refusal at once", async () => {
  const { attest, sdk } = load();
  const s = session(sdk, {
    "/v1/attest/challenge": CHALLENGE,
    "/v1/attest/android": { status: 401, body: { code: "ATTESTATION_CHALLENGE_INVALID" } },
  });
  await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
  await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
  // MUTATION: no quiet window — a challenge and a new key on every refused
  // call, and on iOS a key Apple throttles.
  expect(s.paths).toEqual(["/v1/attest/challenge", "/v1/attest/android"]);
  // A 401 is an answer, never a reason to renew (the renewal would wait on
  // this attestation).
  expect(s.renewals()).toBe(0);
});

describe("acting on what this device's attestations already said", () => {
  it("a verdict the sign-in got is shown nowhere until the gateway refuses, then at once, with no proof made again", async () => {
    const { attest, store, sdk } = load();
    const s = session(sdk, {
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/android": { status: 403, body: { code: "ATTESTATION_INVALID", error: "x" } },
    });
    // The sign-in's attestation (any mode): refused by name, and nothing shown — under
    // `monitor` the session is served. MUTATION: shown at sign-in — a monitored phone is
    // told it cannot send while it sends.
    await expect(attest.ensureAttested(ALICE, s.deps, { signIn: true })).resolves.toEqual({
      outcome: "refused",
      code: "ATTESTATION_INVALID",
    });
    expect(store.appRefusalStore.get()).toBeNull();
    // The gateway refuses (it enforces): the verdict already held is what is shown.
    // MUTATION: the sign-in's outcome ignored — another challenge and another key, refused the same.
    await expect(attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps)).resolves.toBe(
      false,
    );
    expect(store.appRefusalStore.get()).toBe("ATTESTATION_INVALID");
    expect(s.paths).toEqual(["/v1/attest/challenge", "/v1/attest/android"]);
  });

  it("an Android Keystore that fails three times in a row is told by name, and asked nothing more", async () => {
    const { attest, store, stub, sdk } = load();
    stub.__failAttest("ATTEST_FAILED");
    try {
      const s = session(sdk, { "/v1/attest/challenge": CHALLENGE });
      // The sign-in's and a refresh's attempts count: the gateway does not refuse yet.
      await attest.ensureAttested(ALICE, s.deps, { signIn: true });
      await attest.ensureAttested(ALICE, s.deps, { required: true });
      expect(store.appRefusalStore.get()).toBeNull();
      expect(attest.ANDROID_ATTEST_FAILED_LIMIT).toBe(3);
      // The third, on the gateway's refusal: the phone is told why nothing is sent.
      // MUTATION: no limit — a refusal, a failed proof and a quiet minute, for ever, silently.
      await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
      expect(store.appRefusalStore.get()).toBe("DEVICE_CANNOT_ATTEST");
      // MUTATION: shown as ATTESTATION_INVALID — "install from the official store" to a
      // person who did.
      expect(store.appRefusalStore.get()).not.toBe("ATTESTATION_INVALID");
      store.appRefusalStore.clear();
      // A later refusal asks the Keystore nothing more: the standing answers.
      await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
      expect(store.appRefusalStore.get()).toBe("DEVICE_CANNOT_ATTEST");
      expect(s.paths).toEqual(Array(3).fill("/v1/attest/challenge"));
    } finally {
      stub.__failAttest(null);
    }
  });

  it("a failure in a row is broken by an attestation the gateway took", async () => {
    const { attest, store, stub, sdk } = load();
    const s = session(sdk, {
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/android": { status: 200, body: { access_token: ATTESTED } },
    });
    stub.__failAttest("ATTEST_FAILED");
    await attest.ensureAttested(ALICE, s.deps, { required: true });
    await attest.ensureAttested(ALICE, s.deps, { required: true });
    stub.__failAttest(null);
    await attest.ensureAttested(ALICE, s.deps, { required: true });
    stub.__failAttest("ATTEST_FAILED");
    try {
      // MUTATION: the count never reset — one failure after weeks of good proofs ends the phone.
      await attest.attestAfterRefusal(ALICE, "ATTESTATION_REQUIRED", s.deps);
      expect(store.appRefusalStore.get()).toBeNull();
    } finally {
      stub.__failAttest(null);
    }
  });
});

describe("a call over HTTP refused for an attestation owed", () => {
  it("attests, hands the token on, and says the call may be sent again", async () => {
    const { attest, sdk } = load();
    const s = session(sdk, {
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/android": { status: 200, body: { access_token: ATTESTED } },
    });
    // MUTATION: false — the call fails though one proof lets it through.
    await expect(attest.attestForHttpRetry(ALICE, UNATTESTED, s.deps)).resolves.toBe(true);
    expect(s.handedOn).toEqual([ATTESTED]);
  });

  it("sends again with no new proof when the session was attested since the call was sent", async () => {
    const { attest, sdk } = load();
    const s = session(sdk, {}, ATTESTED);
    // MUTATION: attested again — or, through the refusal path, read as "refused right after
    // attesting" and failed.
    await expect(attest.attestForHttpRetry(ALICE, UNATTESTED, s.deps)).resolves.toBe(true);
    expect(s.paths).toEqual([]);
    // Another account's token is not this call's to send.
    const other = session(sdk, {}, jwtOf({ sub: "Bob", att: { p: "android", at: 1 } }));
    await expect(attest.attestForHttpRetry(ALICE, UNATTESTED, other.deps)).resolves.toBe(false);
  });

  it("a refusal of the proof is not sent again, and is shown", async () => {
    const { attest, store, sdk } = load();
    const s = session(sdk, {
      "/v1/attest/challenge": CHALLENGE,
      "/v1/attest/android": { status: 403, body: { code: "ATTESTATION_INVALID", error: "x" } },
    });
    await expect(attest.attestForHttpRetry(ALICE, UNATTESTED, s.deps)).resolves.toBe(false);
    expect(store.appRefusalStore.get()).toBe("ATTESTATION_INVALID");
  });
});

it("an update required outranks a device not verified, and a call let through clears either", () => {
  const { store } = load();
  const heard: string[] = [];
  store.appRefusalStore.subscribe(() => void heard.push(String(store.appRefusalStore.get())));
  store.appRefusalStore.set("ATTESTATION_INVALID");
  store.appRefusalStore.set("APP_UPDATE_REQUIRED");
  // MUTATION: the last one wins — an old build is told to install from the
  // store instead of to update.
  store.appRefusalStore.set("ATTESTATION_INVALID");
  expect(store.appRefusalStore.get()).toBe("APP_UPDATE_REQUIRED");
  store.appRefusalStore.clear();
  expect(heard).toEqual(["ATTESTATION_INVALID", "APP_UPDATE_REQUIRED", "null"]);
});

it("each refusal has its own words and code, and neither is offered as a retry", () => {
  const { messages } = load();
  const update = messages.appRefusalMessage("APP_UPDATE_REQUIRED");
  const device = messages.appRefusalMessage("ATTESTATION_INVALID");
  const cannot = messages.appRefusalMessage("DEVICE_CANNOT_ATTEST");
  expect([update.code, device.code, cannot.code]).toEqual(["AUTH-044", "AUTH-045", "AUTH-052"]);
  expect(update.message).toMatch(/update/i);
  expect(device.message).not.toBe(update.message);
  // MUTATION: the phone that failed to prove itself told to install from the store.
  expect(cannot.message).not.toBe(device.message);
  expect(cannot.message).not.toMatch(/official store/i);
  expect(update.retryable || device.retryable || cannot.retryable).toBe(false);
});

describe("why the gateway refused a socket's upgrade", () => {
  const { upgradeRefusalOf } =
    require("@/infrastructure/sync/upgradeRefusal") as typeof import("@/infrastructure/sync/upgradeRefusal");
  const answering = (status: number, body: string) => {
    const asked: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      asked.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      return new Response(body, { status });
    }) as unknown as typeof fetch;
    return { asked, fetchImpl };
  };

  it("asks the socket's own path over HTTPS with its token, and reads the policy's code", async () => {
    const gw = answering(403, JSON.stringify({ code: "APP_UPDATE_REQUIRED", error: "x" }));
    await expect(
      upgradeRefusalOf("wss://ns.test/v1/functions/rpc-router/ws", "tok", gw.fetchImpl),
    ).resolves.toBe("APP_UPDATE_REQUIRED");
    expect(gw.asked).toEqual([
      { url: "https://ns.test/v1/functions/rpc-router/ws", auth: "Bearer tok" },
    ]);
  });

  it("a 403 DEVICE_REVOKED is named — the token's device was revoked", async () => {
    // MUTATION: DEVICE_REVOKED answered null — a phone whose recovery was stopped reconnects on
    // its refused token for ever (ADM-009 on its screen).
    const gw = answering(403, JSON.stringify({ code: "DEVICE_REVOKED", error: "x" }));
    await expect(upgradeRefusalOf("wss://ns.test/ws", "tok", gw.fetchImpl)).resolves.toBe(
      "DEVICE_REVOKED",
    );
  });

  it("anything else is no refusal it names", async () => {
    for (const [status, body] of [
      [403, JSON.stringify({ code: "AUTH_REVOKED" })],
      [403, "not json"],
      [400, JSON.stringify({ code: "ATTESTATION_INVALID" })],
    ] as const) {
      const gw = answering(status, body);
      await expect(upgradeRefusalOf("wss://ns.test/ws", "tok", gw.fetchImpl)).resolves.toBeNull();
    }
  });
});

describe("a request with a deadline", () => {
  const { fetchWithin, RequestDeadlineError } =
    require("@/infrastructure/sdk/boundedFetch") as typeof import("@/infrastructure/sdk/boundedFetch");

  it("is aborted past it and said by name; one that answers is untouched", async () => {
    const hangs = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as Parameters<typeof fetchWithin>[0];
    // MUTATION: no deadline — a half-open connection holds the renewal forever.
    await expect(fetchWithin(hangs, 20)("https://gw/x")).rejects.toBeInstanceOf(
      RequestDeadlineError,
    );
    const answers = (async () => new Response("ok")) as unknown as Parameters<
      typeof fetchWithin
    >[0];
    await expect((await fetchWithin(answers, 20)("https://gw/x")).text()).resolves.toBe("ok");
  });
});

describe("where the app holds and releases what a refusal stopped", () => {
  const root = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
    "utf8",
  ) as string;

  it("holds every write while a refusal stands, and on admission retakes the topics and sends what waited", () => {
    // MUTATION: writes sent against a socket the gateway will not open — each
    // spends its attempts and is undone, while the banner says the chats stay.
    expect(root).toMatch(/appRefused: \(\) => appRefusalStore\.get\(\) !== null/);
    // MUTATION: nothing on admission — live topics stay off, and what waited
    // waits out its deferral.
    expect(root).toMatch(
      /appRefusalStore\.subscribe\(\(\) => \{[\s\S]*?retakeHeldSubscriptions\?\.\(\);[\s\S]*?clearBackoffForCurrentUser\(\)[\s\S]*?outboxFlusher\.kick\(\)/,
    );
  });
});
