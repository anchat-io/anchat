/**
 * How a photo of a profile's Media tab loads by itself once its tile is on screen, as the
 * chat's photos do. Pure of React, so the rules are pinned by a spec.
 *
 * The tiles drew only what this phone already held; every other photo stayed a grey tile
 * until a tap. Now a photo tile on screen whose file is not here loads it through the chat's
 * own step (`fetchAttachmentFile`, the one the tap uses): the same file of the same chat,
 * fetched the way the chat fetches it when the photo scrolls into view. What that fetch asks
 * on its way is the chat's too: a row without usable fetch caps asks for fresh ones, as the
 * chat's photo does. Only the trigger is new, so the load is held to what the chat's list
 * window holds it to: only the tiles on screen, a few at a time (`LoadSlots`).
 *
 * A tile's load outlives the tile (`ProfileMediaLoadStore`, one per profile screen): the
 * strip re-cutting its columns when a photo arrives, a switch of tab or a lock remounts the
 * tiles, and a remounted tile finds its attempt where it was, so "one attempt per tile" holds
 * across remounts and a fetch on its way is joined, never started twice. The screen hears
 * what tries a load again (the connection, the history opening, fresh caps), so a tile away
 * when it happened tries again in its next turn.
 *
 * How each attempt settles is the chat's collage rule (`TileLoads`), one entry per tile:
 *  - one attempt per tile and inputs; nothing starts it again by itself but the event that
 *    changes its answer: the connection coming back for a transport that was down, the
 *    unlock for a history the lock held, fresh fetch caps for a tile that wanted them;
 *  - the connection being down is waiting, not failed: no spinner, no loop;
 *  - any other failure waits for a tap, and the tap opens the file as it always did;
 *  - a file the network released is drawn released, and is never fetched.
 *
 * Only a photo: a video keeps the chat's thumbnail and downloads on a tap; a file row never
 * loads by itself. A download is not tried before the storage client exists (the tap says
 * "Just a moment" then; a load by itself just leaves the tile as it is until it does).
 */

import { AttachmentNotFetchableError } from "@/ui/AttachmentFile/fetchAttachmentFile";
import { shownUriOf, type TileState } from "@/ui/AttachmentGrid/tileLoads";

export type ProfileAttachmentFile =
  | { kind: "looking" }
  | { kind: "held"; uri: string }
  | { kind: "absent" }
  | { kind: "released" }
  | { kind: "lookup_failed" };

/** Whether a tile loads its file by itself now. */
export function autoLoadWanted(input: {
  /** The tile's column has come on screen. */
  onScreen: boolean;
  /** The row's `attachment_type`. */
  type: string;
  /** What the lookup found. */
  file: ProfileAttachmentFile["kind"];
  /** `useStorageReadyGate().ready`. */
  storageReady: boolean;
}): boolean {
  return input.onScreen && input.type === "IMAGE" && input.file === "absent" && input.storageReady;
}

/**
 * What a tile knows of its file, the lookup's answer and the load's together: a file the
 * load brought is held; one the download found released is released. Anything else the
 * load met (on its way, waiting, failed) leaves the lookup's answer as it was.
 */
export function withAutoLoad(
  file: ProfileAttachmentFile,
  load: TileState | undefined,
): ProfileAttachmentFile {
  if (file.kind !== "absent") return file;
  const uri = shownUriOf(load);
  if (uri !== undefined) return { kind: "held", uri };
  if (load?.kind === "released") return { kind: "released" };
  return file;
}

/**
 * The load `TileLoads` runs for a tile: the fetch's file, or null when the row names no
 * stored file or no key (nothing to load from, which is not a failure). Every other throw is
 * passed on as it came, for `TileLoads` to name.
 */
export function pictureLoad(fetch: () => Promise<string>): () => Promise<string | null> {
  return async () => {
    try {
      return await fetch();
    } catch (err) {
      if (err instanceof AttachmentNotFetchableError) return null;
      throw err;
    }
  };
}

/**
 * One fetch of a tile's file at a time: a tap while the load is on its way (or a load while
 * the tap's fetch is) waits for the same fetch, never a second download of the same file
 * into the same place.
 */
export function oneFetchAtATime<T>(): (run: () => Promise<T>) => Promise<T> {
  let current: Promise<T> | null = null;
  return run => {
    if (current) return current;
    const started = run().finally(() => {
      if (current === started) current = null;
    });
    current = started;
    return started;
  };
}

/** How many photos of a profile load by themselves at once: a column. */
export const PROFILE_MEDIA_LOADS_AT_ONCE = 3;

/**
 * At most `max` loads at once; the rest wait their turn in the order they asked. A load that
 * has not started yet is withdrawn when its tile leaves the screen, so a fast scroll starts
 * only what stays in view. A started load runs to its end.
 */
export class LoadSlots {
  private readonly running = new Set<string>();
  private readonly queue = new Map<string, () => void>();

  constructor(private readonly max: number) {}

  /**
   * Starts `start` now if a slot is free, else when one frees. `start` must end in `done(id)`.
   * Returns the withdrawal of a load not started yet (nothing once it has started).
   */
  want(id: string, start: () => void): () => void {
    if (this.running.has(id)) return () => {};
    if (this.running.size < this.max) {
      this.running.add(id);
      start();
      return () => {};
    }
    this.queue.delete(id);
    this.queue.set(id, start);
    return () => {
      if (this.queue.get(id) === start) this.queue.delete(id);
    };
  }

