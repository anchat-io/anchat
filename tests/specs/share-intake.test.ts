/**
 * Photos, videos and files shared INTO the app from another app's share
 * sheet — the routing, held to its end state.
 *
 * The native half (the iOS Share Extension, Android's intent filters) cannot run
 * under Node; the config that builds it is held by share-intent-config.test.ts.
 * What is held here is everything JavaScript decides (a shared link or text
 * takes the same road to a composer, unsent:):
 *
 *   1. WHEN a share is shown: held while the app lock stands or has not resolved,
 *      held while no account is live and serving, then the picker (for files, and
 *      for a link or text); an arrival with nothing readable is refused by name;
 *      nothing arrives = nothing happens (decideIntake).
 *   2. WHAT a chosen chat receives: each file staged in the account's documents
 *      area (never the cache), typed by the pickers' own builders, size read from
 *      the staged file, the tier's cap applied, what the share put down deleted
 *      and what it did not put down NEVER touched (takeSharedFiles).
 *   3. THE LIMIT: the composer takes what fits and says what did not
 *      (fitSharedAttachments), and every refusal is a named message.
 *   4. NOTHING IS SENT: no path of the share reaches the outbox or a use case.
 *
 * RULE FOR THIS FILE: every case traces to that end state.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  cacheDirectory: "file:///cache/",
  getInfoAsync: async () => ({ exists: true }),
  makeDirectoryAsync: async () => {},
  deleteAsync: async () => {},
}));

import { AttachmentNotSavedError } from "@/shared/attachmentErrors";
import { stagedShareDirFor } from "@/shared/mediaPaths";
import {
  subscribeIncomingShare,
  setIncomingShare,
  takeIncomingShare,
} from "@/state/stores/incomingShare";
import { sharedTextOf, withSharedText } from "@/shared/sharedText";
import { shareRefusalTexts } from "@/features/share/shareRefusals";
import {
  appMayShow,
  comparablePath,
  decideIntake,
  isInside,
  receivedShareOf,
  shareArrivalFields,
  shareErrorOf,
  sharedKindOf,
  type ReceivedShare,
  type SharedFile,
} from "@/features/share/shareIntake";
import {
  discardSharedSources,
  takeSharedFiles,
  type ShareFileOps,
} from "@/features/share/takeSharedFiles";
import type { PendingAttachment } from "@/ui/ChatInput/MultiAttachmentPreview";
import {
  fitSharedAttachments,
  MAX_PENDING_ATTACHMENTS,
  pendingFromFile,
  pendingFromMedia,
} from "@/ui/ChatInput/pendingAttachments";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

const SHARE_ROOT = "file:///private/var/mobile/Containers/Shared/AppGroup/G/";
const ACCOUNT = "alice";
const MB = 1024 * 1024;

function file(name: string, over: Partial<SharedFile> = {}): SharedFile {
  return {
    path: `${SHARE_ROOT}${name}`,
    fileName: name,
    mimeType: "image/jpeg",
    size: null,
    width: null,
    height: null,
    duration: null,
    ...over,
  };
}

/** A phone: files by path, with the share's inbox as the only place the share owns. */
function phone(initial: Record<string, number>, opts: { failMoves?: boolean } = {}) {
  const files = new Map<string, number>(Object.entries(initial));
  const log: string[] = [];
  let n = 0;
  const ops: ShareFileOps = {
    ensureDir: async () => {},
    move: async (from, to) => {
      log.push(`move ${from} -> ${to}`);
      if (opts.failMoves) throw new Error("disk full");
      const size = files.get(from);
      if (size === undefined) throw new Error("no such file");
      files.delete(from);
      files.set(to, size);
    },
    copy: async (from, to) => {
      log.push(`copy ${from} -> ${to}`);
      const size = files.get(from);
      if (size === undefined) throw new Error("no such file");
      files.set(to, size);
    },
    stat: async path => ({ exists: files.has(path), size: files.get(path) ?? 0 }),
    remove: async path => {
      log.push(`remove ${path}`);
      files.delete(path);
    },
    owns: path => isInside(SHARE_ROOT, path),
    newId: () => `id${++n}`,
  };
  return { ops, files, log };
}

