/**
 * Reaching a private group's members: slots and boxes.
 *
 * THE SLOT'S PROFILE KEY MOVES WITHOUT THE SET MOVING. The slot carries the
 * member's profile key for this group (`profile`), and that key changes when the
 * member's profile key rotates and when a block is made or lifted inside the
 * group. Each write records what it carried (`profile_stamp`), and a slot whose
 * stamp is no longer what it would carry is written again (`slotStale`): a
 * rewrite inside a generation is an ordinary slot write — the put count and the
 * slot_seq go up, and a reader takes it as it takes any newer slot.
 *
 * THE SLOT. Each member has one per set generation, written by any of its devices:
 * `slot_seq = (keys_rev, n)`, its account, key counter, roster head (a cross-check, never
 * an anchor), devices and profile, signed by a listed device, sealed under `state_key[g]`.
 * A reader accepts a slot in the door-proving order (`introDoorVerifier.proveDoor`):
 *   1. the `I_acct` the log records for the account, and the token map naming its row;
 *   2. the roster through the live door the member handed this account (`door.keys`), or
 *      nothing yet (a box arrives first);
 *   3. the signing device and every listed device in that roster;
 *   4. a member at the head, its key counter the recorded one;
 *   5. the current or previous generation, the row's own token;
 *   6. `slot_seq` above the highest accepted, the slot receipt matching;
 *   7. the roster at least the newest held (`GROUP_SLOT_ROSTER_STALE`).
 *
 * BOXES (rows of their own). A door box goes to a co-member when
 * the pair is not connected both ways (this account holds no live door from it, or the
 * co-member has named no live door of ours as held — its stated door); a rejoin box, from an admin's device, to a member whose doors to it lapsed
 * (never to a blocked, removed or non-member account, nor to the owner). Every owed box is
 * re-minted on the 3-day door epoch, after every rekey, and as soon as the door it carries
 * was revoked (it is no longer on the pair's record, `handedDoorLive`). A box's door is proved by
 * `door.keys` under the sender's pinned `I_acct` before anything goes through it.
 *
 * WAKES (`glog.slot`). A pass that adopted a co-member's door, or put a door box for
 * a co-member it can reach, deposits `glog.slot` to it at once: that co-member runs its own pass
 * (`GroupLogRuntime`'s handler) and opens the box, so the pair is connected both ways without
 * waiting for a daily read. A pass adopts only a door it did not hold, so wakes end.
 */

import {
  CryptoCoreError,
  glogMemberKeys,
  glogTokenSign,
  sha256,
  type SealOpenKey,
} from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { boxPutMessage, slotMessage, slotReceiptMessage } from "@/data/crypto/v2/glogWire";
import {
  compareSlotSeq,
  type SlotSeq,
  openDoorBox,
  openRejoinBox,
  openSlot,
  rejoinPubMessage,
  sealDoorBox,
  sealRejoinBox,
  sealSlot,
  slotDeviceMessage,
  type BoxDoor,
  type RejoinBox,
  type SignedSlot,
} from "@/data/crypto/v2/glogMember";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import {
  AccountIdentityLockedError,
  type AccountSigner,
} from "@/data/crypto/v2/accountIdentityStore";
import { groupLogControlFields } from "./control";
import {
  emptyPeer,
  type GroupLogStore,
  type LogState,
  type MySlotRow,
  type PeerRow,
} from "./GroupLogStore";
import type { DeviceSigner, GroupPeerPort, OwnRosterSource } from "./ports";
import {
  GLOG_SLOT_GET_MAX,
  GlogRefusal,
  GlogSlotStaleError,
  type GlogSlotIndexAnswer,
  type GlogTokenSource,
  type GroupLogTransport,
} from "./transport";

/** The door renewal epoch (`deliveryTiming.ts` `DOOR_EPOCH_MS`): a box's door is re-minted after it. */
export const BOX_DOOR_EPOCH_MS = 3 * 86_400_000;

export interface GroupLogReachDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  store: GroupLogStore;
  transport: GroupLogTransport;
  tokens: GlogTokenSource;
  peers: GroupPeerPort;
  roster: OwnRosterSource;
  device: DeviceSigner;
  /** The account identity: a rejoin box is signed with its secret, unsealed for the pass. */
  identity: AccountSigner;
  selfUserId: string;
  receiptKeys: () => Uint8Array[];
  /**
   * The member's profile key for ONE group, carried in its slot (`encodeSlotProfile`,
   * opaque here), and a stamp that names what the bytes carry without carrying it:
   * two answers with the same stamp are the same slot content.
   */
  profile: (conv: string) => Promise<{ bytes: Uint8Array; stamp: string }>;
  /**
   * A co-member's slot was accepted (the door-proving order passed): its profile key is handed over in
   * the slot's transaction; `after` runs once that transaction committed.
   */
  onPeerProfile: (accountId: string, profile: Uint8Array, tx: Tx) => Promise<{ after: () => void }>;
  /**
   * The signing key of ANOTHER device of this account, from this account's verified
   * roster and the credential it commits to: what a slot a sibling wrote is checked
   * under before its number counts (`standing`). `removed`: the roster listed the
   * device once and no longer does. `unknown`: no roster this device holds ever
   * listed it (its own view may be behind). `unavailable`: listed, its key not to be
   * had now. Asked outside any transaction: it may read the network.
   */
  ownDeviceKey: (deviceId: string) => Promise<OwnDeviceKey>;
  nowMs: () => number;
}

export type OwnDeviceKey =
  | { kind: "key"; key: Uint8Array }
  | { kind: "removed" }
  | { kind: "unknown" }
  | { kind: "unavailable" };

export type SlotVerdict =
  | "accepted"
  | "GROUP_SLOT_AWAITING_DOOR"
  | "GROUP_SLOT_TOKEN_MISMATCH"
  | "GROUP_SLOT_KEY_MISMATCH"
  | "GROUP_SLOT_DEVICE_UNKNOWN"
  | "GROUP_SLOT_SIGNATURE"
  | "GROUP_SLOT_NOT_MEMBER"
  | "GROUP_SLOT_KEY_COUNTER"
  | "GROUP_SLOT_GENERATION"
  | "GROUP_SLOT_SEQ_OLD"
  | "GROUP_SLOT_RECEIPT"
  | "GROUP_SLOT_ROSTER_STALE"
  | "GROUP_SLOT_UNREADABLE"
  /** The log ended or lost its head while the member's roster was fetched: nothing to accept. */
  | "GROUP_SLOT_LOG_NOT_LIVE";

