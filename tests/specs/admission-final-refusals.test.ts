/**
 * A refusal no retry can change is said as itself on the admission screens,
 * with no "Try again".
 *
 * The cases: a 6th phone asks to join an account that holds five
 * devices (at most 5); a recovery waits while the account
 * fills; a second recovery is started while one is open; a phone asks again that
 * the account already lists.
 * Before, the hooks kept only `err.message`, so the screen's humanizer — which
 * reads a refusal's code and reason — got a string, `isDeviceLimit` was false
 * for it, and the phone said "Couldn't reach your other devices. Try again."
 * (ADM-003) with an "Ask again" the server would refuse the same way, while the
 * row stayed `requested` and every poll sent the refused request again.
 *
 * REAL: the join and recovery use cases over SQLite and the admission row, the
 * bootstrap's join step, the hooks (rendered with their effects through
 * react-dom/client over a container React never draws into, as
 * presence-lock-provider.test.ts does), and the screens' own decisions
 * (`joinProblemOf`, `afterRecoveryStartFailure`). SCRIPTED: the server.
 *
 * RULE FOR THIS FILE: every case traces to C1, C2 or B3.
 */
import * as React from "react";

const mockInfra: { current: Record<string, unknown> | null } = { current: null };
const mockSigning: { current: Record<string, unknown> | null } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra.current,
  tryGetLocalFirstInfra: () => mockInfra.current,
}));
jest.mock("@/infrastructure/crypto/thisDeviceSigning", () => ({
  loadThisDeviceSigning: async () => mockSigning.current,
  // The delivery key the signing's credential commits to, as the test set it.
  loadThisDeviceDeliveryKeys: async () => mockSigning.current?.deliveryKeys,
}));
jest.mock("@/infrastructure/crypto/nativeArgon2", () => ({ nativeArgon2id: () => undefined }));
jest.mock("@/infrastructure/auth/gatewayAdmission", () => ({
  gatewayAdmission: { becomeActive: async () => {} },
}));
jest.mock("@/data/crypto/v2/deviceLabel", () => ({ thisDeviceLabel: () => "iPhone" }));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  readDeviceInstallId: async () => "ios-NEW",
}));

import { advanceJoin, requestJoin } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import { advanceRecovery } from "@/core/use-cases/deviceAdmission/recovery";
import { afterRecoveryStartFailure } from "@/core/use-cases/deviceAdmission/recoverySteps";
import { useJoinProgress, useRecoveryFlow } from "@/presentation/hooks/useDeviceAdmission";
import {
  OwnDeviceAdmissionRepository,
  type OwnDeviceAdmissionRow,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { RpcError, type RpcErrorCode } from "@/infrastructure/sync/types";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { deviceLimitText } from "@/shared/deviceLimit";
import { humanizeRecoveryStartError, joinProblemOf } from "@/shared/errorMessages";
import { authStore } from "@/state/stores/authStore";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { cosignerOf, testAccount, testDevice } from "../helpers/rosterChain";
import { heldSessionKey } from "../helpers/sessionKey";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x41);
const newPhone = testDevice(alice, "ios-NEW", 0x91);
const USER = alice.userId;
const NOW = "2026-11-03T10:00:00.000Z";
const WRAP = new Uint8Array(32).fill(0x2b);
const SENTENCE = deviceLimitText(MAX_DEVICES_PER_ACCOUNT);

const deviceLimit = () =>
  new RpcError({
    code: "DEVICE_LIMIT",
    message: "this account already holds the most devices it may",
    retryable: false,
    details: { reason: "device-limit", limit: MAX_DEVICES_PER_ACCOUNT },
  });
/** A refusal whose message is not its reason: what a string loses. */
const refusal = (code: RpcErrorCode, reason: string, message: string) =>
  new RpcError({ code, message, retryable: false, details: { reason } });

let db: TestDb;
let admission: OwnDeviceAdmissionRepository;
beforeEach(() => {
  db = makeTestDb();
  admission = new OwnDeviceAdmissionRepository(db);
});
afterEach(() => db.close());

const txDb = () => ({
  runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never),
});

function joinDeps(handle: (op: string) => unknown) {
  const sent: string[] = [];
  return {
    sent,
    deps: {
      db: txDb(),
      rpc: {
        invoke: async (op: string) => {
          sent.push(op);
          return handle(op);
        },
      } as never,
      admission,
      wrapKey: WRAP,
      sessionKey: heldSessionKey(),
      gateway: { becomeActive: async () => {} },
    },
  };
}

const ask = (deps: ReturnType<typeof joinDeps>["deps"]) =>
  requestJoin(
    {
      userId: USER,
      cosigner: cosignerOf(alice, newPhone),
      displayName: "iPhone",
      platform: "ios",
      nowIso: NOW,
      deliveryKeys: newPhone.delivery,
    },
    deps,
  );