describe("when a share is shown: decideIntake", () => {
  const files: ReceivedShare = { kind: "files", files: [file("a.jpg")], text: null };
  const open = { lock: "no_lock", serving: true } as const;

  it("does nothing when nothing was shared", () => {
    expect(decideIntake({ received: null, ...open })).toEqual({ step: "idle" });
  });

  it("holds a share while the lock has not resolved, while it stands, and while no account serves — three reasons, never one", () => {
    expect(decideIntake({ received: files, lock: "resolving", serving: true })).toEqual({
      step: "hold",
      why: "resolving",
    });
    expect(decideIntake({ received: files, lock: "locked", serving: true })).toEqual({
      step: "hold",
      why: "locked",
    });
    expect(decideIntake({ received: files, lock: "unlocked", serving: false })).toEqual({
      step: "hold",
      why: "not_serving",
    });
    // A locked app is reported as locked even when it is also signed out.
    expect(decideIntake({ received: files, lock: "locked", serving: false })).toEqual({
      step: "hold",
      why: "locked",
    });
  });

  it("shows the picker once the lock is off or passed and an account serves", () => {
    for (const lock of ["no_lock", "unlocked"] as const) {
      const verdict = decideIntake({ received: files, lock, serving: true });
      expect(verdict).toEqual({
        step: "picker",
        share: { kind: "files", files: files.files, text: null },
      });
    }
  });

  it("a link or text is held like files and then picks a chat: it is not refused", () => {
    const text: ReceivedShare = { kind: "text", text: "https://example.com" };
    expect(decideIntake({ received: text, lock: "locked", serving: true }).step).toBe("hold");
    expect(decideIntake({ received: text, lock: "no_lock", serving: false }).step).toBe("hold");
    expect(decideIntake({ received: text, ...open })).toEqual({
      step: "picker",
      share: { kind: "text", text: "https://example.com" },
    });
  });

  it("holds the refusal of an empty arrival too: nothing of the app speaks over a lock or a login", () => {
    const empty: ReceivedShare = { kind: "empty" };
    expect(decideIntake({ received: empty, lock: "locked", serving: true }).step).toBe("hold");
    expect(decideIntake({ received: empty, lock: "no_lock", serving: false }).step).toBe("hold");
  });

  it("refuses an arrival that holds nothing readable by name instead of opening an empty picker", () => {
    expect(decideIntake({ received: { kind: "empty" }, ...open })).toEqual({
      step: "refuse",
      received: "empty",
    });
  });

  it("appMayShow is exactly the picker's precondition", () => {
    expect(appMayShow("no_lock", true)).toBe(true);
    expect(appMayShow("unlocked", true)).toBe(true);
    expect(appMayShow("locked", true)).toBe(false);
    expect(appMayShow("resolving", true)).toBe(false);
    expect(appMayShow("unlocked", false)).toBe(false);
  });
});

describe("what arrived: receivedShareOf", () => {
  const base = { text: null, webUrl: null, type: null, meta: null };

  it("tells files, text, an empty arrival and no arrival apart", () => {
    expect(receivedShareOf({ ...base, files: null })).toBeNull();
    expect(receivedShareOf({ ...base, files: [], type: "file" })).toEqual({ kind: "empty" });
    expect(receivedShareOf({ ...base, files: null, text: "hello", type: "text" })).toEqual({
      kind: "text",
      text: "hello",
    });
    expect(
      receivedShareOf({ ...base, files: null, webUrl: "https://example.com", type: "weburl" }),
    ).toEqual({ kind: "text", text: "https://example.com" });
    // Blank text is an arrival that holds nothing, not text.
    expect(receivedShareOf({ ...base, files: null, text: "  \n", type: "text" })).toEqual({
      kind: "empty",
    });
    const got = receivedShareOf({
      ...base,
      type: "media",
      files: [
        {
          path: "file:///x.jpg",
          fileName: "x.jpg",
          mimeType: "image/jpeg",
          size: 10,
          width: 3,
          height: 4,
          duration: null,
        },
      ],
    });
    expect(got).toEqual({
      kind: "files",
      text: null,
      files: [
        {
          path: "file:///x.jpg",
          fileName: "x.jpg",
          mimeType: "image/jpeg",
          size: 10,
          width: 3,
          height: 4,
          duration: null,
        },
      ],
    });
  });
});

