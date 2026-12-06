/**
 * A chat video's player: the view never holds a released player, nor one with
 * no file (Pixel 10: "Cannot set prop 'player' on view
 * 'class expo.modules.video.SurfaceVideoView'" on opening a received video).
 *
 * The decrypted copy arrives asynchronously (`usePlainMedia`: null while it
 * opens). The player was built from whatever was there — a player with no
 * source went to the VideoView, and when the copy arrived `useVideoPlayer`'s
 * source change released that player DURING RENDER while the committed view
 * still held it. AttachmentVideoPlayer now mounts no player until the file
 * exists, and keys the player's component by the file, so a player is released
 * only by an unmount, after the view that held it is gone.
 *
 * expo-video is mocked with its own release rule: `useVideoPlayer` below is
 * `useReleasingSharedObject` as expo-modules-core 3.0.24 and 3.0.30 shipped it (release the
 * previous object in the render's memo when the source changes, release on
 * unmount). expo-modules-core 57 releases the replaced object in a passive effect
 * instead (useReleasingSharedObjectWithLifecycle), after the commit; the rule
 * modelled here is the stricter one, and the component must hold under it. The VideoView double marks the player it holds in a layout effect —
 * a host view is detached in the commit's mutation phase, before any passive
 * cleanup — and a release of a held player is the defect.
 *
 * Mutation check: with the previous body (`useVideoPlayer(usePlainMedia(source))`
 * and a VideoView rendered at once) the first case fails on a sourceless player
 * held by the view and the second on a release while held.
 *
 * Rendered with react-dom/client over a stub container, as
 * presence-lock-provider.test.ts does: every host component is mocked to a
 * function that renders null, so React never creates a host element.
 */
import * as React from "react";

interface FakePlayer {
  id: number;
  source: { uri: string } | null;
  released: boolean;
  release(): void;
  play: jest.Mock;
  pause: jest.Mock;
  /** media3's `getPlayWhenReady()`: what `play()` / `pause()` last set. */
  playWhenReady: boolean;
}

const mockPlayers: FakePlayer[] = [];
const mockHeld = new Set<FakePlayer>();
const mockViolations: string[] = [];
/** `playWhenReady` of each player at the moment a view was handed it. */
const mockHandedOverPlaying: boolean[] = [];
const mockPlain: { uri: string | null } = { uri: null };
const mockPlainListeners = new Set<() => void>();

