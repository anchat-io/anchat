/**
 * How each tile of a collage loads, and what asks it to load again. Pure of React, so the rules are pinned by a spec.
 *
 * The grid kept its in-flight and loaded sets as STATE and its loader as a
 * `useCallback` over them. A failure's `finally` shrank the in-flight set, which
 * changed the loader's identity, which re-ran the effect that starts loads, which
 * started the same load again at once. Offline that is a tight loop (3680
 * `Error loading image` in a minute, a re-render per turn: the tiles flickered),
 * and the failure was only a `console.error`, so "waiting for the network" and
 * "will never open" were the same endless spinner.
 *
 * Here a tile has one entry that outlives renders, and four states for four facts:
 *
 *   loading   an attempt is in the air. A tile that was already drawn keeps its
 *             picture (`uri`) while new inputs load: the sender's own tile is
 *             loaded from its own copy at the tap, and its row changes under it
 *             when the file is stored (the stored id, then the server's echo).
 *             Dropping the picture there put a spinner, then a fresh decrypt, in
 *             place of the photo once per tile: the collage flashed tile by tile.
 *   loaded    the picture is on the device.
 *   empty     nothing to load from (no stored file, no key): nothing failed.
 *   waiting   the transport was down (`isTransportDown`): the connection coming
 *             back is what changes it, so only `connectionRestored` tries it again.
 *   failed    anything else: the storage refused, the file does not open, the key
 *             is not here. Only the person's tap tries it again — and, for a tile
 *             whose fetch caps had expired (`caps_wanted`), fresh caps
 *             arriving on its row (`capsArrived`).
 *
 * `request` never starts a tile that has an entry for the same inputs, whatever
 * state it is in, so a re-render, a new array of the same attachments or an
 * unrelated state change cannot start a second attempt. No timer anywhere.
 */

import type { AttachmentMetadata } from "@/services/AttachmentService";
import { isTransportDown } from "@/shared/transportDown";
import {
  classifyMediaLoadFailure,
  rearms,
  retriesOnTap,
  type MediaLoadFailure,
} from "@/shared/mediaLoadFailure";

export type TileState =
  | { kind: "loading"; uri?: string }
  | { kind: "loaded"; uri: string }
  | { kind: "empty" }
  | { kind: "waiting" }
  /** The storage network no longer holds the file: not a failure, never tried again. */
  | { kind: "released" }
  | { kind: "failed"; failure: MediaLoadFailure };

/** Every input the load reads: a tile whose signature changed is loaded afresh. */
export function tileSignature(a: AttachmentMetadata): string {
  return [a.local_uri ?? "", a.encrypted_file_url ?? "", a.encryption_key ?? ""].join("|");
}

/** The picture a tile draws in this state: the loaded one, or the one kept while it loads again. */
export function shownUriOf(state: TileState | undefined): string | undefined {
  if (state?.kind === "loaded") return state.uri;
  if (state?.kind === "loading") return state.uri;
  return undefined;
}

export interface TileLoadHooks {
  /** A tile entered `waiting` (not on every retry of one already waiting): log it, once per outage. */
  waitingOffline(id: string, err: unknown): void;
  /** A tile entered `failed`. */
  failed(id: string, failure: MediaLoadFailure, err: unknown): void;
}

interface Entry {
  /** The inputs the load reads; a tile whose inputs changed is a new load. */
  signature: string;
  state: TileState;
  /** Identifies the attempt in the air, so a superseded attempt's answer is dropped. */
  attempt: number;
}

export class TileLoads {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private attempts = 0;
  private revision = 0;

  /**
   * @param load - the uri of the picture, or null when there is nothing to load it from.
   *               Throws what the transfer threw.
   */
  constructor(
    private readonly load: (id: string) => Promise<string | null>,
    private readonly hooks: TileLoadHooks,
  ) {}

  stateOf(id: string): TileState | undefined {
    return this.entries.get(id)?.state;
  }

  /** Changes on every state change; what `useSyncExternalStore` compares. */
  getRevision = (): number => this.revision;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Starts the tile unless it already has an entry for these inputs. */
  request(id: string, signature: string): void {
    const entry = this.entries.get(id);
    if (entry && entry.signature === signature) return;
    this.start(id, signature, false);
  }

  /** The person's tap: tries a failed or waiting tile once more. */
  retry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || (entry.state.kind !== "failed" && entry.state.kind !== "waiting")) return;
    this.start(id, entry.signature, entry.state.kind === "waiting");
  }

  /** The connection came back: every waiting tile, once. A failed one is not touched. */
  connectionRestored(): void {
    for (const [id, entry] of [...this.entries]) {
      if (entry.state.kind === "waiting") this.start(id, entry.signature, true);
    }
  }

  /** The account's history opened (`history_unlocked`): every waiting tile, once. */
  historyUnlocked(): void {
    for (const [id, entry] of [...this.entries]) {
      if (entry.state.kind === "waiting") this.start(id, entry.signature, true);
    }
  }

  /**
   * Fresh fetch caps were kept on this tile's row (`attachmentCapsArrived`): the tile that failed
   * for want of them (`caps_wanted`) is tried again, once. Nothing else is touched.
   */
  capsArrived(id: string): void {
    const entry = this.entries.get(id);
    if (entry?.state.kind !== "failed" || !rearms(entry.state.failure.kind, "caps_arrived")) return;
    this.start(id, entry.signature, false);
  }

  /** Whether a tap on this tile can change anything. */
  static retryable(state: TileState | undefined): boolean {
    if (!state) return false;
    if (state.kind === "waiting") return true;
    return state.kind === "failed" && retriesOnTap(state.failure.kind);
  }

  private start(id: string, signature: string, wasWaiting: boolean): void {
    const attempt = ++this.attempts;
    const shown = shownUriOf(this.entries.get(id)?.state);
    this.entries.set(id, {
      signature,
      state: shown === undefined ? { kind: "loading" } : { kind: "loading", uri: shown },
      attempt,
    });
    this.changed();
    this.load(id).then(
      uri => this.settle(id, attempt, uri === null ? { kind: "empty" } : { kind: "loaded", uri }),
      err => {
        if (this.entries.get(id)?.attempt !== attempt) return;
        if (isTransportDown(err)) {
          if (!wasWaiting) this.hooks.waitingOffline(id, err);
          this.settle(id, attempt, { kind: "waiting" });
          return;
        }
        const failure = classifyMediaLoadFailure(err);
        // The device is locked: nothing is wrong with the file. It waits,
        // drawn as waiting (never "failed"), and loads again at the unlock (`historyUnlocked`).
        if (failure.kind === "locked") {
          this.settle(id, attempt, { kind: "waiting" });
          return;
        }
        // Released: the download said it once, at info, and kept it on a DM's row;
        // the tile draws nothing to retry and logs no error.
        if (failure.kind === "released") {
          this.settle(id, attempt, { kind: "released" });
          return;
        }
        this.hooks.failed(id, failure, err);
        this.settle(id, attempt, { kind: "failed", failure });
      },
    );
  }

  private settle(id: string, attempt: number, state: TileState): void {
    const entry = this.entries.get(id);
    if (!entry || entry.attempt !== attempt) return;
    entry.state = state;
    this.changed();
  }

  private changed(): void {
    this.revision++;
    for (const listener of [...this.listeners]) listener();
  }
}