describe("the same three kinds the pickers produce", () => {
  it("types by mime: image, video, everything else a file (the picker's default)", () => {
    expect(sharedKindOf("image/heic")).toBe("IMAGE");
    expect(sharedKindOf("video/quicktime")).toBe("VIDEO");
    expect(sharedKindOf("application/pdf")).toBe("FILE");
    expect(sharedKindOf(null)).toBe("FILE");
  });

  it("an iOS path with and without /private is one place", () => {
    expect(comparablePath("file:///private/var/mobile/a.jpg")).toBe(
      comparablePath("/var/mobile/a.jpg"),
    );
    expect(isInside("/var/mobile/Containers/Shared/AppGroup/G", `${SHARE_ROOT}a.jpg`)).toBe(true);
    expect(isInside(SHARE_ROOT, "file:///private/var/mobile/Containers/Data/other.jpg")).toBe(
      false,
    );
    expect(isInside(SHARE_ROOT, `${SHARE_ROOT}../../escape.jpg`)).toBe(false);
  });
});

describe("a chosen chat receives the files: takeSharedFiles", () => {
  const cap = 50 * MB;

  it("stages each file in the account's documents area, never the cache, and deletes nothing it did not put down", async () => {
    const owned = file("IMG_1.jpg");
    const library = file("gallery.jpg", { path: "file:///storage/emulated/0/DCIM/gallery.jpg" });
    const { ops, files, log } = phone({ [owned.path]: 2 * MB, [library.path]: 3 * MB });
    const taken = await takeSharedFiles(
      { accountId: ACCOUNT, files: [owned, library], capBytes: cap },
      ops,
    );

    expect(taken.refusals).toEqual([]);
    expect(taken.attachments).toHaveLength(2);
    for (const a of taken.attachments) {
      expect(a.uri.startsWith(stagedShareDirFor(ACCOUNT))).toBe(true);
      expect(a.uri.startsWith("file:///docs/")).toBe(true);
      expect(a.uri.startsWith("file:///cache/")).toBe(false);
    }
    // The share's own copy MOVED (a rename, nothing through memory)...
    expect(log.some(l => l.startsWith(`move ${owned.path}`))).toBe(true);
    expect(files.has(owned.path)).toBe(false);
    // ...the person's own library file COPIED and left exactly where it was.
    expect(log.some(l => l.startsWith(`copy ${library.path}`))).toBe(true);
    expect(files.has(library.path)).toBe(true);
    expect(log.filter(l => l.startsWith("remove"))).toEqual([]);
  });

  it("builds the pending attachments with the pickers' own builders: same shape, same type mapping", async () => {
    const photo = file("p.heic", { mimeType: "image/heic", width: 30, height: 20 });
    const video = file("v.mov", {
      mimeType: "video/quicktime",
      width: 10,
      height: 5,
      duration: 4200,
    });
    const pdf = file("doc.pdf", { mimeType: "application/pdf" });
    const { ops } = phone({ [photo.path]: MB, [video.path]: 5 * MB, [pdf.path]: 123 });
    const { attachments } = await takeSharedFiles(
      { accountId: ACCOUNT, files: [photo, video, pdf], capBytes: cap },
      ops,
    );
    const [p, v, f] = attachments;

    const wantPhoto = pendingFromMedia({
      uri: p.uri,
      isVideo: false,
      mimeType: "image/heic",
      size: MB,
      width: 30,
      height: 20,
    });
    const wantVideo = pendingFromMedia({
      uri: v.uri,
      isVideo: true,
      mimeType: "video/quicktime",
      size: 5 * MB,
      width: 10,
      height: 5,
      duration: 4200,
    });
    const wantFile = pendingFromFile({
      uri: f.uri,
      mimeType: "application/pdf",
      size: 123,
      name: "doc.pdf",
    });
    const strip = ({ id: _id, ...rest }: PendingAttachment) => rest;
    expect(strip(p)).toEqual(strip(wantPhoto));
    expect(strip(v)).toEqual(strip(wantVideo));
    expect(strip(f)).toEqual(strip(wantFile));
    expect([p.type, v.type, f.type]).toEqual(["IMAGE", "VIDEO", "FILE"]);
    expect(f.name).toBe("doc.pdf");
    expect(v.duration).toBe(4200);
  });

  it("reads the size from the staged file, not from what the sender reported", async () => {
    const liar = file("big.mp4", { mimeType: "video/mp4", size: 1 });
    const { ops } = phone({ [liar.path]: cap + 1 });
    const taken = await takeSharedFiles({ accountId: ACCOUNT, files: [liar], capBytes: cap }, ops);
    expect(taken.attachments).toEqual([]);
    expect(taken.refusals).toEqual([{ kind: "too_large", count: 1, capBytes: cap }]);
  });

  it("refuses a file over the tier's cap by name, deletes its staged copy, and keeps the others", async () => {
    const small = file("s.jpg");
    const huge1 = file("h1.jpg");
    const huge2 = file("h2.jpg");
    const { ops, files } = phone({
      [small.path]: MB,
      [huge1.path]: cap + 1,
      [huge2.path]: cap + 2,
    });
    const taken = await takeSharedFiles(
      { accountId: ACCOUNT, files: [small, huge1, huge2], capBytes: cap },
      ops,
    );
    expect(taken.attachments).toHaveLength(1);
    // One refusal for the cause, counting its files (as the picker says it once).
    expect(taken.refusals).toEqual([{ kind: "too_large", count: 2, capBytes: cap }]);
    expect([...files.keys()].filter(k => k.startsWith(stagedShareDirFor(ACCOUNT)))).toHaveLength(1);
    expect(shareRefusalTexts(taken.refusals)[0]).toContain("UPL-005");
  });

  it("tells a file that is gone from one that is empty, each by name", async () => {
    const gone = file("gone.jpg");
    const empty = file("empty.jpg");
    const { ops, files } = phone({ [empty.path]: 0 });
    const taken = await takeSharedFiles(
      { accountId: ACCOUNT, files: [gone, empty], capBytes: cap },
      ops,
    );
    expect(taken.attachments).toEqual([]);
    expect(taken.refusals).toEqual([
      { kind: "unreadable", why: "missing", count: 1 },
      { kind: "unreadable", why: "empty", count: 1 },
    ]);
    expect(shareRefusalTexts(taken.refusals).every(t => t.includes("UPL-006"))).toBe(true);
    expect([...files.keys()].filter(k => k.startsWith(stagedShareDirFor(ACCOUNT)))).toEqual([]);
  });

  it("takes at most what a message holds; the rest is refused by name and deleted from where the share put it", async () => {
    const many = Array.from({ length: MAX_PENDING_ATTACHMENTS + 2 }, (_, i) => file(`m${i}.jpg`));
    const { ops, files } = phone(Object.fromEntries(many.map(f => [f.path, MB])));
    const taken = await takeSharedFiles({ accountId: ACCOUNT, files: many, capBytes: cap }, ops);
    expect(taken.attachments).toHaveLength(MAX_PENDING_ATTACHMENTS);
    expect(taken.refusals).toEqual([
      { kind: "too_many", count: 2, limit: MAX_PENDING_ATTACHMENTS },
    ]);
    expect(shareRefusalTexts(taken.refusals)[0]).toContain("SHR-002");
    // Nothing of the share is left in its inbox.
    expect([...files.keys()].filter(k => k.startsWith(SHARE_ROOT))).toEqual([]);
  });

  it("a phone that cannot write is said (UPL-007) and takes back what it had staged", async () => {
    const a = file("a.jpg");
    const { ops, files } = phone({ [a.path]: MB }, { failMoves: true });
    await expect(
      takeSharedFiles({ accountId: ACCOUNT, files: [a], capBytes: cap }, ops),
    ).rejects.toBeInstanceOf(AttachmentNotSavedError);
    expect([...files.keys()].filter(k => k.startsWith(stagedShareDirFor(ACCOUNT)))).toEqual([]);
  });

  it("discardSharedSources deletes the share's copies and never a file it does not own", async () => {
    const owned = file("o.jpg");
    const library = file("l.jpg", { path: "file:///storage/emulated/0/DCIM/l.jpg" });
    const { ops, files } = phone({ [owned.path]: 1, [library.path]: 1 });
    await discardSharedSources([owned, library], ops);
    expect(files.has(owned.path)).toBe(false);
    expect(files.has(library.path)).toBe(true);
  });
});

