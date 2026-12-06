/**
 * The composer's link preview belongs to the account, the screen and the
 * person.
 *
 *  - 800 ms after typing settles the phone fetched the draft's link from
 *    its own address — a prefix typed on the way, a link the person deleted —
 *    with no way to turn it off; unmount cleared only the timer and the fetch
 *    ran on for up to 8 s; what was held was module state that survived an
 *    account switch and a Forget. Now: a held fetch is aborted when the composer
 *    lets it go (link changed, unmount), everything is let go at the account's
 *    teardown and when another account asks, and Settings → Link previews off
 *    (or not read yet) fetches nothing, holds nothing and sends nothing.
 *  - A failed fetch and "the page has no preview" were one `null`, kept ten
 *    minutes. Now a failed fetch is not kept: asked again, it is fetched again;
 *    a page that has no preview is kept.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import AsyncStorage from "@react-native-async-storage/async-storage";

import {
  abandonLinkPreview,
  abandonLinkPreviews,
  clearHeldLinkPreviews,
  linkPreviewState,
  readyLinkPreview,
  requestLinkPreview,
  takeReadyLinkPreview,
  type LinkPreviewDeps,
} from "@/features/chats/services/linkPreview";
import {
  LINK_PREVIEWS_SETTING_KEY,
  linkPreviewsAllowed,
  loadLinkPreviewSetting,
  resetLinkPreviewSettingForTests,
  setLinkPreviewsEnabled,
} from "@/features/chats/services/linkPreviewSetting";
import type { FetchLike, FetchResponseLike } from "@/features/chats/services/linkPreviewFetch";
import { logger } from "@/infrastructure/logger";

const URL_A = "https://a.example/post";
const ALICE = "account-alice";
const BOB = "account-bob";

function htmlResponse(body: string): FetchResponseLike {
  const bytes = new TextEncoder().encode(body);
  let done = false;
  return {
    status: 200,
    headers: { get: n => (n.toLowerCase() === "content-type" ? "text/html" : null) },
    body: {
      getReader: () => ({
        read: async () => (done ? { done: true } : ((done = true), { done: false, value: bytes })),
      }),
    },
  };
}

/**
 * A fetch the spec answers by hand: each call is recorded with its signal, and
 * rejects as a real fetch does when that signal aborts.
 */
function manualFetch() {
  const calls: Array<{
    signal: AbortSignal;
    answer: (r: FetchResponseLike) => void;
    fail: () => void;
  }> = [];
  const fetch: FetchLike = (_url, init) =>
    new Promise<FetchResponseLike>((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      calls.push({
        signal: init.signal,
        answer: resolve,
        fail: () => reject(new Error("offline")),
      });
    });
  return { fetch, calls };
}

const deps = (fetch: FetchLike): LinkPreviewDeps => ({
  fetch,
  makeThumb: async () => ({ kind: "none", reason: "unknown_format" }),
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>(r => setTimeout(r, 0));
};

beforeEach(async () => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "error").mockImplementation(() => undefined);
  await AsyncStorage.removeItem(LINK_PREVIEWS_SETTING_KEY);
  resetLinkPreviewSettingForTests();
  await loadLinkPreviewSetting();
  clearHeldLinkPreviews();
});
afterEach(() => jest.restoreAllMocks());

describe("a held fetch is the screen's: let go, it is aborted", () => {
  it("the composer letting go of its link aborts the request on its way", async () => {
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    expect(f.calls).toHaveLength(1);
    // MUTATION: `release` not aborting the pending controller — the request runs on.
    abandonLinkPreview(ALICE, URL_A);
    expect(f.calls[0].signal.aborted).toBe(true);
    await flush();
    expect(linkPreviewState(ALICE, URL_A)).toBe("absent");
    expect(readyLinkPreview(ALICE, URL_A)).toBeUndefined();
  });

  it("the account's teardown aborts every fetch and drops every answer", async () => {
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    requestLinkPreview(ALICE, "https://b.example/", deps(f.fetch));
    await flush();
    abandonLinkPreviews();
    expect(f.calls.map(c => c.signal.aborted)).toEqual([true, true]);
  });

  it("the teardown is wired into the account's stack", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toContain("linkPreviews: () => abandonLinkPreviews(),");
  });
});