  /** The load of `id` has settled: its slot goes to the next waiting one. */
  done(id: string): void {
    if (!this.running.delete(id)) return;
    while (this.running.size < this.max && this.queue.size > 0) {
      const [next, start] = this.queue.entries().next().value as [string, () => void];
      this.queue.delete(next);
      this.running.add(next);
      start();
    }
  }

  get runningCount(): number {
    return this.running.size;
  }

  get waitingCount(): number {
    return this.queue.size;
  }
}

/** What the turn of a tile reads of its load: `TileLoads`. */
export interface SlotLoads {
  request(id: string, signature: string): void;
  retry(id: string): void;
  capsArrived(id: string): void;
  stateOf(id: string): { kind: string } | undefined;
  subscribe(listener: () => void): () => void;
}

/**
 * A tile's turn to load by itself: when a slot is free, `begin` runs, and the slot is held
 * until the attempt it started settles, whether or not the tile is still mounted. A turn that
 * starts nothing frees its slot at once. Returns the withdrawal of a turn not started yet.
 */
export function loadInSlot(
  slots: LoadSlots,
  loads: SlotLoads,
  id: string,
  begin: () => void,
): () => void {
  return slots.want(id, () => {
    begin();
    if (loads.stateOf(id)?.kind !== "loading") {
      slots.done(id);
      return;
    }
    const off = loads.subscribe(() => {
      if (loads.stateOf(id)?.kind === "loading") return;
      off();
      slots.done(id);
    });
  });
}

/**
 * The loads of one profile screen's tiles, kept by attachment id for as long as the screen:
 * a remounted tile finds its own load and its one fetch again (`tile`), and every tile shares
 * the same slots.
 *
 * What changes a load's answer is heard here, by the screen, not by the tiles: the
 * connection coming back, the history opening, fresh fetch caps on a row. A tile that is not
 * mounted, or not on screen, when it happens does not miss it: the screen keeps it, and the
 * tile's next turn (`takeTurn`) tries its waiting load again, or its load that failed for want
 * of caps, once, in its turn like any other load. Nothing restarts outside the slots.
 */
export class ProfileMediaLoadStore {
  readonly slots = new LoadSlots(PROFILE_MEDIA_LOADS_AT_ONCE);
  private readonly tiles = new Map<string, unknown>();
  private readonly fetches = new Map<
    string,
    { signature: string; run: (run: () => Promise<string>) => Promise<string> }
  >();
  /** How many times the connection came back or the history opened. */
  private wakes = 0;
  /** The `wakes` a tile's last attempt started at. */
  private readonly startedAt = new Map<string, number>();
  /** Tiles whose row got fresh fetch caps since their last attempt. */
  private readonly capsFor = new Set<string>();
  private readonly capsListeners = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  /** The tile's own entry, made once by `make`. */
  tile<T>(id: string, make: () => T): T {
    if (!this.tiles.has(id)) this.tiles.set(id, make());
    return this.tiles.get(id) as T;
  }

  /** The tile's one fetch at a time (`oneFetchAtATime`) for these inputs; new inputs, a new one. */
  fetchOf(id: string, signature: string): (run: () => Promise<string>) => Promise<string> {
    const held = this.fetches.get(id);
    if (held && held.signature === signature) return held.run;
    const run = oneFetchAtATime<string>();
    this.fetches.set(id, { signature, run });
    return run;
  }

  /** The connection came back (the storage gate's epoch). */
  connectionRestored(): void {
    this.wakes++;
    this.changed();
  }

  /** The account's history opened. */
  historyUnlocked(): void {
    this.wakes++;
    this.changed();
  }

  /** Fresh fetch caps were kept on this tile's row. */
  capsArrived(id: string): void {
    this.capsFor.add(id);
    this.changed();
  }

  /** Listens for a tile's fresh caps for as long as the screen, once per tile. */
  keepCapsListener(id: string, listen: () => () => void): void {
    if (!this.capsListeners.has(id)) this.capsListeners.set(id, listen());
  }

  /** The screen went away: its listeners end. */
  dispose(): void {
    for (const off of this.capsListeners.values()) off();
    this.capsListeners.clear();
  }

  /**
   * A tile's turn: new inputs are a new load; for the same inputs, a waiting load is tried
   * again once the connection came back or the history opened since it started, and a load
   * that failed for want of caps once fresh ones arrived. Anything else starts nothing.
   */
  takeTurn(loads: SlotLoads, id: string, signature: string): void {
    loads.request(id, signature);
    if (loads.stateOf(id)?.kind !== "loading") {
      const state = loads.stateOf(id)?.kind;
      if (state === "waiting" && this.wakes > (this.startedAt.get(id) ?? this.wakes)) {
        loads.retry(id);
      } else if (state === "failed" && this.capsFor.has(id)) {
        loads.capsArrived(id);
      }
    }
    this.capsFor.delete(id);
    if (loads.stateOf(id)?.kind === "loading") this.startedAt.set(id, this.wakes);
  }

  /** Changes whenever something the tiles' turns read changes. */
  getRevision = (): number => this.revision;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private changed(): void {
    this.revision++;
    for (const listener of [...this.listeners]) listener();
  }
}