describe("the composer's limit: fitSharedAttachments", () => {
  const att = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      pendingFromFile({ uri: `file:///docs/${i}`, mimeType: null, size: 1, name: `f${i}` }),
    );

  it("takes what fits beside what is already in the strip and refuses the rest", () => {
    // The strip holds N-1: sharing 2 files fits 1 and refuses 1.
    const got = fitSharedAttachments({
      shared: att(2),
      alreadyPending: MAX_PENDING_ATTACHMENTS - 1,
      blocked: false,
    });
    expect(got.fitting).toHaveLength(1);
    expect(got.refused).toHaveLength(1);
    expect(got.blocked).toBe(false);
  });

  it("takes none into a full strip", () => {
    const got = fitSharedAttachments({
      shared: att(1),
      alreadyPending: MAX_PENDING_ATTACHMENTS,
      blocked: false,
    });
    expect(got.fitting).toEqual([]);
    expect(got.refused).toHaveLength(1);
  });

  it("takes none into a chat that takes no attachments, and says so", () => {
    const got = fitSharedAttachments({ shared: att(2), alreadyPending: 0, blocked: true });
    expect(got.fitting).toEqual([]);
    expect(got.refused).toHaveLength(2);
    expect(got.blocked).toBe(true);
  });

  it("the composer's hook uses it, deletes what is refused, and says each refusal by name", () => {
    const hook = read("src", "ui", "ChatInput", "useAttachmentPicker.ts");
    expect(hook).toContain("fitSharedAttachments(");
    expect(hook).toContain("discardPickedCopy(extra.uri)");
    expect(hook).toContain("shareTooManyFiles(");
    expect(hook).toContain("shareChatCannotReceive");
  });
});

