/**
 * The server's half of a device's mailbox, as specs of the puller and the pipeline need it
 * (selective): `mailbox.pull` by position or by seqs, and
 * `mailbox.ack` with its window, held and released seqs — validated as `mailbox-ack` validates
 * them (a malformed ack throws, so a client that sends one fails its spec) and deleted as its
 * statement deletes (tests/specs/mailbox-selective-ack-sql.test.ts runs the real one).
 */

import { RpcError } from "@/infrastructure/sync/types";

export interface ServedDeposit {
  seq: number;
  blob: string;
  deposited_min: number;
  door_kind: string;
  /** The sender's key for it; when a spec names none, one of its own per seq (`depositIdOf`). */
  deposit_id?: string;
}

/** A deposit's id as the server states it when a spec names none: 32 hex, one per seq. */
export const depositIdOf = (seq: number): string => seq.toString(16).padStart(32, "0");

/** A deposit as `mailbox.pull` states it: every one carries its id. */
const served = (d: ServedDeposit) => ({ ...d, deposit_id: d.deposit_id ?? depositIdOf(d.seq) });

export interface AckBody {
  after_seq: number;
  through_seq: number;
  held: number[];
  release: number[];
}

const MAX_LISTED = 128;
const HELD_READ_MAX = 64;

function ascendingWithin(list: unknown, lo: number, hi: number, max: number): list is number[] {
  return (
    Array.isArray(list) &&
    list.length <= max &&
    list.every(
      (s, i) => typeof s === "number" && s >= lo && s <= hi && (i === 0 || s > list[i - 1]),
    )
  );
}

export class FakeMailboxServer {
  deposits: ServedDeposit[] = [];
  prunedBelow = 0;
  readonly acks: AckBody[] = [];
  readonly heldReads: number[][] = [];
  private highest = 0;

  constructor(public mailboxId: string) {}

  get nextSeq(): number {
    for (const d of this.deposits) this.highest = Math.max(this.highest, d.seq);
    return this.highest + 1;
  }

  holds(seq: number): boolean {
    return this.deposits.some(d => d.seq === seq);
  }

  /** The answer to `op`, or undefined when it is not a mailbox op. */
  handle(op: string, payload: Record<string, unknown>): unknown {
    if (op === "mailbox.pull") {
      const next = this.nextSeq;
      if (payload.seqs !== undefined) {
        const seqs = payload.seqs;
        if (
          payload.after_seq !== undefined ||
          !ascendingWithin(seqs, 1, Number.MAX_SAFE_INTEGER, HELD_READ_MAX) ||
          seqs.length === 0
        ) {
          throw new Error("mailbox.pull: seqs");
        }
        if (seqs[seqs.length - 1] >= next) throw new Error("mailbox.pull: seqs_ahead");
        this.heldReads.push([...seqs]);
        const found = this.deposits.filter(d => seqs.includes(d.seq));
        return {
          mailbox_id: this.mailboxId,
          deposits: found.map(served),
          missing: seqs.filter(s => !found.some(d => d.seq === s)),
          pruned_below: this.prunedBelow,
          next_seq: next,
          more: false,
        };
      }
      const after = Number(payload.after_seq);
      const limit = Number(payload.limit ?? 64);
      const rest = this.deposits.filter(d => d.seq > after).sort((a, b) => a.seq - b.seq);
      return {
        mailbox_id: this.mailboxId,
        deposits: rest.slice(0, limit).map(served),
        pruned_below: this.prunedBelow,
        next_seq: next,
        more: rest.length > limit,
      };
    }
    if (op === "mailbox.ack") {
      // The window names the mailbox it was read from.
      if (typeof payload.mailbox_id !== "string") throw new Error("mailbox.ack: mailbox_id");
      if (payload.mailbox_id !== this.mailboxId) {
        throw new RpcError({
          code: "MAILBOX_REPLACED" as never,
          message: "this device's mailbox is another one now",
        });
      }
      const after = payload.after_seq;
      const through = payload.through_seq;
      if (typeof through !== "number" || through < 1) throw new Error("mailbox.ack: through_seq");
      if (typeof after !== "number" || after < 0 || after > through) {
        throw new Error("mailbox.ack: after_seq");
      }
      if (!ascendingWithin(payload.held, after + 1, through, MAX_LISTED)) {
        throw new Error("mailbox.ack: held");
      }
      if (!ascendingWithin(payload.release, 1, after, MAX_LISTED)) {
        throw new Error("mailbox.ack: release");
      }
      if (through >= this.nextSeq) throw new Error("mailbox.ack: ack_ahead");
      const held = payload.held;
      const release = payload.release;
      this.acks.push({ after_seq: after, through_seq: through, held, release });
      const before = this.deposits.length;
      this.deposits = this.deposits.filter(
        d =>
          !(
            (d.seq > after && d.seq <= through && !held.includes(d.seq)) ||
            release.includes(d.seq)
          ),
      );
      return { deleted: before - this.deposits.length };
    }
    return undefined;
  }
}
