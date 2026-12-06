/**
 * A video call keeps the screen awake.
 *
 * The REAL useCallKeepAwake over the REAL call store, rendered with
 * react-dom/client on a fake container (see presence-lock-provider.test.ts for
 * why); expo-keep-awake is the only mock.
 */
import * as React from "react";
import { useCallStore } from "@/calling/state/callStore";
import { useCallKeepAwake, CALL_KEEP_AWAKE_TAG } from "@/calling/hooks/useCallKeepAwake";
import { logger } from "@/infrastructure/logger";

const mockActivate = jest.fn(async (_tag?: string) => undefined);
const mockDeactivate = jest.fn(async (_tag?: string): Promise<void> => undefined);
jest.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: (tag?: string) => mockActivate(tag),
  deactivateKeepAwake: (tag?: string) => mockDeactivate(tag),
}));

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act;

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

let renders = 0;
function Probe(): null {
  renders += 1;
  useCallKeepAwake();
  return null;
}

let root: { render(el: React.ReactElement): void; unmount(): void };
let mounted = false;

const setStore = (patch: Record<string, unknown>) =>
  act(() => {
    useCallStore.setState(patch as never);
  });
const mount = async () => {
  await act(() => root.render(React.createElement(Probe)));
  mounted = true;
};
const held = () => mockActivate.mock.calls.length - mockDeactivate.mock.calls.length;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockActivate.mockClear();
  mockDeactivate.mockClear();
  renders = 0;
  mounted = false;
  useCallStore.setState({
    callState: "IDLE",
    isVideoEnabled: false,
    remoteVideoEnabled: false,
  } as never);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  if (mounted) await act(() => root.unmount());
});

describe("useCallKeepAwake", () => {
  it("holds the screen on a connected call with local video, under the call's tag", async () => {
    await mount();
    await setStore({ callState: "CONNECTED", isVideoEnabled: true });
    expect(mockActivate).toHaveBeenCalledTimes(1);
    expect(mockActivate).toHaveBeenCalledWith(CALL_KEEP_AWAKE_TAG);
  });

  it("holds it while connecting, and for the remote party's video alone", async () => {
    await mount();
    await setStore({ callState: "CONNECTING", remoteVideoEnabled: true });
    expect(mockActivate).toHaveBeenCalledTimes(1);
  });

  it("never holds it for a voice call", async () => {
    await mount();
    await setStore({ callState: "CONNECTING" });
    await setStore({ callState: "CONNECTED" });
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it("does not hold it while the video call is only ringing or calling", async () => {
    await mount();
    await setStore({ callState: "CALLING", isVideoEnabled: true });
    await setStore({ callState: "RINGING" });
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it("releases it when the video goes off", async () => {
    await mount();
    await setStore({ callState: "CONNECTED", isVideoEnabled: true });
    await setStore({ isVideoEnabled: false });
    expect(mockDeactivate).toHaveBeenCalledWith(CALL_KEEP_AWAKE_TAG);
    expect(held()).toBe(0);
  });

  it("releases it when the call ends", async () => {
    await mount();
    await setStore({ callState: "CONNECTED", isVideoEnabled: true });
    await setStore({ callState: "ENDED" });
    expect(held()).toBe(0);
  });

  it("releases it on unmount", async () => {
    await mount();
    await setStore({ callState: "CONNECTED", remoteVideoEnabled: true });
    expect(held()).toBe(1);
    await act(() => root.unmount());
    mounted = false;
    expect(held()).toBe(0);
  });

  it("logs a release the platform refuses, instead of leaving it unhandled", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    mockDeactivate.mockRejectedValueOnce(new Error("no activity"));
    await mount();
    await setStore({ callState: "CONNECTED", isVideoEnabled: true });
    await setStore({ callState: "ENDED" });
    await act(async () => undefined);
    expect(warn).toHaveBeenCalledWith("call.keep_awake_release_failed", {
      err: "Error: no activity",
    });
    warn.mockRestore();
  });

  it("activates once, not once per render", async () => {
    await mount();
    await setStore({ callState: "CONNECTED", isVideoEnabled: true });
    await setStore({ remoteVideoEnabled: true });
    await setStore({ callState: "RECONNECTING" });
    await setStore({ callState: "CONNECTED" });
    expect(mockActivate).toHaveBeenCalledTimes(1);
    expect(mockDeactivate).not.toHaveBeenCalled();
  });
});