describe("what is held is the account's", () => {
  it("another account asking lets go of everything the last one held", async () => {
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    f.calls[0].answer(htmlResponse("<title>Alice's draft</title>"));
    await flush();
    expect(readyLinkPreview(ALICE, URL_A)).toMatchObject({ title: "Alice's draft" });
    // Bob sees nothing of Alice's, and his request does not reuse her answer.
    expect(readyLinkPreview(BOB, URL_A)).toBeUndefined();
    expect(takeReadyLinkPreview(BOB, `see ${URL_A}`)).toBeNull();
    requestLinkPreview(BOB, "https://b.example/", deps(f.fetch));
    expect(readyLinkPreview(ALICE, URL_A)).toBeUndefined();
  });
});

describe("a failed fetch is not an answer", () => {
  it("offline: nothing kept, and asked again it is fetched again", async () => {
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    f.calls[0].fail();
    await flush();
    // MUTATION: a failed outcome kept as ready-none — the state is "ready" and
    //   the second request below fetches nothing.
    expect(linkPreviewState(ALICE, URL_A)).toBe("absent");
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    expect(f.calls).toHaveLength(2);
    f.calls[1].answer(htmlResponse("<title>Back online</title>"));
    await flush();
    expect(takeReadyLinkPreview(ALICE, `see ${URL_A}`)).toMatchObject({ title: "Back online" });
  });

  it("a page with no preview is an answer: kept, not fetched again", async () => {
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    f.calls[0].answer(htmlResponse(`<meta name="robots" content="all">`));
    await flush();
    expect(linkPreviewState(ALICE, URL_A)).toBe("ready");
    expect(readyLinkPreview(ALICE, URL_A)).toBeNull();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    expect(f.calls).toHaveLength(1);
  });
});

describe("Settings → Link previews", () => {
  it("on by default", () => {
    expect(linkPreviewsAllowed()).toBe(true);
  });

  it("unread is not on: nothing is fetched before the stored value is known", async () => {
    await setLinkPreviewsEnabled(false);
    resetLinkPreviewSettingForTests();
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    expect(f.calls).toHaveLength(0);
    await loadLinkPreviewSetting();
    expect(linkPreviewsAllowed()).toBe(false);
  });

  it("off: nothing fetched, nothing held, nothing sent; turning it off aborts what is on its way", async () => {
    const f = manualFetch();
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    // MUTATION: the setting's listener not letting go — the request runs on.
    await setLinkPreviewsEnabled(false);
    expect(f.calls[0].signal.aborted).toBe(true);
    expect(await AsyncStorage.getItem(LINK_PREVIEWS_SETTING_KEY)).toBe("0");

    requestLinkPreview(ALICE, "https://b.example/", deps(f.fetch));
    await flush();
    expect(f.calls).toHaveLength(1);
    expect(readyLinkPreview(ALICE, "https://b.example/")).toBeUndefined();
    expect(takeReadyLinkPreview(ALICE, "see https://b.example/")).toBeNull();
    expect(logger.info).toHaveBeenCalledWith("linkPreview.send: no preview", {
      reason: "disabled",
    });

    await setLinkPreviewsEnabled(true);
    requestLinkPreview(ALICE, URL_A, deps(f.fetch));
    await flush();
    expect(f.calls).toHaveLength(2);
  });

  it("the composer asks nothing while the setting is off, and the screen offers the switch", () => {
    const src = (...p: string[]) => readFileSync(join(__dirname, "..", "..", "src", ...p), "utf8");
    const hook = src("features", "chats", "hooks", "useComposerLinkPreview.ts");
    expect(hook).toContain("if (!who || !linkPreviewsAllowed()) return;");
    expect(hook).toContain("useEffect(() => letGo, [owner, letGo]);");
    const settings = src("features", "settings", "screens", "SettingsScreen.tsx");
    expect(settings).toContain("<LinkPreviewsCard />");
  });
});
