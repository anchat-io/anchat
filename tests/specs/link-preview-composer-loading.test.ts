/**
 * The composer says a link's preview is on its way.
 *
 * While the draft's preview was being fetched nothing was drawn above the
 * field, and a person could send the link not knowing a preview was coming.
 * Now `useComposerLinkPreview` names the link whose preview is pending
 * (`draftLinkPreviewLoading`) and the composer draws a loading card in the
 * ready card's place: ready, the card replaces it; no preview or a failed
 * fetch, it goes; its × stops the fetch; Settings → Link previews off, nothing.
 * The send still waits for nothing.
 *
 * The hook is rendered with its effects through react-dom/client on a stub
 * container (the probe renders `null`, so React creates no host element), as
 * presence-lock-provider.test.ts does. The fetch service is a stand-in the
 * spec moves by hand; the setting and the dismissal are real.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as React from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

import {
  COMPOSER_PREVIEW_SETTLE_MS,
  useComposerLinkPreview,
} from "@/features/chats/hooks/useComposerLinkPreview";
import {
  LINK_PREVIEWS_SETTING_KEY,
  loadLinkPreviewSetting,
  resetLinkPreviewSettingForTests,
  setLinkPreviewsEnabled,
} from "@/features/chats/services/linkPreviewSetting";
import type { LinkPreview } from "@/shared/linkPreviewShape";

type State = "pending" | "ready" | "absent";

const mockHeld = new Map<string, { state: State; preview: LinkPreview | null }>();
const mockListeners = new Set<() => void>();
const mockRequest = jest.fn();
const mockAbandon = jest.fn();

jest.mock("@/features/chats/services/linkPreview", () => {
  const key = (owner: string, url: string) => `${owner} ${url}`;
  return {
    requestLinkPreview: (owner: string, url: string) => {
      mockRequest(owner, url);
      if (!mockHeld.has(key(owner, url))) {
        mockHeld.set(key(owner, url), { state: "pending", preview: null });
      }
    },
    abandonLinkPreview: (owner: string, url: string) => {
      mockAbandon(owner, url);
      mockHeld.delete(key(owner, url));
      for (const l of [...mockListeners]) l();
    },
    linkPreviewState: (owner: string, url: string) =>
      mockHeld.get(key(owner, url))?.state ?? "absent",
    readyLinkPreview: (owner: string, url: string) => {
      const h = mockHeld.get(key(owner, url));
      return h?.state === "ready" ? h.preview : undefined;
    },
    subscribeLinkPreviews: (l: () => void) => {
      mockListeners.add(l);
      return () => mockListeners.delete(l);
    },
  };
});

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => void): void }).act;

const ALICE = "account-alice";
const URL_A = "https://news.example/story";

type Hook = ReturnType<typeof useComposerLinkPreview>;
let hook: Hook;

function Probe(): null {
  hook = useComposerLinkPreview(ALICE);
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

/** The fetch ends as the spec says, and the service tells its listeners. */
function answer(state: State, preview: LinkPreview | null = null): void {
  act(() => {
    if (state === "absent") mockHeld.delete(`${ALICE} ${URL_A}`);
    else mockHeld.set(`${ALICE} ${URL_A}`, { state, preview });
    for (const l of [...mockListeners]) l();
  });
}

/** The person types `text`, and the typing settles. */
function typeAndSettle(text: string): void {
  act(() => hook.onDraftTextChange(text));
  act(() => {
    jest.advanceTimersByTime(COMPOSER_PREVIEW_SETTLE_MS);
  });
}

const READY: LinkPreview = { url: URL_A, title: "A story" } as LinkPreview;

let root: { render(el: React.ReactElement): void; unmount(): void };

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  await AsyncStorage.removeItem(LINK_PREVIEWS_SETTING_KEY);
  resetLinkPreviewSettingForTests();
  await loadLinkPreviewSetting();
  mockHeld.clear();
  mockListeners.clear();
  mockRequest.mockReset();
  mockAbandon.mockReset();
  jest.useFakeTimers();
  root = createRoot(fakeContainer());
  act(() => root.render(React.createElement(Probe)));
});

afterEach(() => {
  act(() => root.unmount());
  jest.useRealTimers();
});