describe("the phone past the limit is told the account is full, once, and asks nothing again", () => {
  it("a DEVICE_LIMIT refusal is recorded as its own status, not thrown and not 'idle'", async () => {
    const h = joinDeps(() => {
      throw deviceLimit();
    });
    // MUTATION: the isDeviceLimit branch removed from sendJoinRequest — the
    // refusal is thrown, the row goes 'idle' and the screen offers "Ask again".
    await expect(ask(h.deps)).resolves.toBe("device-limit");
    expect((await admission.find(USER, "fresh"))?.status).toBe("device-limit");
  });

  it("the waiting loop and a restart send nothing more", async () => {
    const h = joinDeps(() => {
      throw deviceLimit();
    });
    await ask(h.deps);
    h.sent.length = 0;
    expect(
      await advanceJoin(
        { userId: USER, cosigner: cosignerOf(alice, newPhone), nowIso: NOW },
        h.deps as never,
      ),
    ).toEqual({ kind: "device-limit" });
    expect(h.sent).toEqual([]);
  });

  it("a re-send of a request lost in transit that meets the full account says so too", async () => {
    let full = false;
    const h = joinDeps(op => {
      if (op === "device.join-status") throw new RpcError({ code: "NOT_FOUND", message: "x" });
      if (full) throw deviceLimit();
      return { expires_at_ms: Date.parse(NOW) + 600_000 };
    });
    await ask(h.deps);
    full = true;
    expect(
      await advanceJoin(
        { userId: USER, cosigner: cosignerOf(alice, newPhone), nowIso: NOW },
        h.deps as never,
      ),
    ).toEqual({ kind: "device-limit" });
    expect((await admission.find(USER, "fresh"))?.status).toBe("device-limit");
  });

  it("the screen's sentence is ADM-015, and the account-full screen has no 'Ask again'", () => {
    expect(joinProblemOf(deviceLimit())).toEqual({
      problem: { message: SENTENCE, code: "ADM-015", retryable: false },
      askAgain: false,
    });
    // The string the hook used to keep is not the refusal: ADM-003 and a retry.
    // MUTATION: the hook keeping `err.message` again lands here.
    expect(joinProblemOf(deviceLimit().message).problem?.code).toBe("ADM-003");
  });
});

describe("final admission refusals are said as themselves, with no retry", () => {
  it("a join the server refuses as already registered: ADM-016, no 'Ask again'", () => {
    const err = refusal("CONFLICT", "already_registered", "device is registered");
    expect(joinProblemOf(err)).toMatchObject({
      problem: { code: "ADM-016", retryable: false },
      askAgain: false,
    });
    // Refusals the owner can wait out keep their "Ask again".
    expect(joinProblemOf(refusal("CONFLICT", "join_pending", "x")).askAgain).toBe(true);
    expect(joinProblemOf(refusal("RATE_LIMITED", "join_quota", "x")).askAgain).toBe(true);
  });

  it("a recovery that cannot start because another is open: ADM-017, final", () => {
    const err = refusal("CONFLICT", "recovery_pending", "conflict");
    // MUTATION: humanizeRecoveryStartError without its recovery_pending branch
    // — "Couldn't start the recovery. Try again." (ADM-008).
    expect(humanizeRecoveryStartError(err)).toMatchObject({ code: "ADM-017", retryable: false });
    expect(afterRecoveryStartFailure(err, "devices", "devices").step).toBe("start-refused");
    expect(afterRecoveryStartFailure(err, "start-failed", "devices").step).toBe("start-refused");
  });

  it("the account full at the start: back to the device choice, which can make room; final without one", () => {
    expect(afterRecoveryStartFailure(deviceLimit(), "devices", "devices")).toMatchObject({
      problem: { code: "ADM-015" },
      step: "devices",
    });
    expect(afterRecoveryStartFailure(deviceLimit(), "start-failed", "devices").step).toBe(
      "start-refused",
    );
  });

  it("a failure that can pass goes back to the step it came from", () => {
    const offline = new RpcError({ code: "NOT_CONNECTED", message: "x", retryable: true });
    expect(afterRecoveryStartFailure(offline, "start-failed", "devices")).toMatchObject({
      problem: { code: "ADM-008" },
      step: "start-failed",
    });
  });
});

