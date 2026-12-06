/**
 * The send never waits on a link preview.
 *
 * `useMessages.sendMessage` used to await `fetchLinkPreview` (8 s and more)
 * BEFORE `sendTextMessage` wrote the row: a kill in that window lost a message
 * the person saw sent. Now the composer asks for the preview while the text is
 * composed (`requestLinkPreview`), and the send takes it only if it is ready
 * (`takeReadyLinkPreview`, synchronous). A preview still on its way, or never
 * asked for, is not sent — two facts, two names in the log.
 */
const mockInfo = jest.fn();
const mockError = jest.fn();
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (...a: unknown[]) => mockInfo(...a),
    warn: jest.fn(),
    error: (...a: unknown[]) => mockError(...a),
  },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  clearHeldLinkPreviews,
  readyLinkPreview,
  requestLinkPreview,
  subscribeLinkPreviews,
  takeReadyLinkPreview,
  type LinkPreviewDeps,
} from "@/features/chats/services/linkPreview";
import {
  loadLinkPreviewSetting,
  resetLinkPreviewSettingForTests,
} from "@/features/chats/services/linkPreviewSetting";
import type { FetchLike, FetchResponseLike } from "@/features/chats/services/linkPreviewFetch";
import { DraftPreviewDismissal } from "@/features/chats/services/draftPreviewDismissal";

const URL_A = "https://a.example/post";
const ME = "account-me";

/** A fetch whose answer the spec releases: until then the preview is on its way. */
function heldFetch() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>(r => (release = r));
  let calls = 0;
  const fetch: FetchLike = async () => {
    calls++;
    await gate;
    const body = new TextEncoder().encode("<title>A post</title>");
    let done = false;
    const res: FetchResponseLike = {
      status: 200,
      headers: { get: n => (n.toLowerCase() === "content-type" ? "text/html" : null) },
      body: {
        getReader: () => ({
          read: async () => (done ? { done: true } : ((done = true), { done: false, value: body })),
        }),
      },
    };
    return res;
  };
  return { fetch, release: () => release(), calls: () => calls };
}

const deps = (fetch: FetchLike): LinkPreviewDeps => ({
  fetch,
  makeThumb: async () => ({ kind: "none", reason: "unknown_format" }),
});
const flush = () => new Promise<void>(r => setTimeout(r, 0));

beforeEach(async () => {
  resetLinkPreviewSettingForTests();
  await loadLinkPreviewSetting();
  clearHeldLinkPreviews();
  mockInfo.mockReset();
  mockError.mockReset();
});

describe("takeReadyLinkPreview: the send takes what is ready, and waits for nothing", () => {
  it("never asked for: no preview, named not-requested", () => {
    expect(takeReadyLinkPreview(ME, `look ${URL_A}`)).toBeNull();
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.send: no preview", {
      reason: "preview-not-ready",
      state: "not-requested",
    });
  });

  it("on its way: no preview, named pending; once ready, the send carries it", async () => {
    const f = heldFetch();
    requestLinkPreview(ME, URL_A, deps(f.fetch));
    // MUTATION: the take waits for the fetch — this returns a promise, not null.
    expect(takeReadyLinkPreview(ME, `look ${URL_A}`)).toBeNull();
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.send: no preview", {
      reason: "preview-not-ready",
      state: "pending",
    });
    const told = jest.fn();
    const unsubscribe = subscribeLinkPreviews(told);
    f.release();
    for (let i = 0; i < 10 && readyLinkPreview(ME, URL_A) === undefined; i++) await flush();
    unsubscribe();
    expect(told).toHaveBeenCalled();
    expect(takeReadyLinkPreview(ME, `look ${URL_A}`)).toMatchObject({
      url: URL_A,
      title: "A post",
    });
  });

  it("a link asked for twice is fetched once", () => {
    const f = heldFetch();
    requestLinkPreview(ME, URL_A, deps(f.fetch));
    requestLinkPreview(ME, URL_A, deps(f.fetch));
    return flush().then(() => expect(f.calls()).toBe(1));
  });

  it("a text with no link takes nothing and logs nothing", () => {
    expect(takeReadyLinkPreview(ME, "no link here")).toBeNull();
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it("a defect in the making is said loudly, by its kind, and the draft has no preview", async () => {
    const broken: FetchLike = async () =>
      ({ status: 200, headers: null, body: null }) as unknown as FetchResponseLike;
    requestLinkPreview(ME, URL_A, deps(broken));
    for (let i = 0; i < 10 && readyLinkPreview(ME, URL_A) === undefined; i++) await flush();
    expect(readyLinkPreview(ME, URL_A)).toBeNull();
    expect(mockError).toHaveBeenCalledWith("linkPreview.prefetch: failed", { error: "TypeError" });
  });
});