export interface ReachReport {
  slotWritten: boolean;
  boxesPut: number;
  /** The accounts a box was put for this pass. */
  boxesFor: Array<{ accountId: string; kind: "door" | "rejoin" }>;
  /** The co-members this pass sent `glog.slot` to. */
  woken: string[];
  doorsAdopted: string[];
  slots: Array<{ accountId: string; verdict: SlotVerdict }>;
  keysRevoked: string[];
  /** Steps a refusal by name ended (read again, then the next pass). */
  refused: string[];
  /**
   * The pass left nothing a later pass over the same server state would do differently: no step
   * refused, every slot and box it asked for came, every slot it fetched was accepted or refused
   * for good, every box that opened for this account gave a door held or adopted, and every write
   * it owed landed. What lets the caller keep the log's change mark (`indexMarks`).
   */
  settled: boolean;
  /**
   * The change mark of every index answer the pass got (null for one that named none), and
   * whether it read both indexes. Read with the rows they came with, so a mark here is never
   * newer than what the pass judged.
   */
  indexMarks: { marks: Array<Uint8Array | null>; slotIndexRead: boolean; boxIndexRead: boolean };
  /**
   * The group's `reach_epoch` as the pass's first transaction read it: a mark is kept for the
   * pass only while it still stands (`GroupLogStore.putReachMark`).
   */
  epoch: number;
}

/**
 * Slot verdicts a later pass over the same server state reaches again whatever this device
 * receives meanwhile: decided before any network proof, on what the log and this device's own
 * rows say. Any other verdict waits on something that may come (a door, a roster, a key).
 */
const SETTLED_SLOT_VERDICTS: ReadonlySet<SlotVerdict> = new Set<SlotVerdict>([
  "accepted",
  "GROUP_SLOT_TOKEN_MISMATCH",
  "GROUP_SLOT_NOT_MEMBER",
  "GROUP_SLOT_KEY_COUNTER",
  "GROUP_SLOT_GENERATION",
  "GROUP_SLOT_SEQ_OLD",
]);

/** What one pass noted as it went: what it left unsettled, and its index answers' marks. */
interface PassNotes {
  unsettled: string[];
  marks: Array<Uint8Array | null>;
  slotIndexRead: boolean;
  boxIndexRead: boolean;
}

const eq = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean =>
  !!a && !!b && constantTimeEqual(a, b);

/** A box this device owes a member in one pass. */
interface OwedBox {
  account: string;
  kind: "door" | "rejoin";
  boxPub?: Uint8Array;
  rejoin?: { x25519: Uint8Array; mlkem: Uint8Array };
}

interface Ctx {
  s: LogState;
  stateKey: Uint8Array;
  rM: Uint8Array;
  tokenSeed: Uint8Array;
  tokenPub: Uint8Array;
  keyCounter: number;
  keysRev: number;
  admin: boolean;
}

export class GroupLogReach {
  constructor(private readonly deps: GroupLogReachDeps) {}

  /** What this device writes with: the current generation's key and its token, or why not. */
  private async ctx(conv: string, tx: Tx): Promise<Ctx | string> {
    const st = this.deps.store;
    const s = await st.load(conv, tx);
    if (!s || s.state !== "live") return "GROUP_LOG_NOT_LIVE";
    if (s.setGen === null || s.mode === "awaiting") return "GROUP_LOG_NO_BASE";
    const k = (await st.genKeys(conv, tx)).get(s.setGen);
    if (!k || !k.rM || k.tokenBase !== "member" || k.keyCounter === null)
      return "GROUP_LOG_NO_TOKEN";
    const sec = (await st.secrets(conv, tx)).find(
      x => x.kind === "member" && x.keyCounter === k.keyCounter,
    );
    const mine = (await st.memberKeys(conv, tx)).get(this.deps.selfUserId);
    if (!sec || !mine) return "GROUP_LOG_NO_TOKEN";
    const base = glogMemberKeys(sec.secret).tokenBase;
    return {
      s,
      stateKey: k.stateKey,
      rM: k.rM,
      tokenSeed: base.seed,
      tokenPub: k.tokenPub!,
      keyCounter: k.keyCounter,
      keysRev: mine.keysRev,
      admin: !!k.adminSecret,
    };
  }

  // ── writing ───────────────────────────────────────────────────────────────