describe("a shared link or text: what the composer is given", () => {
  it("a browser's 'Title\\nURL' is the text as it is; the link is never written twice", () => {
    expect(
      sharedTextOf({ text: "A page\nhttps://example.com/a", webUrl: "https://example.com/a" }),
    ).toBe("A page\nhttps://example.com/a");
  });

  it("the URL alone, or the text alone, is what arrived; a URL the text lacks follows it", () => {
    expect(sharedTextOf({ text: null, webUrl: "https://example.com" })).toBe("https://example.com");
    expect(sharedTextOf({ text: "hello", webUrl: null })).toBe("hello");
    expect(sharedTextOf({ text: "see this", webUrl: "https://example.com" })).toBe(
      "see this\nhttps://example.com",
    );
    expect(sharedTextOf({ text: " ", webUrl: undefined })).toBeNull();
  });

  it("joins what is already typed on a new line, and an empty composer takes it as it is", () => {
    expect(withSharedText("", "https://example.com")).toBe("https://example.com");
    expect(withSharedText("look:", "https://example.com")).toBe("look:\nhttps://example.com");
  });

  it("travels in the hand-over with no attachments, and a share of files carries no text", () => {
    setIncomingShare({ accountId: ACCOUNT, conversationId: "c1", attachments: [], text: "hi" });
    expect(takeIncomingShare("c1", ACCOUNT)).toMatchObject({ attachments: [], text: "hi" });
  });

  it("the composer puts it in ITS text (no second store), below what is typed, and nothing sends it", () => {
    const chatInput = read("src", "ui", "ChatInput", "ChatInput.tsx");
    expect(chatInput).toContain("withSharedText(textRef.current, share.text)");
    expect(chatInput).toContain("setText(next)");
    expect(chatInput).not.toMatch(/share\.text[\s\S]{0,200}(handleSend|runSend)/);
    // A blocked chat says so by name instead of taking it.
    expect(chatInput).toContain("shareChatCannotReceive");
    // The host never refuses text any more.
    expect(read("src", "features", "share", "ShareIntentHost.tsx")).not.toContain("NotSupported");
  });
});

describe("files shared WITH text (a caption)", () => {
  const base = { text: null, webUrl: null, type: null, meta: null };
  const photo = {
    path: "file:///x.jpg",
    fileName: "x.jpg",
    mimeType: "image/jpeg",
    size: 10,
    width: 3,
    height: 4,
    duration: null,
  };

  it("keeps both: the files as files, the text for the composer", () => {
    const got = receivedShareOf({ ...base, type: "media", files: [photo], text: "look at this" });
    expect(got).toMatchObject({ kind: "files", text: "look at this" });
    expect((got as { files: unknown[] }).files).toHaveLength(1);
    expect(receivedShareOf({ ...base, type: "media", files: [photo] })).toMatchObject({
      kind: "files",
      text: null,
    });
  });

  it("the picker verdict carries the text beside the files", () => {
    const received = receivedShareOf({ ...base, type: "media", files: [photo], text: "hi" });
    expect(decideIntake({ received, lock: "no_lock", serving: true })).toMatchObject({
      step: "picker",
      share: { kind: "files", text: "hi" },
    });
  });

  it("the hand-over carries attachments and text together, and the vendor patch delivers them", () => {
    setIncomingShare({
      accountId: ACCOUNT,
      conversationId: "c1",
      attachments: [pendingFromFile({ uri: "file:///docs/x", mimeType: null, size: 1, name: "x" })],
      text: "caption",
    });
    expect(takeIncomingShare("c1", ACCOUNT)).toMatchObject({ text: "caption" });
    const patch = read("patches", "expo-share-intent@8.0.1.patch");
    expect(patch).toContain("withCaption(intent,");
    expect(patch).toContain("sharedFiles.length === 0");
    expect(patch).toContain("text: shareIntent?.text || null");
  });
});