jest.mock("react-native", () => ({ View: () => null }));
jest.mock("@/presentation/hooks/usePlainMedia", () => {
  const R = jest.requireActual("react") as typeof React;
  return {
    usePlainMedia: () => {
      const [, bump] = R.useReducer((n: number) => n + 1, 0);
      R.useEffect(() => {
        mockPlainListeners.add(bump);
        return () => void mockPlainListeners.delete(bump);
      }, []);
      return mockPlain.uri;
    },
  };
});
jest.mock("expo-video", () => {
  const R = jest.requireActual("react") as typeof React;
  const create = (source: string | null, setup?: (player: FakePlayer) => void): FakePlayer => {
    const player: FakePlayer = {
      id: mockPlayers.length + 1,
      source: source === null ? null : { uri: source },
      released: false,
      release() {
        if (mockHeld.has(player)) mockViolations.push(`player ${player.id} released while held`);
        player.released = true;
      },
      play: jest.fn(() => {
        player.playWhenReady = true;
      }),
      pause: jest.fn(() => {
        player.playWhenReady = false;
      }),
      playWhenReady: false,
    };
    mockPlayers.push(player);
    setup?.(player);
    return player;
  };
  // expo-modules-core 3.0.30 useReleasingSharedObject (the stricter rule), with expo-video's factory.
  function useVideoPlayer(source: string | null, setup?: (player: FakePlayer) => void): FakePlayer {
    const deps = [JSON.stringify(source === null ? null : { uri: source })];
    const objectRef = R.useRef<FakePlayer | null>(null);
    const isFastRefresh = R.useRef(false);
    const previous = R.useRef<unknown[]>(deps);
    if (objectRef.current == null) objectRef.current = create(source, setup);
    const object = R.useMemo(() => {
      let next = objectRef.current;
      const equal =
        previous.current.length === deps.length && deps.every((v, i) => v === previous.current[i]);
      if (!next || !equal) {
        objectRef.current?.release();
        next = create(source, setup);
        objectRef.current = next;
        previous.current = deps;
      }
      return next;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps);
    R.useMemo(() => {
      isFastRefresh.current = true;
    }, []);
    R.useEffect(() => {
      isFastRefresh.current = false;
      return () => {
        if (!isFastRefresh.current && objectRef.current) objectRef.current.release();
      };
    }, []);
    return object;
  }
  function VideoView({ player }: { player: FakePlayer | null }) {
    if (!player) mockViolations.push("a view rendered with no player");
    else if (player.released) mockViolations.push(`player ${player.id} handed over released`);
    else if (!player.source) mockViolations.push(`player ${player.id} has no file`);
    R.useLayoutEffect(() => {
      if (!player) return;
      mockHandedOverPlaying.push(player.playWhenReady);
      mockHeld.add(player);
      return () => void mockHeld.delete(player);
    }, [player]);
    return null;
  }
  return { useVideoPlayer, VideoView };
});

import { AttachmentVideoPlayer } from "@/ui/AttachmentBubble/AttachmentVideoPlayer";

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

let root: { render(el: React.ReactElement): void; unmount(): void };

async function render(playing = true): Promise<void> {
  await act(() =>
    root.render(
      React.createElement(AttachmentVideoPlayer, {
        source: "file:///docs/accounts/alice/media/attachments/v.bin",
        playing,
        style: null,
      }),
    ),
  );
}

async function plainCopy(uri: string | null): Promise<void> {
  mockPlain.uri = uri;
  await act(() => {
    for (const bump of [...mockPlainListeners]) bump();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockPlayers.length = 0;
  mockHeld.clear();
  mockViolations.length = 0;
  mockHandedOverPlaying.length = 0;
  mockPlain.uri = null;
  root = createRoot(fakeContainer());
});

it("builds no player and no view until the decrypted copy exists", async () => {
  await render();
  expect(mockPlayers).toEqual([]);
  expect(mockHeld.size).toBe(0);

  await plainCopy("file:///cache/plain/a.mp4");
  expect(mockPlayers.map(p => p.source)).toEqual([{ uri: "file:///cache/plain/a.mp4" }]);
  expect(mockHeld.has(mockPlayers[0])).toBe(true);
  expect(mockPlayers[0].play).toHaveBeenCalled();
  expect(mockViolations).toEqual([]);

  await act(() => root.unmount());
  expect(mockPlayers[0].released).toBe(true);
  expect(mockViolations).toEqual([]);
});

it("releases a player only after the view that held it is gone, when the file changes", async () => {
  await render();
  await plainCopy("file:///cache/plain/a.mp4");
  await plainCopy("file:///cache/plain/b.mp4");
  expect(mockPlayers.map(p => [p.source?.uri, p.released])).toEqual([
    ["file:///cache/plain/a.mp4", true],
    ["file:///cache/plain/b.mp4", false],
  ]);
  expect([...mockHeld]).toEqual([mockPlayers[1]]);

  // The copy goes (the source closed): the view goes with its player.
  await plainCopy(null);
  expect(mockPlayers[1].released).toBe(true);
  expect(mockHeld.size).toBe(0);
  expect(mockViolations).toEqual([]);
  await act(() => root.unmount());
});

it("pauses and plays the same player without building another", async () => {
  await render(true);
  await plainCopy("file:///cache/plain/a.mp4");
  await render(false);
  await render(true);
  expect(mockPlayers).toHaveLength(1);
  expect(mockPlayers[0].pause).toHaveBeenCalledTimes(1);
  expect(mockPlayers[0].playWhenReady).toBe(true);
  expect(mockViolations).toEqual([]);
  await act(() => root.unmount());
});

/*
 * Seen on a Pixel 10: the native controls stayed drawn over a playing
 * video until a tap. media3's PlayerView, on `setPlayer`, shows its controls
 * with no timeout when the player is not set to play, and a play that arrives
 * during their show animation never gives them one. The view must therefore be
 * handed a player already set to play: `play()` in `useVideoPlayer`'s setup,
 * before the commit that mounts the view, not only in the effect after it.
 *
 * MUTATION: drop the setup callback (`useVideoPlayer(uri)`, the play left to the
 * effect alone) and the first case fails: the view is handed `[false]`.
 */
it("hands the view a player already set to play, so its controls are not pinned", async () => {
  await render(true);
  await plainCopy("file:///cache/plain/a.mp4");
  expect(mockHandedOverPlaying).toEqual([true]);
  expect(mockPlayers[0].playWhenReady).toBe(true);
  expect(mockViolations).toEqual([]);
  await act(() => root.unmount());
});

it("hands the view a paused player when it is not to play", async () => {
  await render(false);
  await plainCopy("file:///cache/plain/a.mp4");
  expect(mockHandedOverPlaying).toEqual([false]);
  expect(mockPlayers[0].play).not.toHaveBeenCalled();
  await act(() => root.unmount());
});
