/**
 * A profile's Media tab loads its photos by itself once their tiles are on screen, as the
 * chat does when they come into view, through the chat's own fetch and the chat's collage
 * rule: one attempt per tile and inputs, waiting out the connection without a loop, a
 * failure left to the tap, a released file never fetched, a video or a file never loaded by
 * itself, nothing loaded before its column comes on screen, a few loads at a time, a tile
 * scrolled away before its turn never loaded, and a tile's load kept across remounts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NetworkError } from "@orama-network/orama";

import { FetchCapsWantedError } from "@/data/crypto/v2/fetchCaps";

jest.mock("expo-file-system/legacy", () => ({ getInfoAsync: jest.fn() }));
jest.mock("@/shared/attachmentCache", () => ({
  getCachedAttachmentUri: jest.fn(),
  cacheAttachment: jest.fn(),
}));
jest.mock("@/shared/attachmentKeys", () => ({ resolveAttachmentKeys: jest.fn() }));
jest.mock("@/services/AttachmentService", () => ({ downloadAttachmentInto: jest.fn() }));

import { columnsOnScreen } from "@/features/profile/components/mediaColumns";
import {
  autoLoadWanted,
  loadInSlot,
  LoadSlots,
  oneFetchAtATime,
  PROFILE_MEDIA_LOADS_AT_ONCE,
  ProfileMediaLoadStore,
  pictureLoad,
  withAutoLoad,
  type ProfileAttachmentFile,
} from "@/features/profile/hooks/profileMediaLoad";
import {
  AttachmentNotFetchableError,
  AttachmentReleasedError,
} from "@/ui/AttachmentFile/fetchAttachmentFile";
import { TileLoads, type TileState } from "@/ui/AttachmentGrid/tileLoads";

const read = (rel: string) => readFileSync(join(__dirname, "..", "..", "src", rel), "utf8");
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const offline = () => new NetworkError("Unable to resolve host", "NETWORK_ERROR");

describe("which columns of the strip are on screen", () => {
  // A panel 393 wide, three columns of 131.
  it("the first three at rest, the next as a scroll brings any of it in", () => {
    expect(columnsOnScreen(0, 393, 131)).toEqual({ first: 0, end: 3 });
    expect(columnsOnScreen(10, 393, 131)).toEqual({ first: 0, end: 4 });
    expect(columnsOnScreen(131 * 2, 393, 131)).toEqual({ first: 2, end: 5 });
  });

  it("a column scrolled out of view is no longer on screen", () => {
    // MUTATION: a window that only grows — a fast scroll loads every column it passed.
    expect(columnsOnScreen(131 * 10 + 5, 393, 131)).toEqual({ first: 10, end: 14 });
    expect(columnsOnScreen(131 * 10 + 5, 393, 131).first).toBeGreaterThan(0);
  });

  it("a column of which only a rounding has shown is not on screen", () => {
    // MUTATION: no half-pixel allowance — the fourth column loads at rest.
    expect(columnsOnScreen(0.3, 393, 131)).toEqual({ first: 0, end: 3 });
    expect(columnsOnScreen(131 - 0.3, 393, 131).first).toBe(1);
  });

  it("nothing before the panel is measured; an overscroll is the edge", () => {
    expect(columnsOnScreen(0, 0, 131)).toEqual({ first: 0, end: 0 });
    expect(columnsOnScreen(0, 393, 0)).toEqual({ first: 0, end: 0 });
    expect(columnsOnScreen(Number.NaN, 393, 131)).toEqual({ first: 0, end: 0 });
    expect(columnsOnScreen(-40, 393, 131)).toEqual({ first: 0, end: 3 });
  });
});

describe("a few loads at a time", () => {
  it("at most a column at once; the rest wait their turn, in order", () => {
    const slots = new LoadSlots(PROFILE_MEDIA_LOADS_AT_ONCE);
    const started: string[] = [];
    for (const id of ["a", "b", "c", "d", "e"]) slots.want(id, () => void started.push(id));
    expect(PROFILE_MEDIA_LOADS_AT_ONCE).toBe(3);
    expect(started).toEqual(["a", "b", "c"]);
    expect(slots.waitingCount).toBe(2);
    slots.done("b");
    expect(started).toEqual(["a", "b", "c", "d"]);
    slots.done("a");
    slots.done("c");
    expect(started).toEqual(["a", "b", "c", "d", "e"]);
    expect(slots.runningCount).toBe(2);
  });

  it("a tile scrolled away before its turn is never started", () => {
    // MUTATION: no withdrawal — a fling starts every photo it passed.
    const slots = new LoadSlots(1);
    const started: string[] = [];
    slots.want("a", () => void started.push("a"));
    const withdrawB = slots.want("b", () => void started.push("b"));
    slots.want("c", () => void started.push("c"));
    withdrawB();
    slots.done("a");
    expect(started).toEqual(["a", "c"]);
  });

  it("asking again for a load on its way starts nothing; done for an unknown id frees nothing", () => {
    const slots = new LoadSlots(2);
    const start = jest.fn();
    slots.want("a", start);
    slots.want("a", start);
    expect(start).toHaveBeenCalledTimes(1);
    slots.done("zzz");
    expect(slots.runningCount).toBe(1);
  });
});

describe("a tile's load holds its slot until it settles", () => {
  function deferred() {
    let resolve!: (v: string) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("the next tile starts only when one settles, whether loaded or failed", async () => {
    const pending = new Map<string, ReturnType<typeof deferred>>();
    // One TileLoads per id, as the screen keeps them.
    const per = new Map<string, TileLoads>();
    const of = (id: string) => {
      if (!per.has(id)) {
        const d = deferred();
        pending.set(id, d);
        per.set(
          id,
          new TileLoads(
            pictureLoad(() => d.promise),
            { waitingOffline: () => {}, failed: () => {} },
          ),
        );
      }
      return per.get(id)!;
    };
    const slots = new LoadSlots(2);
    for (const id of ["a", "b", "c"])
      loadInSlot(slots, of(id), id, () => of(id).request(id, "sig"));
    expect(of("a").stateOf("a")?.kind).toBe("loading");
    expect(of("b").stateOf("b")?.kind).toBe("loading");
    expect(of("c").stateOf("c")).toBeUndefined();
    pending.get("a")!.reject(new Error("gateway 502"));
    await settle();
    expect(of("c").stateOf("c")?.kind).toBe("loading");
    pending.get("b")!.resolve("file:///m/b");
    pending.get("c")!.resolve("file:///m/c");
    await settle();
    expect(slots.runningCount).toBe(0);
  });

  it("a tile already tried frees its turn at once and starts nothing", async () => {
    const fetch = jest.fn(() => Promise.resolve("file:///m/a"));
    const loads = new TileLoads(pictureLoad(fetch), { waitingOffline: () => {}, failed: () => {} });
    const slots = new LoadSlots(1);
    loadInSlot(slots, loads, "a", () => loads.request("a", "sig"));
    await settle();
    expect(slots.runningCount).toBe(0);
    loadInSlot(slots, loads, "a", () => loads.request("a", "sig"));
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(slots.runningCount).toBe(0);
  });
});

describe("a tile's load outlives the tile", () => {
  it("a remounted tile finds its load and its fetch where they were", () => {
    // MUTATION: an entry per mount — a new photo or a tab switch loads every tile again.
    const store = new ProfileMediaLoadStore();
    const make = jest.fn(() => ({ n: 1 }));
    const first = store.tile("a", make);
    expect(store.tile("a", make)).toBe(first);
    expect(make).toHaveBeenCalledTimes(1);
    expect(store.tile("b", make)).not.toBe(first);
    const fetchA = store.fetchOf("a", "sig");
    expect(store.fetchOf("a", "sig")).toBe(fetchA);
    expect(store.fetchOf("a", "sig2")).not.toBe(fetchA);
  });

  it("a fetch on its way is joined by the remounted tile, never started twice", async () => {
    const store = new ProfileMediaLoadStore();
    let resolve!: (v: string) => void;
    const run = jest.fn(() => new Promise<string>(res => (resolve = res)));
    const before = store.fetchOf("a", "sig")(run);
    const after = store.fetchOf("a", "sig")(run);
    resolve("file:///m/a");
    await expect(after).resolves.toBe("file:///m/a");
    await expect(before).resolves.toBe("file:///m/a");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("which tile loads by itself", () => {
  const base = { onScreen: true, type: "IMAGE", file: "absent" as const, storageReady: true };

  it("a photo on screen that this phone does not hold, once the storage client exists", () => {
    expect(autoLoadWanted(base)).toBe(true);
  });

  it("never a video or a file: the chat's thumbnail and the tap", () => {
    // MUTATION: the type left out — every video on screen downloads in full.
    expect(autoLoadWanted({ ...base, type: "VIDEO" })).toBe(false);
    expect(autoLoadWanted({ ...base, type: "FILE" })).toBe(false);
  });

  it("never off screen, never before the storage client, never a file held, released or unknown", () => {
    expect(autoLoadWanted({ ...base, onScreen: false })).toBe(false);
    // MUTATION: the gate left out — the load throws "not ready" and the tile fails.
    expect(autoLoadWanted({ ...base, storageReady: false })).toBe(false);
    for (const file of ["looking", "held", "released", "lookup_failed"] as const) {
      expect(autoLoadWanted({ ...base, file })).toBe(false);
    }
  });
});

describe("what a tile draws of the lookup and the load together", () => {
  const absent: ProfileAttachmentFile = { kind: "absent" };

  it("a photo the load brought is held, and drawn", () => {
    expect(withAutoLoad(absent, { kind: "loaded", uri: "file:///m/a" })).toEqual({
      kind: "held",
      uri: "file:///m/a",
    });
  });

  it("a file the download found released is drawn released", () => {
    expect(withAutoLoad(absent, { kind: "released" })).toEqual({ kind: "released" });
  });

  it("on its way, waiting, failed or with nothing to load from, the tile stays as it was", () => {
    const states: TileState[] = [
      { kind: "loading" },
      { kind: "waiting" },
      { kind: "empty" },
      { kind: "failed", failure: { kind: "no_connection", detail: "x" } },
      { kind: "failed", failure: { kind: "damaged", detail: "x" } },
    ];
    // MUTATION: a failed load drawn released — the tap that could open it says it is gone.
    for (const state of states) expect(withAutoLoad(absent, state)).toEqual(absent);
    expect(withAutoLoad(absent, undefined)).toEqual(absent);
  });

  it("what the lookup or a tap settled is never overruled by the load", () => {
    const held: ProfileAttachmentFile = { kind: "held", uri: "file:///m/tap" };
    expect(withAutoLoad(held, { kind: "loaded", uri: "file:///m/a" })).toBe(held);
    expect(withAutoLoad({ kind: "released" }, { kind: "loaded", uri: "u" })).toEqual({
      kind: "released",
    });
    expect(withAutoLoad({ kind: "looking" }, { kind: "loaded", uri: "u" })).toEqual({
      kind: "looking",
    });
  });
});

describe("the load is the tap's fetch", () => {
  it("a row with no stored file or no key is nothing to load, not a failure", async () => {
    // MUTATION: every throw passed on — a row with nothing stored is logged as failed.
    const load = pictureLoad(() => Promise.reject(new AttachmentNotFetchableError()));
    await expect(load()).resolves.toBeNull();
  });

  it("every other throw is passed on as it came", async () => {
    const err = offline();
    // MUTATION: every throw swallowed — offline is drawn as nothing to load.
    await expect(pictureLoad(() => Promise.reject(err))()).rejects.toBe(err);
    await expect(pictureLoad(() => Promise.resolve("file:///m/a"))()).resolves.toBe("file:///m/a");
  });

  it("one fetch at a time: a tap during the load waits for the same download", async () => {
    const one = oneFetchAtATime<string>();
    let finish!: (uri: string) => void;
    const run = jest.fn(() => new Promise<string>(resolve => (finish = resolve)));
    const byItself = one(run);
    const tap = one(run);
    // MUTATION: a fresh run per caller — two downloads write the same file at once.
    expect(run).toHaveBeenCalledTimes(1);
    finish("file:///m/a");
    await expect(byItself).resolves.toBe("file:///m/a");
    await expect(tap).resolves.toBe("file:///m/a");
    // Settled, the next asks afresh (the tap's lookup sees a copy pruned since).
    void one(run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("a failed fetch is everyone's, and the next one starts afresh", async () => {
    const one = oneFetchAtATime<string>();
    const err = offline();
    const run = jest.fn(() => Promise.reject(err));
    const a = one(run);
    const b = one(run);
    await expect(a).rejects.toBe(err);
    await expect(b).rejects.toBe(err);
    expect(run).toHaveBeenCalledTimes(1);
    await expect(one(run)).rejects.toBe(err);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("what tries a load again reaches a tile in its turn, whenever it comes", () => {
  function screen(fetch: () => Promise<string>) {
    const calls = jest.fn(fetch);
    const loads = new TileLoads(pictureLoad(calls), { waitingOffline: () => {}, failed: () => {} });
    const store = new ProfileMediaLoadStore();
    const turn = () => loadInSlot(store.slots, loads, "a", () => store.takeTurn(loads, "a", "sig"));
    return { calls, loads, store, turn };
  }

  it("a waiting tile away when the connection came back tries again in its next turn", async () => {
    // MUTATION: the event heard only by mounted tiles — the remounted photo stays grey.
    const { calls, loads, store, turn } = screen(() => Promise.reject(offline()));
    turn();
    await settle();
    expect(loads.stateOf("a")).toEqual({ kind: "waiting" });
    store.connectionRestored();
    // Nothing restarts by itself: only a turn, through the slots.
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
    // Once per event: another turn with no new event starts nothing.
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("the history opening wakes a waiting tile the same way", async () => {
    const { calls, store, turn } = screen(() => Promise.reject(offline()));
    turn();
    await settle();
    store.historyUnlocked();
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("an event before the attempt started does not count for it", async () => {
    const { calls, store, turn } = screen(() => Promise.reject(offline()));
    store.connectionRestored();
    turn();
    await settle();
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("a load that failed for want of caps tries again once fresh caps came, in its turn", async () => {
    // MUTATION: the caps heard only while the tile is on screen — it stays failed.
    const { calls, loads, store, turn } = screen(() =>
      Promise.reject(new FetchCapsWantedError("a", "absent")),
    );
    turn();
    await settle();
    expect(loads.stateOf("a")?.kind).toBe("failed");
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
    store.capsArrived("a");
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("a failure for any other reason waits for a tap, whatever comes", async () => {
    const { calls, store, turn } = screen(() => Promise.reject(new Error("gateway 502")));
    turn();
    await settle();
    store.connectionRestored();
    store.historyUnlocked();
    turn();
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("the screen's listeners for fresh caps are kept once per tile and end with the screen", () => {
    const store = new ProfileMediaLoadStore();
    const off = jest.fn();
    const listen = jest.fn(() => off);
    store.keepCapsListener("a", listen);
    store.keepCapsListener("a", listen);
    expect(listen).toHaveBeenCalledTimes(1);
    store.dispose();
    expect(off).toHaveBeenCalledTimes(1);
  });
});

describe("the chat's collage rule over the profile's load", () => {
  function tile(fetch: () => Promise<string>) {
    const calls = jest.fn(fetch);
    const failed: string[] = [];
    const loads = new TileLoads(pictureLoad(calls), {
      waitingOffline: () => {},
      failed: (_id, failure) => void failed.push(failure.kind),
    });
    return { loads, calls, failed };
  }

  it("offline: one attempt, waiting (no spinner), no loop; the connection back tries once", async () => {
    const { loads, calls, failed } = tile(() => Promise.reject(offline()));
    loads.request("a", "sig");
    await settle();
    expect(loads.stateOf("a")).toEqual({ kind: "waiting" });
    // The tile asks again on every render: nothing starts.
    for (let i = 0; i < 5; i++) loads.request("a", "sig");
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(failed).toEqual([]);
    loads.connectionRestored();
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("a failure stays failed until a tap; nothing tries it by itself", async () => {
    const { loads, calls, failed } = tile(() => Promise.reject(new Error("gateway 502")));
    loads.request("a", "sig");
    await settle();
    expect(loads.stateOf("a")?.kind).toBe("failed");
    expect(failed).toEqual(["no_connection"]);
    loads.request("a", "sig");
    loads.historyUnlocked();
    await settle();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("a file the download found released is released, logged as nothing", async () => {
    const { loads, failed } = tile(() => Promise.reject(new AttachmentReleasedError()));
    loads.request("a", "sig");
    await settle();
    expect(loads.stateOf("a")).toEqual({ kind: "released" });
    expect(failed).toEqual([]);
  });

  it("a row with nothing stored is empty, not failed", async () => {
    const { loads, failed } = tile(() => Promise.reject(new AttachmentNotFetchableError()));
    loads.request("a", "sig");
    await settle();
    expect(loads.stateOf("a")).toEqual({ kind: "empty" });
    expect(failed).toEqual([]);
  });

  it("new inputs on the row are a new load", async () => {
    const { loads, calls } = tile(() => Promise.resolve("file:///m/a"));
    loads.request("a", "sig1");
    await settle();
    loads.request("a", "sig1");
    loads.request("a", "sig2");
    await settle();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(loads.stateOf("a")).toEqual({ kind: "loaded", uri: "file:///m/a" });
  });
});

describe("the wiring", () => {
  const tabs = read("features/profile/components/FriendSharedTabs.tsx");
  const hook = read("features/profile/hooks/useProfileAttachment.ts");

  it("a media tile loads by itself only for a photo whose column has come on screen", () => {
    // MUTATION: every tile on load — the whole strip downloads at once.
    expect(tabs).toMatch(/onScreen=\{index >= first && index < end\}/);
    expect(tabs).toMatch(/\{ autoLoad: isImage && onScreen \}/);
    expect(tabs).toMatch(/onScroll=\{e => \{[\s\S]{0,200}columnsOnScreen\(/);
    // Columns keyed by place: a new photo re-cuts them without remounting every tile.
    expect(tabs).toMatch(/<View key=\{index\} style=\{\{ width: columnWidth \}\}>/);
    expect(tabs).not.toMatch(/key=\{column\[0\]/);
    // A file row never loads by itself.
    const fileRow = tabs.slice(
      tabs.indexOf("function FileRow"),
      tabs.indexOf("function GroupsPanel"),
    );
    expect(fileRow).toMatch(
      /useProfileAttachment\(\s*item,\s*owner\.conversationId,\s*owner\.userId,\s*\)/,
    );
  });

  it("the load runs through the tap's own fetch, never a copy of the download", () => {
    expect(hook).toMatch(/fetchAttachmentFile\(\{/);
    expect(hook).toMatch(/new TileLoads\(\s*pictureLoad\(\(\) => fetchRef\.current\(\)\)/);
    expect(hook).toMatch(/tile\.fetchRef\.current = fetchFile;/);
    expect(hook).not.toMatch(/cacheAttachment\(|downloadAttachmentInto\(|resolveAttachmentKeys\(/);
  });

  it("a load by itself says nothing on screen: every alert is the tap's", () => {
    const open = hook.slice(hook.indexOf("const open = useCallback"));
    const before = hook.slice(
      hook.indexOf("export function useProfileAttachment("),
      hook.indexOf("const open = useCallback"),
    );
    // MUTATION: an alert from the load — "Could not open photo" pops up by itself.
    expect(before).toMatch(/new TileLoads\(/);
    expect(before).not.toMatch(/showAlert\(|sayOpenFailed\(/);
    expect(open).toMatch(/showAlert\(/);
  });

  it("the load asks only when wanted, after the screen's work, and logs no ids", () => {
    expect(hook).toMatch(
      /const wanted = autoLoadWanted\(\{\s*onScreen: autoLoad,\s*type: row\.attachment_type,\s*file: lookedUp\.kind,\s*storageReady,\s*\}\);/,
    );
    expect(hook).toMatch(
      /runAfterInteractions\(\(\) => \{\s*withdraw = loadInSlot\(store\.slots, loads, id, \(\) =>\s*store\.takeTurn\(loads, id, signature\),?\s*\);/,
    );
    // MUTATION: no withdrawal on leaving the screen — a fling queues every photo it passed.
    expect(hook).toMatch(/handle\.cancel\(\);\s*withdraw\(\);/);
    expect(hook).toMatch(
      /logger\.warn\("profile\.attachment_load_failed", \{ kind: failure\.kind \}\)/,
    );
  });

  it("the screen keeps the loads; a tile shares them, keeping its own only outside a screen", () => {
    // MUTATION: a store per tile — every remount starts its load again.
    expect(tabs).toMatch(
      /const \[mediaLoads\] = useState\(\(\) => new ProfileMediaLoadStore\(\)\)/,
    );
    expect(tabs).toMatch(/<ProfileMediaLoadsContext\.Provider value=\{mediaLoads\}>/);
    expect(hook).toMatch(/const provided = useContext\(ProfileMediaLoadsContext\);/);
    expect(hook).toMatch(
      /const store = provided \?\? \(ownRef\.current as ProfileMediaLoadStore\);/,
    );
    // Never a new store during render: a new one per render would reload every tile.
    expect(hook).not.toMatch(/\?\? new ProfileMediaLoadStore\(\)/);
    expect(hook).toMatch(/store\.tile\(id, /);
    expect(hook).toMatch(/store\.fetchOf\(id, signature\)/);
  });

  it("the screen hears what tries a load again; a change re-runs the turns on screen", () => {
    // MUTATION: no retry when the connection comes back — offline tiles wait forever.
    expect(tabs).toMatch(/if \(readyEpoch > 0\) mediaLoads\.connectionRestored\(\);/);
    expect(tabs).toMatch(/historyOpenings\.onOpened\(\(\) => mediaLoads\.historyUnlocked\(\)\)/);
    expect(tabs).toMatch(/\(\) => mediaLoads\.dispose\(\)/);
    // MUTATION: no caps listener — a tile that wanted fresh caps never loads.
    expect(hook).toMatch(
      /infra\.emitter\.on\(attachmentCapsArrived\(id\), \(\) => store\.capsArrived\(id\)\)/,
    );
    expect(hook).toMatch(/\[wanted, storeRevision, loadKind, store, loads, id, signature\]/);
    // Nothing restarts a load outside a turn.
    expect(hook).not.toMatch(/loads\.(connectionRestored|historyUnlocked|capsArrived)\(/);
  });

  it("the tabs hear the history opening once, for all their rows", () => {
    expect(tabs).toMatch(/<HistoryOpeningsContext\.Provider value=\{historyOpenings\}>/);
    expect(hook).toMatch(/useOnHistoryOpened\(\(\) => ownStore\?\.historyUnlocked\(\)\)/);
  });
});