describe("the hand-over to the composer: incomingShare", () => {
  const share = (conversationId: string, accountId = ACCOUNT) => ({
    accountId,
    conversationId,
    attachments: [pendingFromFile({ uri: "file:///docs/x", mimeType: null, size: 1, name: "x" })],
    text: null,
  });

  it("is taken once, by the chat and the account it was staged for", () => {
    setIncomingShare(share("c1"));
    expect(takeIncomingShare("c2", ACCOUNT)).toBeNull();
    expect(takeIncomingShare("c1", "bob")).toBeNull();
    expect(takeIncomingShare("c1", ACCOUNT)?.conversationId).toBe("c1");
    expect(takeIncomingShare("c1", ACCOUNT)).toBeNull();
  });

  it("hands back a share it replaces so its files are deleted, and wakes an open composer", () => {
    let woken = 0;
    const off = subscribeIncomingShare(() => (woken += 1));
    expect(setIncomingShare(share("c1"))).toBeNull();
    const replaced = setIncomingShare(share("c2"));
    expect(replaced?.conversationId).toBe("c1");
    expect(woken).toBe(2);
    off();
    takeIncomingShare("c2", ACCOUNT);
  });
});

describe("the share reaches the composer the person is shown", () => {
  const share = () => ({
    accountId: ACCOUNT,
    conversationId: "c1",
    attachments: [pendingFromFile({ uri: "file:///docs/x", mimeType: null, size: 1, name: "x" })],
    text: null,
  });

  it("a composer that subscribed first is woken first: an open chat beneath the screen would take it", () => {
    // The hazard the focus gate closes: the same chat open twice in the stack, the
    // one beneath subscribed earlier, so it is the one that takes the share.
    const order: string[] = [];
    const offBeneath = subscribeIncomingShare(() => {
      if (takeIncomingShare("c1", ACCOUNT)) order.push("beneath");
    });
    const offShown = subscribeIncomingShare(() => {
      if (takeIncomingShare("c1", ACCOUNT)) order.push("shown");
    });
    setIncomingShare(share());
    expect(order).toEqual(["beneath"]);
    offBeneath();
    offShown();
  });

  it("only a focused composer listens and takes; the pushed one takes it when it gains focus", () => {
    const chatInput = read("src", "ui", "ChatInput", "ChatInput.tsx");
    expect(chatInput).toContain('import { useIsFocused } from "expo-router";');
    expect(chatInput).toContain("const shown = useIsFocused();");
    // The early return comes BEFORE the take and the subscription, and focus is a dependency.
    const effect = chatInput.slice(chatInput.indexOf("const shown = useIsFocused();"));
    const guard = effect.indexOf("if (!conversationId || !userId || !shown) return;");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(effect.indexOf("takeIncomingShare(conversationId, userId)"));
    expect(guard).toBeLessThan(effect.indexOf("subscribeIncomingShare(takeShare)"));
    expect(effect).toContain("[conversationId, userId, shown, addSharedAttachments, disabled]");
  });

  it("says each step of the hand-over by kind and count, never a name or a path", () => {
    const photo = {
      path: "file:///group/A1B2.jpg",
      fileName: "IMG_0001.jpg",
      mimeType: "image/jpeg",
      size: 9,
      width: null,
      height: null,
      duration: null,
    };
    expect(shareArrivalFields({ kind: "files", files: [photo, photo], text: null })).toEqual({
      kind: "files",
      files: 2,
      has_text: false,
    });
    expect(shareArrivalFields({ kind: "text", text: "https://example.com" })).toEqual({
      kind: "text",
      files: 0,
      has_text: true,
    });
    expect(
      JSON.stringify(shareArrivalFields({ kind: "files", files: [photo], text: "c" })),
    ).not.toMatch(/IMG_0001|A1B2|file:/);
    const host = read("src", "features", "share", "ShareIntentHost.tsx");
    for (const line of ['"share.arrived"', '"share.taken"', '"share.handed_over"']) {
      expect(host).toContain(line);
    }
    expect(read("src", "ui", "ChatInput", "ChatInput.tsx")).toContain('"share.composer_took"');
    // No log line of the hand-over names a file.
    for (const m of host.matchAll(/logger\.info\("share\.[a-z_]+", \{[^}]*\}/g)) {
      expect(m[0]).not.toMatch(/fileName|\.path|uri/);
    }
  });
});