  /**
   * Write this account's slot for the current generation, ABOVE WHATEVER STANDS.
   *
   * The slot is the account's — one row per generation, written by any of its
   * devices — and a reader takes a slot only when its slot_seq is above the highest
   * it accepted from that account (`judgeSlot`). A device that counted from its own
   * last write alone wrote, after a sibling had written more often, a slot every
   * reader refused as old, over the sibling's good one. So the number is taken from
   * what stands on the server (`standing`): the account's own row of this generation
   * and of the one before, read and verified as a reader verifies it, and the write
   * goes at the highest of those and this device's own last, plus one.
   *
   * THE PUT IS A COMPARE-AND-SET on the row's put count, which the server holds
   * (`GLOG_SLOT_STALE` names the count that stands). Two devices that read the same
   * standing slot build the same number; one put lands, the other is refused, reads
   * what stands now and builds above it. A refused put is never sent again with the
   * number it was built with.
   * MUTATION: the same blob put again at the new count — two devices land one
   *   slot_seq, and the second is refused by every reader that took the first.
   *
   * A standing slot that cannot be judged NOW (its blob not served, its signing
   * device's key not to be had) makes the write WAIT, by name: the slot stays owed
   * (`slotStale`) and the next pass writes it. A number is never guessed.
   */
  async writeSlot(
    conv: string,
    index?: GlogSlotIndexAnswer,
    notes?: PassNotes,
  ): Promise<"written" | string> {
    let idx = index ?? null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const prep = await this.deps.db.runInTransaction(async tx => {
        const c = await this.ctx(conv, tx);
        if (typeof c === "string") return c;
        const st = this.deps.store;
        const gens = [c.s.setGen!, c.s.setGen! - 1];
        const keys = await st.genKeys(conv, tx);
        const mine = new Map<number, MySlotRow | null>();
        for (const g of gens) mine.set(g, await st.mySlot(conv, g, tx));
        return { c, last: await st.lastMySlot(conv, tx), keys, mine };
      });
      if (typeof prep === "string") return prep;
      const { c } = prep;
      if (!idx) {
        idx = await this.deps.transport.slotIndex({
          logId: c.s.logId,
          readToken: await this.deps.tokens.readToken(),
        });
        notes?.marks.push(idx.changeMark);
      }
      const standing = await this.standing(c, prep, idx);
      // Read once per attempt: a put refused as stale reads what stands again.
      idx = null;
      if ("wait" in standing) {
        logger.info("glog.slot_write_waits", { conversation_id: conv, why: standing.wait });
        return standing.wait;
      }
      // MUTATION: this device's own last write alone — a sibling that wrote more often
      //   leaves this device writing slots every reader refuses as old.
      const above = [prep.last?.slotSeq ?? null, standing.seq].reduce<SlotSeq | null>(
        (top, s) => (s && (!top || compareSlotSeq(s, top) > 0) ? s : top),
        null,
      );
      // The account's keys as a sibling recorded them are ahead of what this device has
      // applied: a slot under the older keys is one a reader refuses. The log's next
      // page brings them; the slot is written then.
      if (above && above.keysRev > c.keysRev) {
        logger.info("glog.slot_write_waits", {
          conversation_id: conv,
          why: "GROUP_SLOT_KEYS_BEHIND",
        });
        return "GROUP_SLOT_KEYS_BEHIND";
      }
      const n = above && above.keysRev === c.keysRev ? above.n + 1 : 1;
      const profile = await this.deps.profile(conv);
      const record = {
        logId: c.s.logId,
        setGen: c.s.setGen!,
        tokenPub: c.tokenPub,
        slotSeq: { keysRev: c.keysRev, n },
        accountId: this.deps.selfUserId,
        keyCounter: c.keyCounter,
        rosterHead: this.deps.roster.head(),
        deviceIds: this.deps.roster.deviceIds(),
        profile: profile.bytes,
      };
      const signed: SignedSlot = {
        record,
        deviceId: this.deps.device.deviceId,
        sig: this.deps.device.sign(slotDeviceMessage(record)),
      };
      const blob = sealSlot(c.stateKey, signed);
      // The count the server holds for the row, as its index said it.
      const expected = standing.putCount;
      const sig = glogTokenSign(
        c.tokenSeed,
        c.s.logId,
        c.s.setGen!,
        c.rM,
        slotMessage(c.s.logId, c.s.setGen!, expected, blob),
      );
      try {
        const writeTokens = await this.deps.tokens.writeTokens(
          Math.max(1, Math.ceil(blob.length / 16384)),
        );
        const ans = await this.deps.transport.slotPut({
          logId: c.s.logId,
          setGen: c.s.setGen!,
          expectedPutCount: expected,
          blob,
          tokenSig: { tokenPub: c.tokenPub, sig },
          writeTokens,
        });
        await this.deps.db.runInTransaction(tx =>
          this.deps.store.putMySlot(
            conv,
            {
              setGen: c.s.setGen!,
              putCount: ans.putCount,
              slotSeq: record.slotSeq,
              receipt: ans.receipt,
              writtenMs: this.deps.nowMs(),
              // What this slot carries, so a later change of it is seen (`slotStale`).
              // MUTATION: not recorded — every pass finds the slot stale and writes it.
              profileStamp: profile.stamp,
            },
            tx,
          ),
        );
        return "written";
      } catch (e) {
        // Another device of this account wrote first: what stands is read again and the
        // slot built above it.
        if (e instanceof GlogSlotStaleError) continue;
        throw e;
      }
    }
    return "GLOG_SLOT_STALE";
  }

  /**
   * What stands for this account on the server, as far as a slot's number goes: the
   * put count of its row of the current generation (what a put must name), and the
   * highest slot_seq of its rows of this generation and the one before (a reader's
   * "highest accepted" outlives a generation).
   *
   * A ROW COUNTS ONLY IF A READER WOULD HAVE TAKEN IT: the server's receipt, the
   * generation's key, this account, and the signature of a device this account's
   * verified roster lists. The server stores what it is handed, and any member holds
   * the generation's key: a row neither proved by a listed device's signature cannot
   * move this device's counter — a made-up slot_seq of 2^50 would otherwise end the
   * account's slot for good.
   * MUTATION: the signature not checked — a member and the server together plant a
   *   row whose number this device then writes above, past every later real one.
   *
   * A row this device wrote itself (the count is its own last put's) is known by its
   * own record and not fetched. A row signed by a device the account REMOVED is not
   * counted, by name: no reader takes it under the roster that stands. A row whose
   * blob or whose signer's key cannot be had now is a `wait`.
   */
  private async standing(
    c: Ctx,
    prep: {
      keys: Map<number, { stateKey: Uint8Array; tokenPub: Uint8Array | null }>;
      mine: Map<number, MySlotRow | null>;
    },
    idx: GlogSlotIndexAnswer,
  ): Promise<{ putCount: number; seq: SlotSeq | null } | { wait: string }> {
    let putCount = 0;
    let seq: SlotSeq | null = null;
    const raise = (s: SlotSeq) => {
      if (!seq || compareSlotSeq(s, seq) > 0) seq = s;
    };
    const ignored = (setGen: number, why: string) =>
      logger.warn("glog.own_slot_not_counted", { set_gen: setGen, why });
    for (const g of [c.s.setGen!, c.s.setGen! - 1]) {
      const k = prep.keys.get(g);
      const tokenPub = g === c.s.setGen ? c.tokenPub : (k?.tokenPub ?? null);
      if (!k || !tokenPub) continue;
      const row = idx.slots.find(r => r.setGen === g && eq(r.tokenPub, tokenPub));
      if (!row) continue;
      if (g === c.s.setGen) putCount = row.putCount;
      const own = prep.mine.get(g);
      if (own && own.putCount === row.putCount) {
        raise(own.slotSeq);
        continue;
      }
      const receipt = slotReceiptMessage(c.s.logId, tokenPub, g, row.putCount, row.blobHash);
      if (!this.deps.receiptKeys().some(key => verifyEd25519Strict(row.receipt, receipt, key))) {
        ignored(g, "receipt");
        continue;
      }
      const blobs = await this.deps.transport.slotGet({
        logId: c.s.logId,
        readToken: await this.deps.tokens.readToken(),
        blobHashes: [row.blobHash],
      });
      const blob = blobs.find(b => eq(sha256Of(b), row.blobHash));
      if (!blob) return { wait: "GROUP_SLOT_STANDING_UNREAD" };
      let slot: SignedSlot | null;
      try {
        slot = openSlot(k.stateKey, c.s.logId, g, tokenPub, blob);
      } catch {
        slot = null;
      }
      if (!slot || slot.record.accountId !== this.deps.selfUserId) {
        ignored(g, "not-this-account's");
        continue;
      }
      const signer = await this.deps.ownDeviceKey(slot.deviceId);
      if (signer.kind === "removed") {
        ignored(g, "device-removed");
        continue;
      }
      if (signer.kind !== "key") {
        return {
          wait:
            signer.kind === "unknown"
              ? "GROUP_SLOT_STANDING_DEVICE_UNKNOWN"
              : "GROUP_SLOT_STANDING_KEY_UNREAD",
        };
      }
      if (!verifyEd25519Strict(slot.sig, slotDeviceMessage(slot.record), signer.key)) {
        ignored(g, "signature");
        continue;
      }
      raise(slot.record.slotSeq);
    }
    return { putCount, seq };
  }

  /**
   * Whether the slot this device wrote for the current generation carries a profile
   * that is no longer the one it would carry: the member's profile key rotated, or a
   * block inside the group moved its tier. Read from this device's rows alone — no
   * network — so every pass may ask it.
   *
   * A generation this device can write in and has no slot of its own for is owed
   * one too: the set move's write waited (`writeSlot`) or was lost. A slot written
   * before its stamp was recorded is stale once.
   * MUTATION: always false — a rotated profile key never reaches the slot, and a
   *   co-member blocked after the slot was written goes on reading the full key there.
   */
  async slotStale(conv: string): Promise<boolean> {
    const here = await this.deps.db.runInTransaction(async tx => {
      const c = await this.ctx(conv, tx);
      // Nothing this device could write with: nothing is owed by it.
      if (typeof c === "string") return "cannot-write" as const;
      return this.deps.store.mySlot(conv, c.s.setGen!, tx);
    });
    if (here === "cannot-write") return false;
    // MUTATION: false — a write that waited for the standing slot is never tried again.
    if (!here) return true;
    return here.profileStamp !== (await this.deps.profile(conv)).stamp;
  }

  /**
   * Put the boxes this device owes, re-minting those older than the door epoch
   * or of an older generation. Returns the accounts a box was put for, one per row.
   */
  async writeBoxes(
    conv: string,
    notes?: PassNotes,
  ): Promise<Array<{ accountId: string; kind: "door" | "rejoin" }>> {
    const plan = await this.deps.db.runInTransaction(tx => this.planBoxes(conv, tx, true));
    if (!plan) return [];
    return this.writePlanned(conv, plan, notes);
  }

  /**
   * Whether this device owes the group a box now: the plan `writeBoxes` would put, read from
   * this device's rows alone and writing nothing (no box dropped, no fact noted). What a start
   * asks before it skips a group's look.
   * MUTATION: always false — a box due on the door epoch is never renewed at a start.
   */
  async boxesOwed(conv: string): Promise<boolean> {
    const plan = await this.deps.db.runInTransaction(tx => this.planBoxes(conv, tx, false));
    return plan !== null && plan.owed.length > 0;
  }

  /**
   * The boxes owed in one transaction. `write`: what the plan settles on the way (a box no longer
   * needed dropped, a recorded key that fails its check noted) is written; without it, nothing.
   */
  private async planBoxes(
    conv: string,
    tx: Tx,
    write: boolean,
  ): Promise<{ c: Ctx; owed: OwedBox[] } | null> {
    const c = await this.ctx(conv, tx);
    if (typeof c === "string") return null;
    const st = this.deps.store;
    const head = c.s.head!.link;
    const members = await st.memberKeys(conv, tx);
    const peers = await st.peers(conv, tx);
    const held = new Map((await st.boxes(conv, tx)).map(b => [`${b.accountId}:${b.kind}`, b]));
    const now = this.deps.nowMs();
    // The own roster, read once for the whole reach: every member's "to" road is
    // judged against it.
    // MUTATION: read per member — a 256-member group reads the own roster 255 times a pass.
    const own = await this.deps.peers.ownStandingDevices(tx);
    const owed: OwedBox[] = [];
    for (const m of head.members) {
      if (m.userId === this.deps.selfUserId || m.status !== "ACCEPTED") continue;
      if (await this.deps.peers.isBlocked(m.userId, tx)) {
        // No box for X while the block holds.
        continue;
      }
      const keys = members.get(m.userId);
      const rec = keys?.record;
      const peer = peers.get(m.userId) ?? emptyPeer(m.userId);
      const { from, to, handing } = await this.deps.peers.roads(m.userId, tx, own);
      // A box held is fresh while it is of this generation, younger than the door epoch, AND
      // its own door is still live on the pair's record. Whoever revoked that door (a
      // co-member's revocation re-handed, a door rotation, a DM's close) left a box nobody can
      // open a door with: it counted as fresh, so no box replaced it until the set moved, and a
      // co-member this device holds no door from could reach it no way at all (a new linked iPhone's messages waited three minutes for the owner's rekey).
      // Asked only for a box that is otherwise not owed again: the short-circuits below.
      // MUTATION: the door not asked — the revoked box stays "fresh" and no box replaces it.
      const fresh = async (kind: "door" | "rejoin"): Promise<boolean> => {
        const b = held.get(`${m.userId}:${kind}`);
        if (!b || b.setGen !== c.s.setGen || now - b.mintedMs >= BOX_DOOR_EPOCH_MS) return false;
        if (await this.deps.peers.handedDoorLive(m.userId, b.doorId, tx)) return true;
        logger.info("glog.box_fresh_but_door_revoked", { conversation_id: conv, kind });
        return false;
      };
      // `box_pub` is known from a light checkpoint too (beside the hash), so a door box is owed
      // to a member this device holds only hashes of.
      // A hand-over to the member on its way stands in for the box while it travels (`handing`): it is the member's road to us, proved when nothing covers; and so does a
      // live hand-over sealed proofed, for a member merely offline.
      // MUTATION: `handing` not asked — a device removal mints a box beside every co-member's
      //   forced hand-over.
      if (keys && !peer.keysRevoked && (!from || (!to && !handing)) && !(await fresh("door"))) {
        owed.push({ account: m.userId, kind: "door", boxPub: keys.boxPub });
      }
      if (from && to && write) await st.dropBox(conv, m.userId, "door", tx);
      // A rejoin box, from an admin's device, when it holds no live door from the member.
      if (c.admin && m.role !== "OWNER" && rec?.rejoin && !from && !(await fresh("rejoin"))) {
        if (!peer.recoveryPub) continue; // never verified the member's roster: no box
        if (
          !verifyEd25519Strict(rec.rejoin.sig, rejoinPubMessage(rec.rejoin.pub), peer.recoveryPub)
        ) {
          if (write) await st.putFact(conv, null, "GROUP_REJOIN_KEY_MISMATCH", m.userId, tx);
          continue;
        }
        owed.push({ account: m.userId, kind: "rejoin", rejoin: rec.rejoin.pub });
      }
      if (from && write) await st.dropBox(conv, m.userId, "rejoin", tx);
    }
    return { c, owed };
  }

  private async writePlanned(
    conv: string,
    plan: { c: Ctx; owed: OwedBox[] },
    notes?: PassNotes,
  ): Promise<Array<{ accountId: string; kind: "door" | "rejoin" }>> {
    // A rejoin box is signed as the account, whose secret opens only unlocked. Unsealed once for the pass, BEFORE any door is handed for it:
    // locked, the rejoin boxes of this pass are left owed (the next pass plans them again,
    // they are not fresh) and the door boxes go as always.
    let identity: AccountIdentityKeyPair | null = null;
    let owed = plan.owed;
    if (owed.some(o => o.kind === "rejoin")) {
      try {
        identity = await this.deps.identity.unseal();
      } catch (err) {
        if (!(err instanceof AccountIdentityLockedError)) throw err;
        owed = owed.filter(o => o.kind !== "rejoin");
        notes?.unsettled.push("rejoin-box-locked");
        logger.info("glog.rejoin_box_waits_unlock", { conversation_id: conv });
      }
    }
    try {
      return await this.putBoxes(conv, plan, owed, identity, notes);
    } finally {
      identity?.secretKey.fill(0);
    }
  }

  private async putBoxes(
    conv: string,
    plan: { c: Ctx; owed: OwedBox[] },
    owed: OwedBox[],
    identity: AccountIdentityKeyPair | null,
    notes?: PassNotes,
  ): Promise<Array<{ accountId: string; kind: "door" | "rejoin" }>> {
    const put: Array<{ accountId: string; kind: "door" | "rejoin" }> = [];
    for (const o of owed) {
      const handed = await this.deps.db.runInTransaction(tx =>
        this.deps.peers.handDoorFor(tx, o.account, conv),
      );
      if ("refused" in handed) {
        // The pool refills on the door pass; the box is owed at the next write. A block
        // between the plan and here writes none.
        logger.info("glog.box_waiting", { kind: o.kind, reason: handed.refused });
        notes?.unsettled.push("box-waiting");
        continue;
      }
      const door = handed.door;
      let blob: Uint8Array;
      try {
        blob =
          o.kind === "door"
            ? sealDoorBox(plan.c.s.logId, o.account, o.boxPub!, {
                from: this.deps.selfUserId,
                door,
              })
            : sealRejoinBox(
                plan.c.s.logId,
                o.account,
                o.rejoin!,
                {
                  door,
                  adminAccountId: this.deps.selfUserId,
                  adminAccountPublicKey: this.deps.identity.publicKey,
                },
                requireIdentity(identity),
              );
      } catch (e) {
        // A recorded key the core refuses (non-canonical, low order: a false checkpoint an
        // unconfirmed anchor reader adopted) gets no box; named, never sealed to.
        if (!(e instanceof CryptoCoreError)) throw e;
        await this.deps.db.runInTransaction(tx =>
          this.deps.store.putFact(conv, null, "GROUP_BOX_KEY_INVALID", o.account, tx),
        );
        notes?.unsettled.push("box-key-invalid");
        continue;
      }
      const sig = glogTokenSign(
        plan.c.tokenSeed,
        plan.c.s.logId,
        plan.c.s.setGen!,
        plan.c.rM,
        boxPutMessage(plan.c.s.logId, plan.c.s.setGen!, blob),
      );
      const { boxId } = await this.deps.transport.boxPut({
        logId: plan.c.s.logId,
        setGen: plan.c.s.setGen!,
        blob,
        tokenSig: { tokenPub: plan.c.tokenPub, sig },
        writeTokens: await this.deps.tokens.writeTokens(1),
      });
      await this.deps.db.runInTransaction(tx =>
        this.deps.store.putBox(
          conv,
          {
            accountId: o.account,
            kind: o.kind,
            setGen: plan.c.s.setGen!,
            boxId,
            doorId: door.doorId,
            mintedMs: this.deps.nowMs(),
          },
          tx,
        ),
      );
      put.push({ accountId: o.account, kind: o.kind });
    }
    return put;
  }

  // ── reading ───────────────────────────────────────────────────────────────

  /**
   * Open the boxes addressed to this account (door boxes with its box keys) and adopt each
   * door once `door.keys` through it proves it is the sender's. Returns
   * the co-members whose door this read ADOPTED: a pair this device could not reach before.
   * A box from a co-member this device already reaches, and has proved, is not read again.
   */
  async readBoxes(conv: string, notes?: PassNotes): Promise<string[]> {
    const pre = await this.deps.db.runInTransaction(async tx => {
      const s = await this.deps.store.load(conv, tx);
      if (!s || s.state !== "live" || !s.head) return null;
      const secrets = (await this.deps.store.secrets(conv, tx)).filter(x => x.kind === "member");
      return { s, boxSecrets: secrets.map(x => glogMemberKeys(x.secret).boxX.secret) };
    });
    if (!pre || pre.boxSecrets.length === 0) return [];
    const index = await this.deps.transport.boxIndex({
      logId: pre.s.logId,
      readToken: await this.deps.tokens.readToken(),
    });
    if (notes) {
      notes.marks.push(index.changeMark);
      notes.boxIndexRead = true;
    }
    // The current generation's rows and the one before (a box put just before a rekey).
    const fetchable = index.rows.filter(r => r.setGen >= (pre.s.setGen ?? 0) - 1).map(r => r.boxId);
    if (fetchable.length === 0) return [];
    const blobs: Uint8Array[] = [];
    for (let i = 0; i < fetchable.length; i += GLOG_SLOT_GET_MAX * 4) {
      blobs.push(
        ...(await this.deps.transport.boxGet({
          logId: pre.s.logId,
          readToken: await this.deps.tokens.readToken(),
          boxIds: fetchable.slice(i, i + GLOG_SLOT_GET_MAX * 4),
        })),
      );
    }
    // A box asked for and not served is read again by the next look.
    if (blobs.length < fetchable.length) notes?.unsettled.push("box-unserved");
    const adopted: string[] = [];
    for (const blob of blobs) {
      let box = null;
      for (const sk of pre.boxSecrets) {
        try {
          box = openDoorBox(pre.s.logId, this.deps.selfUserId, sk, blob);
        } catch {
          box = null;
        }
        if (box) break;
      }
      if (!box || box.from === this.deps.selfUserId) continue;
      const member = pre.s.head!.link.members.find(m => m.userId === box!.from);
      if (!member || member.status !== "ACCEPTED" || adopted.includes(box.from)) continue;
      const known = await this.deps.db.runInTransaction(async tx => {
        const p = await this.deps.store.peer(conv, box!.from, tx);
        return !!p?.verifiedMs && (await this.deps.peers.hasLiveDoorFrom(box!.from, tx));
      });
      if (known) continue;
      const out = await this.proveAndAdopt(conv, box.from, member.accountPublicKey, box.door);
      if (out === "adopted") adopted.push(box.from);
      // A door not proved, refused or from a blocked sender may prove another time.
      if (out === "refused") notes?.unsettled.push("box-door-refused");
    }
    return adopted;
  }

  /**
   * `door.keys` through a door from `peer`, under its pinned `I_acct`; adopted when it proves
   * and this device holds no live door from the peer yet (`adopted`), only proved when it
   * does (`held`: a contact, another group), refused otherwise.
   */
  private async proveAndAdopt(
    conv: string,
    peer: string,
    pinned: Uint8Array,
    door: BoxDoor,
  ): Promise<"adopted" | "held" | "refused"> {
    let proof;
    try {
      proof = await this.deps.peers.proveDoor(door, peer);
    } catch (e) {
      logger.info("glog.box_door_unproved", { reason: (e as Error)?.name ?? "unknown" });
      return "refused";
    }
    if (!eq(proof.accountPublicKey, pinned) || !proof.devices.has(door.issuerDevice)) {
      await this.deps.db.runInTransaction(tx =>
        this.deps.store.putFact(conv, null, "GROUP_BOX_DOOR_REFUSED", peer, tx),
      );
      return "refused";
    }
    return this.deps.db.runInTransaction(async tx => {
      if (await this.deps.peers.isBlocked(peer, tx)) return "refused" as const;
      let out: "adopted" | "held" = "held";
      if (!(await this.deps.peers.hasLiveDoorFrom(peer, tx))) {
        // Held already (a contact, another group) otherwise: the box's door is not needed.
        await this.deps.peers.adoptDoorFrom(tx, peer, conv, door);
        out = "adopted";
      }
      const p = (await this.deps.store.peer(conv, peer, tx)) ?? emptyPeer(peer);
      if (!p.rosterHead || proof.rosterHead.version >= p.rosterHead.version) {
        p.rosterHead = proof.rosterHead;
        p.recoveryPub = proof.recoveryPub;
        p.verifiedMs = this.deps.nowMs();
      }
      await this.deps.store.putPeer(conv, p, tx);
      return out;
    });
  }

  /** Read the slot index and every co-member slot that moved, judged in the door-proving order. */
  async readSlots(conv: string): Promise<Array<{ accountId: string; verdict: SlotVerdict }>> {
    return (await this.readSlotsAndIndex(conv)).slots;
  }

  /** `readSlots`, with the index it read: the pass hands it to its own slot's write. */
  private async readSlotsAndIndex(
    conv: string,
    notes?: PassNotes,
  ): Promise<{
    slots: Array<{ accountId: string; verdict: SlotVerdict }>;
    index: GlogSlotIndexAnswer | null;
  }> {
    const pre = await this.deps.db.runInTransaction(async tx => {
      const st = this.deps.store;
      const s = await st.load(conv, tx);
      if (!s || s.state !== "live" || !s.head || s.setGen === null) return null;
      const keys = await st.genKeys(conv, tx);
      const maps = new Map<number, Array<{ accountId: string; tokenPub: Uint8Array }>>();
      for (const g of [s.setGen, s.setGen - 1]) maps.set(g, await st.tokenMap(conv, g, tx));
      return {
        s,
        keys,
        maps,
        peers: await st.peers(conv, tx),
        members: await st.memberKeys(conv, tx),
      };
    });
    if (!pre) return { slots: [], index: null };
    const idx = await this.deps.transport.slotIndex({
      logId: pre.s.logId,
      readToken: await this.deps.tokens.readToken(),
    });
    if (notes) {
      notes.marks.push(idx.changeMark);
      notes.slotIndexRead = true;
    }
    const wanted: Array<{ row: (typeof idx.slots)[number]; accountId: string }> = [];
    for (const row of idx.slots) {
      const map = pre.maps.get(row.setGen);
      const owner = map?.find(t => eq(t.tokenPub, row.tokenPub));
      if (!owner || owner.accountId === this.deps.selfUserId) continue;
      const p = pre.peers.get(owner.accountId);
      if (p && p.slotSetGen === row.setGen && p.slotPutCount === row.putCount) continue;
      const msg = slotReceiptMessage(
        pre.s.logId,
        row.tokenPub,
        row.setGen,
        row.putCount,
        row.blobHash,
      );
      if (!this.deps.receiptKeys().some(k => verifyEd25519Strict(row.receipt, msg, k))) {
        // A slot receipt that does not verify is the server's: named, the slot not read.
        logger.warn("glog.slot_receipt_invalid", { set_gen: row.setGen });
        notes?.unsettled.push("slot-receipt-invalid");
        continue;
      }
      wanted.push({ row, accountId: owner.accountId });
    }
    // Newest generation first: a member's slot of g wins over its slot of g-1.
    wanted.sort((a, b) => b.row.setGen - a.row.setGen);
    const out: Array<{ accountId: string; verdict: SlotVerdict }> = [];
    const done = new Set<string>();
    for (let i = 0; i < wanted.length; i += GLOG_SLOT_GET_MAX) {
      const chunk = wanted.slice(i, i + GLOG_SLOT_GET_MAX);
      const blobs = await this.deps.transport.slotGet({
        logId: pre.s.logId,
        readToken: await this.deps.tokens.readToken(),
        blobHashes: chunk.map(w => w.row.blobHash),
      });
      for (const w of chunk) {
        if (done.has(w.accountId)) continue;
        const blob = blobs.find(b => eq(sha256Of(b), w.row.blobHash));
        if (!blob) {
          notes?.unsettled.push("slot-unserved");
          continue;
        }
        const v = await this.judgeSlot(conv, pre.s, pre.keys, w.accountId, w.row, blob);
        out.push({ accountId: w.accountId, verdict: v });
        if (!SETTLED_SLOT_VERDICTS.has(v)) notes?.unsettled.push(v);
        if (v === "accepted") done.add(w.accountId);
      }
    }
    return { slots: out, index: idx };
  }

  /**
   * One slot, judged in the door-proving order. The roster read through the member's door (`door.keys`)
   * is a network call, so it is made OUTSIDE any transaction (the rule: a turn on the
   * write connection is bounded, and a statement on `db` inside one queues behind it): what the
   * cheap checks need is read and the transaction closed, the roster fetched, then a second
   * transaction reads again everything the verdict relies on (the log's head and generation,
   * the member's recorded keys, the highest slot accepted, the live door, the newest roster
   * held) before it writes anything.
   */
  private async judgeSlot(
    conv: string,
    s: LogState,
    keys: Map<number, { stateKey: Uint8Array }>,
    accountId: string,
    row: { setGen: number; tokenPub: Uint8Array; putCount: number; receipt: Uint8Array },
    blob: Uint8Array,
  ): Promise<SlotVerdict> {
    // 5. The current or previous generation, the row's own token.
    if (row.setGen !== s.setGen && row.setGen !== s.setGen! - 1) return "GROUP_SLOT_GENERATION";
    const key = keys.get(row.setGen)?.stateKey;
    if (!key) return "GROUP_SLOT_UNREADABLE";
    let slot: SignedSlot | null;
    try {
      slot = openSlot(key, s.logId, row.setGen, row.tokenPub, blob);
    } catch {
      slot = null;
    }
    if (!slot) return "GROUP_SLOT_UNREADABLE";
    const r = slot.record;
    // 1. The account the token map names, its `I_acct` as the log records it.
    if (r.accountId !== accountId) return "GROUP_SLOT_TOKEN_MISMATCH";
    const member = s.head!.link.members.find(m => m.userId === accountId);
    // 4. A member at the head.
    if (!member || member.status !== "ACCEPTED") return "GROUP_SLOT_NOT_MEMBER";
    const st = this.deps.store;
    /** The checks that need only this device's rows: run before the fetch, and again after it. */
    const local = async (tx: Tx): Promise<SlotVerdict | { p: PeerRow }> => {
      const rec = (await st.memberKeys(conv, tx)).get(accountId);
      if (!rec || (rec.keyCounter !== null && rec.keyCounter !== r.keyCounter)) {
        return "GROUP_SLOT_KEY_COUNTER";
      }
      const p = (await st.peer(conv, accountId, tx)) ?? emptyPeer(accountId);
      // 6. Above the highest accepted.
      if (p.slotSeq && compareSlotSeq(r.slotSeq, p.slotSeq) <= 0) return "GROUP_SLOT_SEQ_OLD";
      if (r.slotSeq.keysRev !== rec.keysRev) return "GROUP_SLOT_SEQ_OLD";
      // 2. The roster through the live door the member handed this account.
      if (!(await this.deps.peers.hasLiveDoorFrom(accountId, tx)))
        return "GROUP_SLOT_AWAITING_DOOR";
      return { p };
    };
    const before = await this.deps.db.runInTransaction(local);
    if (typeof before === "string") return before;
    // The network read, with no transaction open.
    let proof;
    try {
      proof = await this.deps.peers.proveDoor(null, accountId);
    } catch {
      return "GROUP_SLOT_AWAITING_DOOR";
    }
    if (!eq(proof.accountPublicKey, member.accountPublicKey)) return "GROUP_SLOT_KEY_MISMATCH";
    let after: (() => void) | null = null;
    const verdict = await this.deps.db.runInTransaction(async (tx): Promise<SlotVerdict> => {
      // The log may have moved while the roster was fetched: its head and generation again.
      const now = await st.load(conv, tx);
      if (!now || now.state !== "live" || !now.head || now.setGen === null) {
        return "GROUP_SLOT_LOG_NOT_LIVE";
      }
      if (row.setGen !== now.setGen && row.setGen !== now.setGen - 1) {
        return "GROUP_SLOT_GENERATION";
      }
      const still = now.head.link.members.find(m => m.userId === accountId);
      if (!still || still.status !== "ACCEPTED") return "GROUP_SLOT_NOT_MEMBER";
      if (!eq(still.accountPublicKey, proof.accountPublicKey)) return "GROUP_SLOT_KEY_MISMATCH";
      const held = await local(tx);
      if (typeof held === "string") return held;
      const p = held.p;
      // 7. At least the newest roster held (and the slot's own claim).
      if (
        (p.rosterHead && proof.rosterHead.version < p.rosterHead.version) ||
        proof.rosterHead.version < r.rosterHead.version
      ) {
        return "GROUP_SLOT_ROSTER_STALE";
      }
      // 3. The signing device and every listed device are in the verified roster.
      const listed = r.deviceIds.filter(d => proof.devices.has(d));
      if (listed.length === 0) {
        // None of the member's slot devices remains: KEYS_REVOKED until its next keys or rejoin.
        p.keysRevoked = true;
        p.rosterHead = proof.rosterHead;
        p.verifiedMs = this.deps.nowMs();
        await st.putPeer(conv, p, tx);
        await st.putFact(conv, null, "KEYS_REVOKED", accountId, tx);
        return "GROUP_SLOT_ROSTER_STALE";
      }
      if (listed.length !== r.deviceIds.length || !proof.devices.has(slot!.deviceId)) {
        return "GROUP_SLOT_DEVICE_UNKNOWN";
      }
      if (
        !verifyEd25519Strict(slot!.sig, slotDeviceMessage(r), proof.devices.get(slot!.deviceId)!)
      ) {
        return "GROUP_SLOT_SIGNATURE";
      }
      p.slotSeq = r.slotSeq;
      p.slotSetGen = row.setGen;
      p.slotPutCount = row.putCount;
      p.slotReceipt = row.receipt;
      p.rosterHead = proof.rosterHead;
      p.recoveryPub = proof.recoveryPub;
      p.verifiedMs = this.deps.nowMs();
      await st.putPeer(conv, p, tx);
      after = (await this.deps.onPeerProfile(accountId, r.profile, tx)).after;
      return "accepted";
    });
    (after as (() => void) | null)?.();
    return verdict;
  }

  /**
   * One pass: boxes read and adopted, slots judged, this account's slot and boxes written.
   * A refusal by name (behind the set: `GLOG_NOT_IN_SET`; no budget; a gone log) ends that
   * step, named in `refused`: the next read and pass do it again. A lost answer is thrown.
   */
  async pass(conv: string, opts: { writeSlot: boolean }): Promise<ReachReport> {
    const refused: string[] = [];
    const notes: PassNotes = {
      unsettled: [],
      marks: [],
      slotIndexRead: false,
      boxIndexRead: false,
    };
    // Read first: a secret or an entry that lands while the pass runs raises it, and the pass
    // then keeps no mark.
    const epoch = await this.deps.db.runInTransaction(tx => this.deps.store.reachEpoch(conv, tx));
    const step = async <T>(f: () => Promise<T>, none: T): Promise<T> => {
      try {
        return await f();
      } catch (e) {
        if (!(e instanceof GlogRefusal)) throw e;
        refused.push(e.code);
        logger.info("glog.reach_refused", { code: e.code });
        return none;
      }
    };
    const doorsAdopted = await step(() => this.readBoxes(conv, notes), [] as string[]);
    const read = await step(() => this.readSlotsAndIndex(conv, notes), {
      slots: [] as ReachReport["slots"],
      index: null,
    });
    const slots = read.slots;
    // The index the read just paid for is the one the write counts above.
    const slotWritten = opts.writeSlot
      ? (await step(() => this.writeSlot(conv, read.index ?? undefined, notes), "refused")) ===
        "written"
      : false;
    // A slot asked for and not written (it waits, or was refused) is owed again.
    if (opts.writeSlot && !slotWritten) notes.unsettled.push("slot-not-written");
    // A door adopted now may leave the peer without this device's door: its box goes here.
    const boxes = await step(() => this.writeBoxes(conv, notes), [] as ReachReport["boxesFor"]);
    // A door box put for a co-member this device cannot reach wakes nobody: that co-member may
    // have read the boxes just before this put, and put its own box for this account just after
    // this device read them — two phones on the same notice, each waiting for the other. So the
    // boxes are read once more after such a put: of two such passes, at least one reads after
    // the other's put (each re-read follows its own put), adopts, and wakes the other.
    // MUTATION: no second read — two strangers that run their passes together stay unreached.
    if (await this.anyUnreachable(boxes.filter(b => b.kind === "door").map(b => b.accountId))) {
      doorsAdopted.push(...(await step(() => this.readBoxes(conv, notes), [] as string[])));
    }
    const woken = await this.wakeReached(
      conv,
      doorsAdopted,
      boxes.filter(b => b.kind === "door").map(b => b.accountId),
    );
    return {
      slotWritten,
      boxesPut: boxes.length,
      boxesFor: boxes,
      doorsAdopted,
      slots,
      keysRevoked: [],
      refused,
      woken,
      // MUTATION: always true — a pass that left a slot or a box for later keeps its mark, and
      //   the later pass never comes until someone writes in the group.
      settled: refused.length === 0 && notes.unsettled.length === 0,
      indexMarks: {
        marks: notes.marks,
        slotIndexRead: notes.slotIndexRead,
        boxIndexRead: notes.boxIndexRead,
      },
      epoch,
    };
  }

  /** Whether this device holds no live door from one of `accounts`. */
  private async anyUnreachable(accounts: string[]): Promise<boolean> {
    if (accounts.length === 0) return false;
    return this.deps.db.runInTransaction(async tx => {
      for (const a of accounts) if (!(await this.deps.peers.hasLiveDoorFrom(a, tx))) return true;
      return false;
    });
  }

  /**
   * `glog.slot` to each co-member this pass changed the pair for, through its door
   * (no delay): one whose door this pass adopted (it reads this account's box for
   * it, or this account's slot, and reaches it from then on), and one this pass put a door box
   * for while this device holds a live door from it (it opens the box at once instead of at its
   * next daily read). A co-member this device cannot reach learns of a box from its own next
   * pass (a notice, a send's trust ask, the daily read). Each wake is said by name; one that
   * cannot go (no slot of this account in the current generation to name) is said with why.
   * MUTATION: no wake — a co-member that put a box for this account and was not woken back
   * opens this account's box only at its own next pass; two strangers in a group hold no
   * roster of each other after both accepted (`private-group-e2e.test.ts`).
   */
  private async wakeReached(conv: string, adopted: string[], boxed: string[]): Promise<string[]> {
    const targets = [...new Set([...adopted, ...boxed])];
    if (targets.length === 0) return [];
    return this.deps.db.runInTransaction(async tx => {
      const s = await this.deps.store.load(conv, tx);
      if (!s || s.state !== "live" || s.setGen === null) return [];
      const k = (await this.deps.store.genKeys(conv, tx)).get(s.setGen);
      const mine = await this.deps.store.mySlot(conv, s.setGen, tx);
      if (!mine?.receipt || !k?.tokenPub) {
        logger.info("glog.slot_wake_waiting", {
          conversation_id: conv,
          peers: targets.length,
          reason: "GROUP_SLOT_NOT_WRITTEN",
        });
        return [];
      }
      const woken: string[] = [];
      for (const peer of targets) {
        if (!(await this.deps.peers.hasLiveDoorFrom(peer, tx))) continue;
        await this.deps.peers.sendControl(
          tx,
          peer,
          "glog.slot",
          groupLogControlFields({
            type: "glog.slot",
            logId: s.logId,
            tokenPub: k.tokenPub,
            putCount: mine.putCount,
            slotReceipt: mine.receipt,
          }),
          { conversationId: conv, delayMs: 0 },
        );
        woken.push(peer);
      }
      logger.info("glog.slot_wake_sent", {
        conversation_id: conv,
        adopted: adopted.length,
        boxed: boxed.length,
        sent: woken.length,
      });
      return woken;
    });
  }

  // ── the way back ───────────────────────────────────────────────────

  /**
   * The rejoin boxes addressed to `member` in a log, opened with its rejoin key, each
   * admin's door checked against `door.keys` (the roster's `I_acct` the box names, its
   * account the box's) before anything is sent. Boxes of an admin this account blocked
   * are skipped.
   */
  async openRejoinBoxes(
    logId: Uint8Array,
    member: string,
    rejoinKey: Extract<SealOpenKey, { form: "hybrid" }>,
    isBlocked: (accountId: string) => Promise<boolean>,
  ): Promise<RejoinBox[]> {
    const { rows } = await this.deps.transport.boxIndex({
      logId,
      readToken: await this.deps.tokens.readToken(),
    });
    if (rows.length === 0) return [];
    const blobs = await this.deps.transport.boxGet({
      logId,
      readToken: await this.deps.tokens.readToken(),
      boxIds: rows.map(r => r.boxId),
    });
    const out: RejoinBox[] = [];
    for (const blob of blobs) {
      let box: RejoinBox | null;
      try {
        box = openRejoinBox(logId, member, rejoinKey, blob);
      } catch {
        box = null;
      }
      if (!box || (await isBlocked(box.adminAccountId))) continue;
      let proof;
      try {
        proof = await this.deps.peers.proveDoor(box.door, box.adminAccountId);
      } catch {
        continue;
      }
      if (!eq(proof.accountPublicKey, box.adminAccountPublicKey)) continue;
      out.push(box);
    }
    return out;
  }
}

const sha256Of = (b: Uint8Array): Uint8Array => sha256(b);

export type { PeerRow };

/** A rejoin box is planned only with the identity unsealed for its pass. */
function requireIdentity(identity: AccountIdentityKeyPair | null): AccountIdentityKeyPair {
  if (!identity)
    throw new Error("glog: a rejoin box reached its seal without the account identity");
  return identity;
}
