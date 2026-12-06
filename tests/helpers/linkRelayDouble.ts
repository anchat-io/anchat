/**
 * An in-memory `link.relay` and a clock for the link machines' specs.
 *
 * The relay keeps the server's rules (`serverless/link-relay`, held by
 * `link-relay-sql.test.ts`): first writer wins a slot, the same bytes again are
 * a retry, slot i only after slot i−1, slots 1-3 erased by a put of slot 4 and
 * 1-4 by slot 5, one answer for an unknown rendezvous and a wrong auth.
 * The clock is virtual: a sleep advances it and resolves on the next tick, so a
 * machine that polls once a second runs its minutes in milliseconds.
 */
import { DeviceLinkError, type LinkSlot } from "@/data/crypto/v2/deviceLink";
import {
  linkAbortReason,
  type LinkRelay,
  type LinkTimer,
  type LinkTokenWire,
} from "@/core/use-cases/deviceLink/linkRelay";
import { sha256 } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";

export interface RelayDouble extends LinkRelay {
  /** rv_id hex → slots (blob hex; "" once erased). */
  rendezvous: Map<string, { authHash: string; slots: Map<number, { blob: string; hash: string }> }>;
  tokens: LinkTokenWire[];
  /** Every put, in order, with its outcome. */
  puts: Array<{ slot: number; ok: boolean }>;
  /** Write a slot as someone else would (a second writer who saw the QR). */
  inject(rvIdHex: string, slot: LinkSlot, blob: Uint8Array): void;
  slot(rvIdHex: string, slot: LinkSlot): Uint8Array | null;
  onlyRendezvous(): string;
}

export function relayDouble(): RelayDouble {
  const rendezvous: RelayDouble["rendezvous"] = new Map();
  const tokens: LinkTokenWire[] = [];
  const puts: RelayDouble["puts"] = [];
  const at = (rvId: Uint8Array, auth: Uint8Array) => {
    const r = rendezvous.get(toHex(rvId));
    if (!r || r.authHash !== toHex(sha256(auth))) {
      throw new DeviceLinkError("link-rendezvous-gone", null, "rendezvous_unknown");
    }
    return r;
  };
  const write = (
    r: { slots: Map<number, { blob: string; hash: string }> },
    slot: number,
    blob: Uint8Array,
  ) => {
    const hash = toHex(sha256(blob));
    const held = r.slots.get(slot);
    if (held) {
      if (held.hash === hash) return;
      throw new DeviceLinkError("link-slot-taken", null, "slot_taken");
    }
    if (slot > 1 && !r.slots.has(slot - 1)) throw new Error("slot_out_of_order");
    r.slots.set(slot, { blob: toHex(blob), hash });
    const erase = slot === 4 ? [1, 2, 3] : slot === 5 ? [1, 2, 3, 4] : [];
    for (const i of erase) {
      const s = r.slots.get(i);
      if (s) r.slots.set(i, { blob: "", hash: s.hash });
    }
  };
  return {
    rendezvous,
    tokens,
    puts,
    async open({ rvId, authHash, token }) {
      tokens.push(token);
      rendezvous.set(toHex(rvId), { authHash: toHex(authHash), slots: new Map() });
      return { expiresAtMs: Date.now() + 300_000 };
    },
    async put({ rvId, auth, slot, blob }) {
      try {
        if (blob.length !== 4096) throw new Error("blob_size");
        write(at(rvId, auth), slot, blob);
        puts.push({ slot, ok: true });
      } catch (e) {
        puts.push({ slot, ok: false });
        throw e;
      }
    },
    async get({ rvId, auth, afterSlot }) {
      const r = at(rvId, auth);
      return [...r.slots.entries()]
        .filter(([i, s]) => i > afterSlot && s.blob !== "")
        .sort(([a], [b]) => a - b)
        .map(([i, s]) => ({
          slot: i as LinkSlot,
          blob: Uint8Array.from(Buffer.from(s.blob, "hex")),
        }));
    },
    inject(rvIdHex, slot, blob) {
      const r = rendezvous.get(rvIdHex);
      if (!r) throw new Error("no such rendezvous");
      write(r, slot, blob);
    },
    slot(rvIdHex, slot) {
      const s = rendezvous.get(rvIdHex)?.slots.get(slot);
      return s && s.blob !== "" ? Uint8Array.from(Buffer.from(s.blob, "hex")) : null;
    },
    onlyRendezvous() {
      const ids = [...rendezvous.keys()];
      if (ids.length !== 1) throw new Error(`${ids.length} rendezvous`);
      return ids[0];
    },
  };
}

/**
 * A virtual clock. A short sleep (a poll, a backoff: under 10 s) moves it forward
 * and resolves on the next macrotask; a long one (a deadline, the 30 s of
 * "Finishing…") waits until `advance` brings the clock to it, so a spec decides
 * when a long wait has passed.
 */
export function virtualTimer(startMs = Date.parse("2026-11-20T10:00:00.000Z")): LinkTimer & {
  advance(ms: number): void;
} {
  let now = startMs;
  const parked: Array<{ due: number; resolve: () => void }> = [];
  return {
    nowMs: () => now,
    advance(ms) {
      now += ms;
      for (const p of parked.splice(0)) {
        if (p.due <= now) p.resolve();
        else parked.push(p);
      }
    },
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(linkAbortReason(signal));
          return;
        }
        const onAbort = () => {
          const i = parked.findIndex(p => p.resolve === done);
          if (i >= 0) parked.splice(i, 1);
          if (signal) reject(linkAbortReason(signal));
        };
        const done = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (ms >= 10_000) {
          parked.push({ due: now + ms, resolve: done });
          return;
        }
        setImmediate(() => {
          if (signal?.aborted) return;
          now += ms;
          done();
        });
      }),
  };
}

/** Resolve once `pred` holds, letting the machines' ticks run (bounded). */
export async function until(pred: () => boolean, ticks = 5_000): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    if (pred()) return;
    await new Promise(r => setImmediate(r));
  }
  throw new Error("condition never held");
}