describe("nothing is sent without the person's tap", () => {
  it("no file of the share reaches the outbox, a use case or an RPC", () => {
    for (const f of [
      "src/features/share/ShareIntentHost.tsx",
      "src/features/share/takeSharedFiles.ts",
      "src/features/share/shareIntake.ts",
      "src/features/share/shareFileOps.ts",
      "src/state/stores/incomingShare.ts",
    ]) {
      const src = read(...f.split("/"));
      expect(src).not.toMatch(
        /outbox|sendTextMessage|core\/use-cases|rpc\.invoke|OutboxRepository/i,
      );
    }
  });

  it("the picker hands the files to the composer and navigates; only the composer's own send path sends", () => {
    const host = read("src", "features", "share", "ShareIntentHost.tsx");
    expect(host).toContain("setIncomingShare(");
    expect(host).toContain("router.push(`/chat/${conversationId}`)");
    const chatInput = read("src", "ui", "ChatInput", "ChatInput.tsx");
    expect(chatInput).toContain("takeIncomingShare(conversationId, userId)");
    // The take puts them in the strip; the existing send handler is what sends.
    expect(chatInput).toContain("addSharedAttachments(share.attachments)");
  });
});

describe("privacy of what the share leaves behind", () => {
  it("stages under the sealed uploads' documents root and nowhere in the cache", () => {
    const paths = read("src", "shared", "mediaPaths.ts");
    expect(paths).toMatch(/stagedShareDirFor[\s\S]{0,80}outgoingRootFor\(accountId\)\}share\//);
    const ops = read("src", "features", "share", "shareFileOps.ts");
    expect(ops).toContain("stagedShareDirFor");
    // The only cache path the share names is the module's own directory (Android).
    expect([...ops.matchAll(/\$\{cache\}(\w+)/g)].map(m => m[1])).toEqual(["ShareIntent"]);
  });

  it("sweeps the inbox at launch (not on a launch that IS a share) and on every arrival, and the account's staged files once per process", () => {
    const host = read("src", "features", "share", "ShareIntentHost.tsx");
    expect(host).toContain("if (await launchShareRef.current) return;");
    expect(host).toContain("await sweepShareInbox([]);");
    expect(host).toContain("if (received) await sweepShareInbox(next);");
    expect(host).toContain("stagedSweepOnce(");
    // The Android flag is read before useShareIntent's first call clears it.
    expect(host.indexOf("launchedByShare()")).toBeLessThan(host.indexOf("useShareIntent({"));
  });

  it("an erase of the account and Forget/Vanish take the Android share directory too", () => {
    expect(read("src", "shared", "mediaPaths.ts")).toContain("`${dir}ShareIntent/`");
  });
});

describe("a share that cannot be read", () => {
  it("names an unreadable share by its cause and keeps other native errors apart", () => {
    expect(shareErrorOf("share_unreadable: SecurityException")).toEqual({
      kind: "unreadable",
      cause: "SecurityException",
    });
    expect(shareErrorOf("share_unreadable: ")).toEqual({ kind: "unreadable", cause: "unknown" });
    expect(shareErrorOf("empty uri for file sharing: android.intent.action.SEND")).toEqual({
      kind: "native",
      error: "empty uri for file sharing: android.intent.action.SEND",
    });
  });

  it("the host logs share.unreadable at info and says the item is no longer available", () => {
    const host = read("src", "features", "share", "ShareIntentHost.tsx");
    expect(host).toContain('logger.info("share.unreadable", { cause: failure.cause })');
    expect(host).toContain("shareNoLongerAvailable");
    expect(host).toContain('logger.error("share.native_error"');
  });
});