describe("a recovery the account filled under is closed as its own outcome", () => {
  const DUE = Date.parse(NOW);
  async function waiting(): Promise<void> {
    await admission.put(
      {
        user_id: USER,
        device_id: newPhone.deviceId,
        path: "recovery",
        status: "waiting",
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: DUE,
        created_at: NOW,
        updated_at: NOW,
      },
      db.tx() as never,
    );
  }

  it("recovery.complete answering DEVICE_LIMIT records 'device-limit', never an error", async () => {
    await waiting();
    const run = () =>
      advanceRecovery(
        { userId: USER, deviceId: newPhone.deviceId, nowMs: DUE + 1, nowIso: NOW },
        {
          db: txDb(),
          rpc: {
            invoke: async (op: string) => {
              if (op === "recovery.status") {
                return {
                  pending: {
                    device_id: newPhone.deviceId,
                    roster_version: 3,
                    pending_hash: "h",
                    execute_after_ms: DUE,
                    cancelled: false,
                    completed: false,
                  },
                };
              }
              throw deviceLimit();
            },
          } as never,
          admission,
          gateway: { becomeActive: async () => {} },
          escrowOpeningKey: { discardOpeningKey: async () => undefined },
        },
      );
    // MUTATION: the isDeviceLimit branch removed — rethrown, and the waiting
    // screen says "Couldn't check on the recovery. It will try again."
    await expect(run()).resolves.toEqual({ kind: "device-limit" });
    expect((await admission.find(USER, "fresh"))?.status).toBe("device-limit");
  });
});

// ---------------------------------------------------------------------------
// The hooks, rendered: what they keep is the error as thrown
// ---------------------------------------------------------------------------

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  });
}

describe("the hooks keep the error object, and the screen reads it", () => {
  let root: { render(el: React.ReactElement): void; unmount(): void };
  const g = globalThis as unknown as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  beforeAll(() => {
    g.window = { event: undefined, HTMLIFrameElement: class {} };
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    (authStore as unknown as { setState?: (s: object) => void }).setState?.({
      userId: USER,
      rootId: "root",
    });
    root = createRoot(fakeContainer());
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    jest.useRealTimers();
  });

  it("useJoinProgress: an 'Ask again' refused as already registered reaches the screen as the RpcError", async () => {
    const thrown = refusal("CONFLICT", "already_registered", "device is registered");
    mockInfra.current = {
      // The account the hook acts for (every action asks the infra to be it).
      selfUserId: () => USER,
      db: txDb(),
      rpc: {
        invoke: async () => {
          throw thrown;
        },
      },
      ownDeviceAdmissionRepo: admission,
      sessionKey: heldSessionKey(),
      serverClock: { nowMs: () => Date.parse(NOW) },
    };
    mockSigning.current = {
      userId: USER,
      cosigner: cosignerOf(alice, newPhone),
      wrapKey: WRAP,
      deliveryKeys: newPhone.delivery,
    };
    let seen: ReturnType<typeof useJoinProgress> | null = null;
    function Probe({ row }: { row: OwnDeviceAdmissionRow | null }): null {
      seen = useJoinProgress(row);
      return null;
    }
    await act(async () => root.render(React.createElement(Probe, { row: null })));
    await act(async () => {
      await seen!.askAgain().catch(() => undefined);
    });
    await settle();
    // MUTATION: setError(describe(err)) — the screen gets a string and says
    // "Couldn't reach your other devices. Try again." (ADM-003) with "Ask again".
    expect(seen!.error).toBe(thrown);
    expect(joinProblemOf(seen!.error)).toMatchObject({
      problem: { code: "ADM-016" },
      askAgain: false,
    });
  });

  it("useRecoveryFlow: a check that failed reaches the waiting screen as thrown", async () => {
    const thrown = deviceLimit();
    mockInfra.current = {
      // The account the hook acts for (every action asks the infra to be it).
      selfUserId: () => USER,
      db: txDb(),
      rpc: {
        invoke: async () => {
          throw thrown;
        },
      },
      ownDeviceAdmissionRepo: admission,
      devicePrekeySecretRepo: {},
      serverClock: { nowMs: () => Date.parse(NOW) },
    };
    const row: OwnDeviceAdmissionRow = {
      user_id: USER,
      device_id: newPhone.deviceId,
      path: "recovery",
      status: "waiting",
      sealed_nonce_d: null,
      commit_value: null,
      request_payload: null,
      recovery_pub: null,
      expires_at_ms: null,
      execute_after_ms: Date.parse(NOW),
      created_at: NOW,
      updated_at: NOW,
    };
    let seen: ReturnType<typeof useRecoveryFlow> | null = null;
    function Probe(): null {
      seen = useRecoveryFlow(row);
      return null;
    }
    await act(async () => root.render(React.createElement(Probe)));
    await settle();
    // MUTATION: setError(describe(err)) in the recovery poll — a string.
    expect(seen!.error).toBe(thrown);
  });
});
