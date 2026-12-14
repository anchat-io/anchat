/**
 * A read of a decrypted copy that a LOCKED iPhone refuses is not a bad file. A VoIP push woke the app on a locked XR; avatars mounted
 * over copies in `plain/` (protection class `complete`), expo-image's read failed
 * EPERM, and UserAvatar counted it as an image error: it retried and "cleared the
 * stale encrypted user avatar cache" — deleting the sealed avatar for a phone that
 * was only locked.
 *
 * `usePlainReadRetry` tells the two facts apart: a failure while protected data
 * is unavailable waits for the unlock and makes the reader read again; only any
 * other failure reaches the caller's error path. `SealedImage` routes expo-image's
 * failure of a decrypted copy through it, so no consumer's onError (UserAvatar's
 * retry-and-clear, AttachmentBubble's drop-and-download, MediaViewer's close)
 * hears the lock.
 *
 * MUTATIONS, each fails a case below:
 *   - `readFailed` calls `unreadable` without asking whether the phone is locked
 *     (the defect: the lock counted as an image error, the cache cleared);
 *   - the unlock does not move `readEpoch` (the image never reads again);
 *   - SealedImage hands expo-image's `onError` straight to the caller.
 *
 * The REAL hook (react-dom/client with a stub container, as plain-media-hook.test.ts)
 * over the anchat-quick-look stub's lock.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import * as quickLook from "anchat-quick-look";

import { usePlainReadRetry, type PlainReadRetry } from "@/presentation/hooks/usePlainMedia";

const lockStub = quickLook as unknown as {
  __lock: () => void;
  __unlock: () => void;
  __reset: () => void;
};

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

let root: { render(el: React.ReactElement): void; unmount(): void };
let seen: PlainReadRetry;

function Probe(): null {
  seen = usePlainReadRetry();
  return null;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  });

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  lockStub.__reset();
  root = createRoot(fakeContainer());
  await act(async () => root.render(React.createElement(Probe)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  lockStub.__reset();
});

describe("a read refused by the lock waits for the unlock", () => {
  it("never reaches the error path while locked, and reads again at the unlock", async () => {
    lockStub.__lock();
    // What UserAvatar's onError does for a real failure: spend a retry, clear the sealed cache.
    const imageErrors: string[] = [];
    seen.readFailed(() => imageErrors.push("clear the sealed avatar cache"));
    await settle();

    expect(imageErrors).toEqual([]);
    expect(seen.awaitingUnlock).toBe(true);
    expect(seen.readEpoch).toBe(0);

    // The same failure again while waiting (a second frame, a re-render) is not judged again.
    seen.readFailed(() => imageErrors.push("again"));
    await settle();
    expect(imageErrors).toEqual([]);

    lockStub.__unlock();
    await settle();
    expect(seen.awaitingUnlock).toBe(false);
    expect(seen.readEpoch).toBe(1);
    expect(imageErrors).toEqual([]);
  });

  it("hands a failure on an unlocked phone to the error path, once", async () => {
    const imageErrors: string[] = [];
    seen.readFailed(() => imageErrors.push("bad file"));
    await settle();
    expect(imageErrors).toEqual(["bad file"]);
    expect(seen.awaitingUnlock).toBe(false);
    expect(seen.readEpoch).toBe(0);

    // A later failure is judged afresh.
    seen.readFailed(() => imageErrors.push("bad again"));
    await settle();
    expect(imageErrors).toEqual(["bad file", "bad again"]);
  });

  it("does nothing after the reader is gone", async () => {
    lockStub.__lock();
    const imageErrors: string[] = [];
    const before = seen;
    before.readFailed(() => imageErrors.push("x"));
    await settle();
    await act(async () => root.unmount());
    lockStub.__unlock();
    await settle();
    expect(imageErrors).toEqual([]);
    root = createRoot(fakeContainer());
  });
});

describe("SealedImage routes a decrypted copy's read failure through the lock judgement", () => {
  const source = readFileSync(
    resolve(__dirname, "../../src/ui/SealedImage/SealedImage.tsx"),
    "utf8",
  );

  it("never hands expo-image's onError straight to the caller", () => {
    expect(source).not.toMatch(/onError=\{onError\}/);
    expect(source).toMatch(/copy\.readFailed\(readCopy, \(\) => onError\?\.\(event\)\)/);
    // The copy's failure, once it is not a copy gone, goes to the lock's judgement.
    const hook = readFileSync(
      resolve(__dirname, "../../src/presentation/hooks/usePlainMedia.ts"),
      "utf8",
    );
    expect(hook).toMatch(/const judge = readRetry\.readFailed;/);
    expect(hook).toMatch(/\n {6}judge\(unreadable\);/);
  });

  it("re-reads at the unlock: the image is keyed on the read epoch", () => {
    expect(source).toContain("key={`${readCopy}#${readRetry.readEpoch}`}");
  });
});
