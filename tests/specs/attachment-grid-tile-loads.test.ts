/**
 * How the tiles of a collage load, and what loads them again.
 *
 * The grid's loader was a `useCallback` over the in-flight and loaded STATE; a
 * failure shrank the in-flight set, the loader's identity changed, the effect
 * that starts loads ran again and started the same load at once: offline, 3680
 * `Error loading image` in a minute and a re-render per turn (the flicker), with
 * a failure that was only a `console.error`, so waiting for the network and never
 * opening were one endless spinner.
 *
 * Pinned here: a tile is attempted once until something that changes it happens
 * (the connection coming back for a transport failure, a tap for a failure), a
 * re-ask of the same tile starts nothing, and the two facts are two states.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NetworkError, SDKError } from "@orama-network/orama";

import { isTransportDown } from "@/shared/transportDown";
import { MediaKeyMissingError } from "@/shared/mediaLoadFailure";
import { onConnectionRestored } from "@/shared/connectionRestored";
import { TileLoads, type TileLoadHooks } from "@/ui/AttachmentGrid/tileLoads";
import { FetchCapsWantedError } from "@/data/crypto/v2/fetchCaps";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

const offline = () => new NetworkError("Unable to resolve host", "NETWORK_ERROR");

function harness(load: (id: string) => Promise<string | null>) {
  const waiting: string[] = [];
  const failed: string[] = [];
  const hooks: TileLoadHooks = {
    waitingOffline: id => void waiting.push(id),
    failed: id => void failed.push(id),
  };
  const calls: string[] = [];
  const tiles = new TileLoads(id => {
    calls.push(id);
    return load(id);
  }, hooks);
  return { tiles, calls, waiting, failed };
}

describe("isTransportDown", () => {
  it("is the transport's NETWORK_ERROR and nothing else", () => {
    expect(isTransportDown(offline())).toBe(true);
    expect(isTransportDown(new NetworkError("aborted", "ABORTED"))).toBe(false);
    expect(isTransportDown(SDKError.fromResponse(404, {}))).toBe(false);
    expect(isTransportDown(new Error("Unable to resolve host"))).toBe(false);
  });
});

describe("offline: one attempt per tile", () => {
  it("does not load a waiting tile again, however often it is asked", async () => {
    // MUTATION: `request` without its `entry.signature === signature` guard
    // starts the tile on every ask, and every settle asks again — the loop.
    const { tiles, calls } = harness(async () => {
      throw offline();
    });
    for (let i = 0; i < 9; i++) tiles.request("a", "sig");
    await settle();
    for (let i = 0; i < 9; i++) tiles.request("a", "sig");
    await settle();
    expect(calls).toEqual(["a"]);
    expect(tiles.stateOf("a")).toEqual({ kind: "waiting" });
  });

  it("logs the outage once per tile, as the waiting fact and not as a failure", async () => {
    const { tiles, waiting, failed } = harness(async () => {
      throw offline();
    });
    tiles.request("a", "s");
    tiles.request("b", "s");
    await settle();
    tiles.connectionRestored(); // comes back, still offline: the same outage
    await settle();
    expect(waiting).toEqual(["a", "b"]);
    expect(failed).toEqual([]);
  });

  it("does not start a tile that is still loading, or asked again by an unrelated re-render", async () => {
    let finish!: (uri: string) => void;
    const { tiles, calls } = harness(() => new Promise(resolve => (finish = resolve)));
    tiles.request("a", "s");
    tiles.request("a", "s");
    expect(calls).toEqual(["a"]);
    expect(tiles.stateOf("a")).toEqual({ kind: "loading" });
    finish("file:///a");
    await settle();
    tiles.request("a", "s");
    expect(calls).toEqual(["a"]);
    expect(tiles.stateOf("a")).toEqual({ kind: "loaded", uri: "file:///a" });
  });

  it("starts a tile afresh when what it loads from changed", async () => {
    const { tiles, calls } = harness(async () => null);
    tiles.request("a", "pending-own-copy");
    await settle();
    expect(tiles.stateOf("a")).toEqual({ kind: "empty" });
    tiles.request("a", "stored");
    expect(calls).toEqual(["a", "a"]);
  });
});

describe("reconnect: one retry", () => {
  it("retries every waiting tile once when the connection comes back", async () => {
    let up = false;
    const { tiles, calls } = harness(async id => {
      if (!up) throw offline();
      return `file:///${id}`;
    });
    tiles.request("a", "s");
    tiles.request("b", "s");
    await settle();
    expect(calls).toEqual(["a", "b"]);

    up = true;
    tiles.connectionRestored();
    await settle();
    expect(calls).toEqual(["a", "b", "a", "b"]);
    expect(tiles.stateOf("a")).toEqual({ kind: "loaded", uri: "file:///a" });

    tiles.connectionRestored(); // loaded tiles are not touched
    await settle();
    expect(calls).toHaveLength(4);
  });

  it("asks only on a transition into connected, from the state it is in now", () => {
    let handler!: (state: string) => void;
    const source = {
      getConnectionState: () => "disconnected",
      onStateChange: (h: (state: string) => void) => {
        handler = h;
        return () => undefined;
      },
    };
    const restored = jest.fn();
    onConnectionRestored(source, restored);
    handler("connecting");
    expect(restored).not.toHaveBeenCalled();
    handler("connected");
    handler("connected");
    expect(restored).toHaveBeenCalledTimes(1);
    handler("disconnected");
    handler("connected");
    expect(restored).toHaveBeenCalledTimes(2);

    // Subscribing while connected arms nothing.
    const live = { ...source, getConnectionState: () => "connected" };
    const second = jest.fn();
    onConnectionRestored(live, second);
    handler("connected");
    expect(second).not.toHaveBeenCalled();
  });
});

describe("any other error: failed, no loop", () => {
  it("is failed once, never retried by a reconnect, retried by a tap", async () => {
    let refuse = true;
    const { tiles, calls, failed } = harness(async () => {
      if (refuse) throw SDKError.fromResponse(500, { error: "boom" });
      return "file:///a";
    });
    tiles.request("a", "s");
    await settle();
    expect(tiles.stateOf("a")?.kind).toBe("failed");
    expect(failed).toEqual(["a"]);

    tiles.request("a", "s");
    tiles.connectionRestored();
    await settle();
    expect(calls).toEqual(["a"]);

    refuse = false;
    expect(TileLoads.retryable(tiles.stateOf("a"))).toBe(true);
    tiles.retry("a");
    await settle();
    expect(calls).toEqual(["a", "a"]);
    expect(tiles.stateOf("a")).toEqual({ kind: "loaded", uri: "file:///a" });
  });

  it("names a key this device lacks as a failure, and tells a file that can never open from one that may", async () => {
    const { tiles } = harness(async () => {
      throw new MediaKeyMissingError(3);
    });
    tiles.request("a", "s");
    await settle();
    const state = tiles.stateOf("a");
    expect(state).toEqual({
      kind: "failed",
      failure: expect.objectContaining({ kind: "missing_key" }),
    });
    expect(TileLoads.retryable(state)).toBe(true);
    expect(
      TileLoads.retryable({ kind: "failed", failure: { kind: "older_version", detail: "" } }),
    ).toBe(false);
    expect(TileLoads.retryable({ kind: "loaded", uri: "x" })).toBe(false);
  });

  it("does not let a superseded attempt's answer overwrite the newer one", async () => {
    const resolvers: Array<(uri: string) => void> = [];
    const { tiles } = harness(() => new Promise(resolve => resolvers.push(resolve)));
    tiles.request("a", "old");
    tiles.request("a", "new");
    resolvers[0]("file:///old");
    await settle();
    expect(tiles.stateOf("a")).toEqual({ kind: "loading" });
    resolvers[1]("file:///new");
    await settle();
    expect(tiles.stateOf("a")).toEqual({ kind: "loaded", uri: "file:///new" });
  });
});

describe("fresh fetch caps: the tile that waited for them, once", () => {
  it("re-arms a caps_wanted tile on caps arriving, and nothing else", async () => {
    let caps = false;
    const { tiles, calls } = harness(async id => {
      if (id === "a" && !caps) throw new FetchCapsWantedError("a", "absent");
      if (id === "b") throw new MediaKeyMissingError(2);
      return `file:///${id}`;
    });
    tiles.request("a", "sa");
    tiles.request("b", "sb");
    await settle();
    expect(tiles.stateOf("a")).toMatchObject({ kind: "failed", failure: { kind: "caps_wanted" } });
    caps = true;
    // MUTATION: the grid never told — a collage waits for a tap the bubble never needs.
    tiles.capsArrived("a");
    tiles.capsArrived("b");
    await settle();
    expect(tiles.stateOf("a")).toEqual({ kind: "loaded", uri: "file:///a" });
    // A key this device lacks is not what caps bring.
    expect(calls.filter(c => c === "b")).toHaveLength(1);
    tiles.capsArrived("a");
    expect(calls.filter(c => c === "a")).toHaveLength(2);
  });

  it("the grid, the document and the memo views listen for them, as the image's bubble does", () => {
    for (const file of [
      "src/ui/AttachmentGrid/AttachmentGrid.tsx",
      "src/ui/DocumentBubble/DocumentBubble.tsx",
      "src/features/chats/hooks/useMemoAudioPlayer.ts",
    ]) {
      const src = read(file);
      expect([file, src.includes("attachmentCapsArrived(")]).toEqual([file, true]);
    }
    expect(read("src/ui/AttachmentGrid/AttachmentGrid.tsx")).toContain("tiles.capsArrived(id)");
    for (const file of [
      "src/ui/DocumentBubble/DocumentBubble.tsx",
      "src/features/chats/hooks/useMemoAudioPlayer.ts",
    ]) {
      expect(read(file)).toContain('rearms(failureKind.current, "caps_arrived")');
    }
  });
});

describe("the grid and the service", () => {
  const grid = read("src/ui/AttachmentGrid/AttachmentGrid.tsx");

  it("keeps in-flight and loaded sets out of state and the start effect on the attachments alone", () => {
    // MUTATION: `useState<Set<string>>` for loading and a loader in the effect's deps — the loop.
    expect(grid).not.toMatch(/useState<(Set|Map)</);
    expect(grid).not.toMatch(/loadingImages|loadedImages/);
    expect(grid).toMatch(/\}, \[attachments, tiles\]\);/);
    expect(grid).not.toMatch(/console\./);
  });

  it("asks the connection signal the avatars use, never a timer", () => {
    expect(grid).toContain("onConnectionRestored(infra.rpc");
    expect(grid).not.toMatch(/setTimeout\([^)]*\b(retry|request|connectionRestored)/);
    expect(read("src/ui/AttachmentGrid/tileLoads.ts")).not.toMatch(/setTimeout|setInterval/);
  });

  it("logs a transport-down download as info and any other as an error", () => {
    const service = read("src/services/AttachmentService.ts");
    expect(service).toMatch(
      /if \(isTransportDown\(error\)\) \{\s*logger\.info\("attachment\.download_waiting_offline"/,
    );
    expect(service).toMatch(/\} else \{\s*logger\.error\("attachment\.download_failed"/);
  });
});