describe("the card's ×: the draft is sent without its preview", () => {
  it("the dismissal is the draft's: the shared cache asking again does not bring the preview back", async () => {
    const f = heldFetch();
    requestLinkPreview(ME, URL_A, deps(f.fetch));
    f.release();
    for (let i = 0; i < 10 && readyLinkPreview(ME, URL_A) === undefined; i++) await flush();
    const draft = new DraftPreviewDismissal();
    draft.dismiss(ME, URL_A);
    // The shared cache forgets and re-makes the preview (its TTL ran out, four
    // other links evicted it, another chat's draft of the same URL asked).
    clearHeldLinkPreviews();
    const g = heldFetch();
    requestLinkPreview(ME, URL_A, deps(g.fetch));
    g.release();
    for (let i = 0; i < 10 && readyLinkPreview(ME, URL_A) === undefined; i++) await flush();
    expect(readyLinkPreview(ME, URL_A)).not.toBeUndefined();
    // MUTATION: the dismissal kept in the shared holder — gone with the entry,
    // the draft's send carries the preview the person removed.
    expect(draft.onDraftText(ME, `look ${URL_A}`)).toBe(true);
    expect(draft.covers(ME, `look ${URL_A}`)).toBe(true);
    expect(takeReadyLinkPreview(ME, `look ${URL_A}`, draft.covers(ME, `look ${URL_A}`))).toBeNull();
    expect(mockInfo).toHaveBeenCalledWith("linkPreview.send: no preview", {
      reason: "dismissed",
    });
  });

  it("ends when the draft leaves the link, and is nobody else's", () => {
    const draft = new DraftPreviewDismissal();
    draft.dismiss(ME, URL_A);
    expect(draft.covers("someone-else", `look ${URL_A}`)).toBe(false);
    expect(draft.covers(ME, "look https://b.example/")).toBe(false);
    expect(draft.onDraftText(ME, "look")).toBe(false);
    // The same link typed again after it was left is asked for as usual.
    expect(draft.onDraftText(ME, `look ${URL_A}`)).toBe(false);
    expect(draft.covers(ME, `look ${URL_A}`)).toBe(false);
  });

  it("another chat's draft of the same link keeps its preview", async () => {
    const f = heldFetch();
    requestLinkPreview(ME, URL_A, deps(f.fetch));
    f.release();
    for (let i = 0; i < 10 && readyLinkPreview(ME, URL_A) === undefined; i++) await flush();
    const chatA = new DraftPreviewDismissal();
    const chatB = new DraftPreviewDismissal();
    chatA.dismiss(ME, URL_A);
    expect(
      takeReadyLinkPreview(ME, `look ${URL_A}`, chatB.covers(ME, `look ${URL_A}`)),
    ).toMatchObject({ title: "A post" });
  });
});

describe("the send path (source)", () => {
  const hook = readFileSync(
    join(__dirname, "..", "..", "src", "presentation", "hooks", "useMessages.ts"),
    "utf8",
  );
  const send = hook.slice(hook.indexOf("const sendMessage = useCallback("));

  it("takes the ready preview synchronously, before the optimistic paint, and fetches nothing", () => {
    // MUTATION: `await fetchLinkPreview(url)` put back before sendTextMessage.
    expect(hook).not.toMatch(/fetchLinkPreview/);
    expect(send).toContain(
      "takeReadyLinkPreview(userId, content, options?.withoutLinkPreview === true)",
    );
    expect(send).not.toMatch(/await\s+takeReadyLinkPreview/);
    expect(send.indexOf("takeReadyLinkPreview(userId, content,")).toBeLessThan(
      send.indexOf("setOptimistic(prev => new Map(prev).set(messageId, placeholder))"),
    );
  });

  it("the composer asks for the draft's preview", () => {
    const screen = readFileSync(
      join(__dirname, "..", "..", "src", "features", "chats", "screens", "ChatScreen.tsx"),
      "utf8",
    );
    expect(screen).toContain("useComposerLinkPreview(userId)");
    expect(screen).toContain("onDraftTextChange={onDraftTextChange}");
    // The draft's dismissal reaches its send.
    expect(screen).toContain("withoutLinkPreview: withoutLinkPreview(content)");
    const flow = readFileSync(
      join(__dirname, "..", "..", "src", "features", "chats", "hooks", "useChatFlow.ts"),
      "utf8",
    );
    expect(flow).toContain("withoutLinkPreview: send?.withoutLinkPreview");
  });
});
