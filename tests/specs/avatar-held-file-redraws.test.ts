/**
 * Seen on a Pixel linked by QR to an existing account: on Chats, as the friends
 * arrived, some rows' avatars stayed on their placeholder; a scroll that recycled the rows drew
 * them, and leaving the screen and coming back drew them all.
 *
 * The contacts' profile keys land while the list is on screen (`users_changed` → the list's
 * re-read hands the row the key). Each avatar then runs its own load, and the load ends in that
 * component's own view (a spinner, the 15 s timeout's error, a wait for the session) while the
 * file for the same avatar is landed by ANOTHER load: the same contact drawn elsewhere, a load
 * of this component cancelled by its next props after the download had stored the file. The
 * component read the session map through a `useMemo` keyed to its props, which a file landing
 * later never moved, and its own error hid any file: the file was decrypted and on disk, and
 * the drawn avatar was never told.
 *
 * Now the map is read SUBSCRIBED (`useHeldAvatarFile`), and a held file wins the draw over the
 * component's own load view (`avatarDrawn`). Here the REAL hook (react-dom/client with a stub
 * container, as plain-media-hook.test.ts) over the real session map and the real download path
 * (`loadUserAvatarFile`), only the network and the disk write stubbed.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/infrastructure/infraSingleton", () => ({
  tryGetLocalFirstInfra: () => ({ rpc: { getConnectionState: () => "connected" } }),
}));
jest.mock("@/services/AttachmentService", () => ({
  downloadUserAvatar: async () => ({ decryptedData: new Uint8Array([1, 2, 3]) }),
}));
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  getInfoAsync: async () => ({ exists: true, size: 1 }),
  deleteAsync: async () => undefined,
}));
// The sealed write is avatarCache's own spec (avatar-late-write-account); here it lands a path.
jest.mock("@/shared/avatarCache", () => {
  const { mediaRootFor, activeMediaAccount } = jest.requireActual("@/shared/mediaPaths");
  return {
    cacheAvatarFromDataUri: async (key: string) =>
      `${mediaRootFor(activeMediaAccount())}avatars/${encodeURIComponent(key)}.jpg`,
  };
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";

import { setMediaAccount } from "@/shared/mediaPaths";
import {
  loadUserAvatarFile,
  resolveAvatarCacheKey,
  sessionAvatarUriCache,
  useHeldAvatarFile,
  userAvatarCacheKey,
} from "@/ui/UserAvatar/avatarFetch";
import {
  avatarDrawn,
  SETTLED_VIEW,
  type AvatarDrawn,
  type AvatarLoadView,
} from "@/ui/UserAvatar/avatarFetchOutcome";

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

const ACCOUNT = "held-a";
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const KEY = "a1".repeat(32);
const BOB = "user-bob";

interface Props {
  encryptionKey: string | undefined;
  view: AvatarLoadView;
}

/** What one row's avatar draws: UserAvatar's render read, without the native views. */
const draws: Array<{ drawn: AvatarDrawn; file: string | null }> = [];
function Probe({ encryptionKey, view }: Props): null {
  const isUserAvatar = !!encryptionKey;
  const cacheKey = resolveAvatarCacheKey(CID, BOB, undefined, encryptionKey, isUserAvatar);
  const file = useHeldAvatarFile(cacheKey);
  draws.push({ drawn: avatarDrawn(file, view), file });
  return null;
}

let root: { render(el: React.ReactElement): void; unmount(): void };
const show = (props: Props) => act(async () => root.render(React.createElement(Probe, props)));
const last = () => draws[draws.length - 1];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  draws.length = 0;
  sessionAvatarUriCache.clear();
  setMediaAccount(ACCOUNT);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("an avatar draws the file landed for it, whoever landed it", () => {
  it("drawn before its key, then the key lands and another load lands the file: the row draws it", async () => {
    // The row is drawn before the contact's profile key is on the device: a bare CID with no
    // key is refused (UserAvatar's error), the initials.
    await show({ encryptionKey: undefined, view: { ...SETTLED_VIEW, imageError: true } });
    expect(last()).toEqual({ drawn: "stand-in", file: null });

    // The key lands (`users_changed` → the list's re-read → the row's props): its load starts.
    await show({ encryptionKey: KEY, view: { ...SETTLED_VIEW, imageLoading: true } });
    expect(last()).toEqual({ drawn: "loading", file: null });
    // Its own load ends without a file of its own (the 15 s timeout behind the download cap,
    // or a load of its own cancelled by its next props): the initials again.
    await show({ encryptionKey: KEY, view: { ...SETTLED_VIEW, imageError: true } });
    expect(last().drawn).toBe("stand-in");
    const rendersBefore = draws.length;

    // Another load of the same avatar (the contact drawn elsewhere, the cancelled download)
    // stores the file. Nothing re-renders the row from outside: no props, no state of its own.
    let landed: string | null = null;
    await act(async () => {
      const outcome = await loadUserAvatarFile(CID, KEY, BOB);
      landed = outcome.kind === "ready" ? outcome.uri : null;
    });
    expect(landed).not.toBeNull();
    // MUTATION: read the map through `useMemo(() => sessionAvatarUri(cacheKey), [cacheKey])`
    // (the pre-fix read) — the row stays on its initials until a remount.
    expect(draws.length).toBeGreaterThan(rendersBefore);
    // MUTATION: let the view's error win (`imageError` before the file in `avatarDrawn`) — the
    // row holds the file and still draws the initials.
    expect(last()).toEqual({ drawn: "file", file: landed });
  });

  it("a file landed for another avatar re-renders nothing here", async () => {
    await show({ encryptionKey: KEY, view: { ...SETTLED_VIEW, imageLoading: true } });
    const rendersBefore = draws.length;
    await act(async () => {
      await loadUserAvatarFile(CID, KEY, "user-carol");
    });
    // The whole list is not re-rendered on every landing: only the views of that avatar.
    expect(draws.length).toBe(rendersBefore);
    expect(last()).toEqual({ drawn: "loading", file: null });
  });

  it("a file given up on (it would not open) leaves the map, and the row draws the initials", async () => {
    await show({ encryptionKey: KEY, view: SETTLED_VIEW });
    await act(async () => {
      await loadUserAvatarFile(CID, KEY, BOB);
    });
    expect(last().drawn).toBe("file");
    await act(async () => {
      sessionAvatarUriCache.deleteIn(ACCOUNT, userAvatarCacheKey(BOB, CID));
    });
    expect(last()).toEqual({ drawn: "stand-in", file: null });
  });
});

describe("UserAvatar draws through the subscribed read and the one draw rule", () => {
  const avatar = readFileSync(join(__dirname, "../../src/ui/UserAvatar/UserAvatar.tsx"), "utf8");

  it("reads the held file subscribed and decides the draw with avatarDrawn", () => {
    expect(avatar).toMatch(/const heldFile = useHeldAvatarFile\(cacheKey\);/);
    expect(avatar).toMatch(/const drawn = avatarDrawn\(effectiveLocalUri,/);
    expect(avatar).toMatch(/drawn === "file" && effectiveLocalUri \?/);
    // The key a load stores under is the key the render reads: one function.
    expect(avatar).not.toMatch(/function resolveAvatarCacheKey/);
    // No render path reads the map unsubscribed.
    expect(avatar.match(/sessionAvatarUri\(/g)?.length).toBe(1);
  });

  it("drops a file it gives up on, so it cannot win the draw over the error", () => {
    expect(avatar).toMatch(
      /Max retries reached[\s\S]{0,400}sessionAvatarUriCache\.deleteIn\(mediaAccount, cacheKey\)/,
    );
  });
});
