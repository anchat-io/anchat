/**
 * The join screen's hook: a phone that has not chosen how to join
 * has sent nothing, so there is nothing to poll, and "Approve from another
 * device" is what sends the one request.
 *
 * The REAL `useJoinProgress`, rendered with its effects (the way
 * presence-lock-provider.test.ts renders a provider: react-dom/client over a
 * container React never builds a host node in, because the hook's probe renders
 * `null`). The use cases it calls are recording fakes here — `advanceJoin` is
 * the poll, `requestJoin` the request — and are held by join-new-device.test.ts
 * and ensure-device-identity.test.ts; the question here is only WHEN the hook
 * calls them.
 */
import * as React from "react";

const mockAdvanceJoin = jest.fn();
const mockRequestJoin = jest.fn();

jest.mock("@/core/use-cases/deviceAdmission/joinAsNewDevice", () => ({
  advanceJoin: (...args: unknown[]) => mockAdvanceJoin(...args),
  requestJoin: (...args: unknown[]) => mockRequestJoin(...args),
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    // The account the hook acts for (every action asks the infra to be it).
    selfUserId: () => "user-a",
    db: {},
    rpc: {},
    ownDeviceAdmissionRepo: {},
    sessionKey: {},
    serverClock: { nowMs: () => Date.parse("2026-11-01T12:00:00.000Z") },
  }),
}));
jest.mock("@/infrastructure/crypto/thisDeviceSigning", () => ({
  loadThisDeviceSigning: async () => ({
    userId: "user-a",
    cosigner: { deviceId: "ios-SELF" },
    wrapKey: new Uint8Array(32),
  }),
  // The delivery key the credential commits to: the request carries it.
  loadThisDeviceDeliveryKeys: async () => ({
    x25519Pub: new Uint8Array(32),
    mlkemPub: new Uint8Array(1184),
  }),
}));
jest.mock("@/infrastructure/crypto/nativeArgon2", () => ({ nativeArgon2id: async () => null }));
jest.mock("@/infrastructure/auth/gatewayAdmission", () => ({ gatewayAdmission: {} }));
jest.mock("@/data/crypto/v2/deviceLabel", () => ({ thisDeviceLabel: () => "iPhone 15" }));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: null, rootId: null }) },
}));

import { useJoinProgress } from "@/presentation/hooks/useDeviceAdmission";
import type { JoinProgress } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

type Result = ReturnType<typeof useJoinProgress>;
let result: Result;

function Probe({ admission }: { admission: OwnDeviceAdmissionRow | null }): null {
  result = useJoinProgress(admission);
  return null;
}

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

function admissionRow(status: OwnDeviceAdmissionRow["status"]): OwnDeviceAdmissionRow {
  return {
    user_id: "user-a",
    device_id: "ios-SELF",
    path: "join",
    status,
    sealed_nonce_d: null,
    commit_value: null,
    request_payload: null,
    recovery_pub: null,
    expires_at_ms: null,
    execute_after_ms: null,
    created_at: "2026-11-01T12:00:00.000Z",
    updated_at: "2026-11-01T12:00:00.000Z",
  };
}

let root: { render(el: React.ReactElement): void; unmount(): void };

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
}

async function mount(row: OwnDeviceAdmissionRow): Promise<void> {
  await act(async () => {
    root.render(React.createElement(Probe, { admission: row }));
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  jest.useFakeTimers();
  mockAdvanceJoin.mockReset();
  mockRequestJoin.mockReset();
  mockAdvanceJoin.mockResolvedValue({ kind: "waiting", expiresAtMs: null } satisfies JoinProgress);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

describe("the join hook at the choice", () => {
  it("does not poll while the owner has not chosen: nothing was sent", async () => {
    await mount(admissionRow("choosing"));
    // Well past the poll interval, several times over.
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    await settle();

    // MUTATION: `active` true for "choosing" — the loop asks the server about a
    // request that does not exist, and a NOT_FOUND re-sends one.
    expect(mockAdvanceJoin).not.toHaveBeenCalled();
    expect(result.progress).toEqual({ kind: "choosing" });
  });

  it("polls a request that is open, so the silence above is the choice's and not the harness's", async () => {
    await mount(admissionRow("requested"));
    expect(mockAdvanceJoin).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await settle();
    expect(mockAdvanceJoin.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("'Approve from another device' (askAgain) sends exactly one request and polls nothing itself", async () => {
    mockRequestJoin.mockResolvedValue("requested");
    await mount(admissionRow("choosing"));
    await act(async () => {
      await result.askAgain();
    });

    expect(mockRequestJoin).toHaveBeenCalledTimes(1);
    expect(mockRequestJoin.mock.calls[0][0]).toMatchObject({
      userId: "user-a",
      displayName: "iPhone 15",
    });
    // The poll starts when the row turns to "requested" (the waiting screen),
    // not from the button.
    expect(mockAdvanceJoin).not.toHaveBeenCalled();
  });

  it("says a refused ask on the screen and does not swallow it", async () => {
    mockRequestJoin.mockRejectedValue(new Error("daily limit"));
    await mount(admissionRow("choosing"));
    await act(async () => {
      await expect(result.askAgain()).rejects.toThrow("daily limit");
    });
    // The error itself, not its text: the screen reads its code and reason.
    expect(result.error).toBeInstanceOf(Error);
    expect((result.error as Error).message).toBe("daily limit");
  });
});