describe("the draft's preview on its way: a loading card", () => {
  it("nothing before the typing settles; pending once the link is asked for", () => {
    act(() => hook.onDraftTextChange(`look ${URL_A}`));
    expect(hook.draftLinkPreviewLoading).toBeNull();
    act(() => {
      jest.advanceTimersByTime(COMPOSER_PREVIEW_SETTLE_MS);
    });
    expect(mockRequest).toHaveBeenCalledWith(ALICE, URL_A);
    // MUTATION: the hook not reading the pending state — no loading card.
    expect(hook.draftLinkPreviewLoading).toEqual({ url: URL_A });
    expect(hook.draftLinkPreview).toBeNull();
  });

  it("ready: the loading card goes and the card is drawn", () => {
    typeAndSettle(`look ${URL_A}`);
    expect(hook.draftLinkPreviewLoading).toEqual({ url: URL_A });
    answer("ready", READY);
    expect(hook.draftLinkPreviewLoading).toBeNull();
    expect(hook.draftLinkPreview).toBe(READY);
  });

  it("ready with no preview for the page: nothing is drawn", () => {
    typeAndSettle(`look ${URL_A}`);
    answer("ready", null);
    expect(hook.draftLinkPreviewLoading).toBeNull();
    expect(hook.draftLinkPreview).toBeNull();
  });

  it("the fetch failed: nothing is drawn", () => {
    typeAndSettle(`look ${URL_A}`);
    answer("absent");
    expect(hook.draftLinkPreviewLoading).toBeNull();
    expect(hook.draftLinkPreview).toBeNull();
  });

  it("the × while pending: nothing is drawn and the fetch is let go", () => {
    typeAndSettle(`look ${URL_A}`);
    expect(hook.draftLinkPreviewLoading).toEqual({ url: URL_A });
    act(() => hook.dismissDraftLinkPreview());
    expect(mockAbandon).toHaveBeenCalledWith(ALICE, URL_A);
    expect(hook.draftLinkPreviewLoading).toBeNull();
    expect(hook.draftLinkPreview).toBeNull();
    // The draft keeps the link: the send goes without its preview.
    expect(hook.withoutLinkPreview(`look ${URL_A}`)).toBe(true);
  });

  it("the draft leaving the link: the loading card goes", () => {
    typeAndSettle(`look ${URL_A}`);
    act(() => hook.onDraftTextChange("look"));
    expect(hook.draftLinkPreviewLoading).toBeNull();
    expect(mockAbandon).toHaveBeenCalledWith(ALICE, URL_A);
  });

  it("the same state again sets nothing: the object is the same", () => {
    typeAndSettle(`look ${URL_A}`);
    const first = hook.draftLinkPreviewLoading;
    answer("pending");
    expect(hook.draftLinkPreviewLoading).toBe(first);
  });
});

describe("Settings → Link previews off: no loading card", () => {
  it("off before typing: nothing is asked and nothing drawn", async () => {
    jest.useRealTimers();
    await setLinkPreviewsEnabled(false);
    jest.useFakeTimers();
    typeAndSettle(`look ${URL_A}`);
    expect(mockRequest).not.toHaveBeenCalled();
    expect(hook.draftLinkPreviewLoading).toBeNull();
  });

  it("turned off while pending: the loading card goes", async () => {
    typeAndSettle(`look ${URL_A}`);
    expect(hook.draftLinkPreviewLoading).toEqual({ url: URL_A });
    jest.useRealTimers();
    await (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act(async () => {
      await setLinkPreviewsEnabled(false);
    });
    expect(hook.draftLinkPreviewLoading).toBeNull();
  });
});

describe("the composer draws it, and the send waits for nothing (source)", () => {
  const src = (...p: string[]) => readFileSync(join(__dirname, "..", "..", "src", ...p), "utf8");

  it("ChatInput draws the loading card where the ready card goes, with the same ×", () => {
    const input = src("ui", "ChatInput", "ChatInput.tsx");
    expect(input).toContain("<LinkPreviewLoadingCard url={draftLinkPreviewLoading.url} />");
    const screen = src("features", "chats", "screens", "ChatScreen.tsx");
    expect(screen).toContain("draftLinkPreviewLoading={draftLinkPreviewLoading}");
    const card = src("ui", "LinkPreviewCard", "LinkPreviewLoadingCard.tsx");
    expect(card).toContain('accessibilityLabel="Loading link preview"');
    expect(card).toContain("parsePreviewUrl(url)");
  });

  it("the hook never makes the send wait for a pending preview", () => {
    const hookSrc = src("features", "chats", "hooks", "useComposerLinkPreview.ts");
    expect(hookSrc).not.toMatch(/await\s/);
  });
});
