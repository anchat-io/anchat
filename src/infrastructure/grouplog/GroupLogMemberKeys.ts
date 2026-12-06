/**
 * A member's secret per group, and its draws.
 *
 * - `ms[k]` is 32 random bytes; `glogMemberKeys(ms)` derives the wrap key, the box key
 *   and the token base. A fresh one is drawn every 30 days and on any device revocation,
 *   never derived from the one before.
 * - ONE drawer, chosen deterministically (`drawerShouldDraw`): on a revocation the device
 *   that co-signed the revoking link, for a recovery the recovering device, for a Forget
 *   and the 30-day draw the primary. For every due draw, if no `keys` entry has landed 24 h
 *   after it was due, the next eligible device by device id draws, and so on each 24 h; a
 *   device that holds a deposited draw writes the `keys` entry with it before drawing afresh.
 * - The new secret goes to this account's other devices by own-door deposit
 *   (`group.secret`), and the `keys` entry follows after an independent U(0, 6 h).
 * - A device holds `ms[k]` as current only if it derives the publics the log records for
 *   `k` (`GroupLogApplier.noteOwnKeys`); otherwise it asks its siblings
 *   (`group.secret-want`) and adopts the answer, and a losing draw is discarded.
 * - THE OWNER KEY ROTATES WITH IT. The owner root lives on the owner's phones, so a
 *   draw caused by a device leaving the owner's roster (a revocation, a recovery, a Forget)
 *   also draws a fresh owner root on the drawer, hands it to the siblings with the secret,
 *   and queues the root entry that makes its owner key the log's (`rotate-owner`). The owner
 *   roots ride every `group.secret`, so a sibling that missed one holds them after the next.
 * - EVERY `group.secret` CARRIES WHAT OPENS THE LOG: beside the secret it
 *   is about, the counter the log records for this account and the secret whose wrap opened the
 *   log's current generation (`secretsToHand`). A `keys` entry records a new counter before the
 *   rekey that wraps to it lands (a member's draw is rekeyed by the admins), so a sibling that
 *   starts the log with the recorded secret alone opens nothing.
 * - THE FIRST HELD SECRET WINS: a sibling's different bytes for a `(kind, k)` held
 *   here never replace it (`GROUP_SECRET_CONFLICT`), and a member secret at the counter the log
 *   records for this account that does not derive the recorded publics is refused
 *   (`GROUP_SECRET_NOT_RECORDED`). The one exception is the proof itself: a held member secret
 *   that does not derive the recorded publics (a losing draw) gives way to one that does.
 * - A WANT IS ANSWERED ONLY FOR A DEVICE ON THE CURRENT VERIFIED OWN ROSTER, to that device.
 */

/** A member secret derives the publics a `keys` record names for it (`noteOwnKeys`). */
export function derivesRecord(secret: Uint8Array, rec: MemberKeyRecord): boolean {
  const k = glogMemberKeys(secret);
  return (
    constantTimeEqual(k.wrapKem.x25519Public, rec.wrapPub.x25519) &&
    constantTimeEqual(k.boxX.public, rec.boxPub) &&
    constantTimeEqual(k.tokenBase.public, rec.tokenBase)
  );
}

/** The set of secrets held, as the owed row and the logs name it: "kind:k" sorted, by ",". */
export function heldStateOf(held: ReadonlyArray<{ kind: string; keyCounter: number }>): string {
  return held
    .map(x => `${x.kind}:${x.keyCounter}`)
    .sort()
    .join(",");
}

import { glogMemberKeys, glogOwnerKeys, randomBytes } from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import type { MemberKeyRecord } from "@/data/crypto/v2/glogState";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { decodeOwnerOffer, drawOwnerRoot } from "@/data/crypto/v2/glogMember";
import { hexOf } from "@/data/crypto/v2/glogWire";
import type { GroupLogIntent } from "./GroupLogBuilder";
import { enqueueGroupLogChange, type GroupLogOutboxPort } from "./GroupLogWriter";
import type { DrawRow, GroupLogStore } from "./GroupLogStore";
import { groupLogControlFields, OWNER_ROOTS_MAX, type GroupSecret } from "./control";
import { dropOwnerKeys, ownerRootAmong } from "./ownerKeys";
import { OwnRosterNotReadError } from "./ownDevice";
import type { GroupPeerPort, OwnRosterSource } from "./ports";

/** The owner key (hex) a fresh root derives for the log: what a rotation or an offer names. */
export function ownerPubOfRoot(root: Uint8Array, logId: Uint8Array): string {
  const k = glogOwnerKeys(root, logId);
  const pub = hexOf(k.ownerSign.public);
  dropOwnerKeys({ sign: k.ownerSign, kem: k.ownerKem });
  return pub;
}

/**
 * The owner keys (hex) this account still waits on: those a queued change of this
 * device names for a root it drew, and the one of this account's offer the log recorded,
 * which a transfer may name later (its root is held on every device of the account).
 */
async function pendingOwnerPubs(
  store: Pick<GroupLogStore, "overlaysOf" | "offerOf" | "offer">,
  conversationId: string,
  selfUserId: string,
  tx: Tx,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const o of await store.overlaysOf(conversationId, tx)) {
    const i = JSON.parse(o.intent) as GroupLogIntent;
    if (i.kind === "owner-offer") out.add(i.ownerPubNext);
    if (i.kind === "root" && i.ownerPubNext) out.add(i.ownerPubNext);
  }
  const recorded = await store.offerOf(conversationId, selfUserId, tx);
  const held = recorded ? await store.offer(conversationId, recorded.hash, tx) : null;
  if (held) out.add(hexOf(decodeOwnerOffer(held.offer).ownerPubNext));
  return out;
}

export const DRAW_PERIOD_MS = 30 * 86_400_000;
export const DRAW_FALLBACK_MS = 24 * 3_600_000;
/** The `keys` entry follows the draw after an independent U(0, 6 h). */
export const KEYS_ENTRY_DELAY_MAX_MS = 6 * 3_600_000;

/**
 * Whether THIS device draws now. Before `dueMs + 24 h` only the designated drawer
 * (the named device, or the primary when none is named); then, each further 24 h, the
 * next device by id in the sorted roster, cyclically, skipping the designated one. Pure.
 */
export function drawerShouldDraw(input: {
  dueMs: number;
  nowMs: number;
  selfDeviceId: string;
  isPrimary: boolean;
  /** Null: the primary is the designated drawer. */
  drawerDevice: string | null;
  /** The account's devices, current roster. */
  devices: readonly string[];
}): boolean {
  if (input.nowMs < input.dueMs) return false;
  const designatedIsSelf =
    input.drawerDevice === null ? input.isPrimary : input.drawerDevice === input.selfDeviceId;
  const round = Math.floor((input.nowMs - input.dueMs) / DRAW_FALLBACK_MS);
  if (round === 0) {
    // A named drawer no longer in the roster (it was the revoked one) passes at once.
    if (input.drawerDevice !== null && !input.devices.includes(input.drawerDevice)) {
      return fallbackAt(input, 1);
    }
    return designatedIsSelf;
  }
  return designatedIsSelf || fallbackAt(input, round);
}

function fallbackAt(input: Parameters<typeof drawerShouldDraw>[0], round: number): boolean {
  const order = [...input.devices].sort().filter(d => d !== input.drawerDevice);
  if (order.length === 0) return false;
  // Every device up to this round may draw: a later fallback never silences an earlier one.
  for (let r = 1; r <= round; r++) {
    if (order[(r - 1) % order.length] === input.selfDeviceId) return true;
  }
  return false;
}

export interface GroupLogMemberKeysDeps {
  store: GroupLogStore;
  outbox: GroupLogOutboxPort;
  peers: GroupPeerPort;
  roster: OwnRosterSource;
  selfUserId: string;
  deviceId: string;
  nowMs: () => number;
  /** U(0, 1): the jitter's draw (tests pass a seeded one). */
  random: () => number;
}

export class GroupLogMemberKeys {
  constructor(private readonly deps: GroupLogMemberKeysDeps) {}

  /** A 30-day draw becomes due `DRAW_PERIOD_MS` after this account's keys were recorded. */
  async schedulePeriodic(conversationId: string, fromMs: number, tx: Tx): Promise<void> {
    const held = await this.deps.store.draw(conversationId, tx);
    // A revocation's draw is never pushed back by a periodic one.
    if (held && held.cause !== "periodic") return;
    await this.deps.store.putDraw(
      conversationId,
      { cause: "periodic", dueMs: fromMs + DRAW_PERIOD_MS, drawerDevice: null },
      tx,
    );
  }

  /**
   * This account's roster lost a device (a revocation, a recovery, a Forget): a draw is due
   * now in every group it follows, the revoking device first.
   */
  async onOwnRosterShrank(
    cause: "revocation" | "recovery" | "forget",
    drawerDevice: string | null,
    tx: Tx,
  ): Promise<number> {
    const convs = await this.deps.store.liveConversations(tx);
    const now = this.deps.nowMs();
    for (const c of convs) {
      await this.deps.store.putDraw(c, { cause, dueMs: now, drawerDevice }, tx);
    }
    return convs.length;
  }

  /** Draw where this device is the drawer and the draw is due; returns the groups drawn for. */
  async runDue(tx: Tx): Promise<string[]> {
    const drawn: string[] = [];
    for (const conv of await this.deps.store.liveConversations(tx)) {
      const d = await this.deps.store.draw(conv, tx);
      if (!d) continue;
      const should = drawerShouldDraw({
        dueMs: d.dueMs,
        nowMs: this.deps.nowMs(),
        selfDeviceId: this.deps.deviceId,
        isPrimary: this.deps.roster.isPrimary(),
        drawerDevice: d.drawerDevice,
        devices: this.deps.roster.deviceIds(),
      });
      if (!should) continue;
      if (await this.draw(conv, d, tx)) drawn.push(conv);
    }
    return drawn;
  }

  /**
   * One draw: `ms[k+1]` (or the deposited draw already held at k+1), sent to the account's
   * other devices, and the `keys` entry queued after its delay. The draw row stays until the
   * entry lands (`onOwnKeysCurrent`), so the 24 h fallback still sees it due.
   */
  async draw(conversationId: string, due: DrawRow, tx: Tx): Promise<boolean> {
    const st = this.deps.store;
    const s = await st.load(conversationId, tx);
    if (!s || s.state !== "live") return false;
    const mine = (await st.memberKeys(conversationId, tx)).get(this.deps.selfUserId);
    if (!mine || mine.keyCounter === null) return false;
    const k = mine.keyCounter + 1;
    const held = (await st.secrets(conversationId, tx)).find(
      x => x.kind === "member" && x.keyCounter === k,
    );
    const ms = held?.secret ?? randomBytes(32);
    if (!held) await st.putSecret(conversationId, "member", k, ms, tx);
    // A device left the roster: if this account owns the group, its owner key rotates too.
    const rotated = due.cause !== "periodic" && (await this.rotateOwnerKey(conversationId, tx));
    if (!held || rotated) {
      await this.deps.peers.sendToOwnDevices(
        tx,
        "group.secret",
        // The owner roots ride every draw, so a sibling that missed one holds them.
        groupLogControlFields({
          type: "group.secret",
          logId: s.logId,
          secrets: await this.secretsToHand(conversationId, { kind: "member", k, ms }, tx),
          ownerRoots: await this.ownerRootsToShare(conversationId, tx),
          conversationId,
        }),
        { conversationId },
      );
    }
    const { outboxId } = await enqueueGroupLogChange(
      tx,
      { outbox: this.deps.outbox, store: st },
      {
        conversationId,
        intent: { kind: "keys", keyCounter: k, shrank: due.cause !== "periodic" },
      },
    );
    await st.delayOutboxRow(
      outboxId,
      this.deps.nowMs() + Math.floor(this.deps.random() * KEYS_ENTRY_DELAY_MAX_MS),
      tx,
    );
    // Pushed past the fallback window by one round, so this device does not draw twice.
    await st.putDraw(conversationId, { ...due, dueMs: this.deps.nowMs() + DRAW_FALLBACK_MS }, tx);
    logger.info("glog.member_secret_drawn", {
      log: hexOf(s.logId).slice(0, 8),
      k,
      cause: due.cause,
      reused: !!held,
    });
    return true;
  }

  /** The log records this account's keys at `k`, held: the draw is settled; the next is 30 days on. */
  async onOwnKeysCurrent(conversationId: string, k: number, tx: Tx): Promise<void> {
    void k;
    await this.deps.store.putDraw(conversationId, null, tx);
    await this.schedulePeriodic(conversationId, this.deps.nowMs(), tx);
    // A losing draw above the recorded counter that no entry carries any more is kept only
    // while its own `keys` entry is queued; the builder supersedes it by name (GROUP_KEYS_DRAW_LOST).
  }

  /** The log records `k` and this device holds no secret deriving it: ask the siblings. */
  async want(conversationId: string, k: number, tx: Tx): Promise<void> {
    const s = await this.deps.store.load(conversationId, tx);
    if (!s) return;
    await this.deps.peers.sendToOwnDevices(
      tx,
      "group.secret-want",
      groupLogControlFields({ type: "group.secret-want", logId: s.logId, k }),
      { conversationId },
    );
  }

  /**
   * A device left the owner's roster while this device holds the log's owner
   * key, so the revoked device held it too. A fresh owner root is drawn and held, and the root
   * entry that makes its owner key the log's is queued (signed by the current one). Once per
   * group while one is queued. True when a rotation was queued.
   */
  private async rotateOwnerKey(conversationId: string, tx: Tx): Promise<boolean> {
    const st = this.deps.store;
    const s = await st.load(conversationId, tx);
    if (!s?.head || !s.ownerPub) return false;
    const me = s.head.link.members.find(m => m.userId === this.deps.selfUserId);
    if (!me || me.role !== "OWNER" || me.status !== "ACCEPTED") return false;
    if (!ownerRootAmong(await st.ownerRoots(conversationId, tx), s.logId, s.ownerPub)) return false;
    for (const o of await st.overlaysOf(conversationId, tx)) {
      const i = JSON.parse(o.intent) as GroupLogIntent;
      if (i.kind === "root" && i.action === "rotate-owner") return false;
    }
    const root = drawOwnerRoot();
    await st.putOwnerRoot(conversationId, root, tx);
    await enqueueGroupLogChange(
      tx,
      { outbox: this.deps.outbox, store: st },
      {
        conversationId,
        intent: {
          kind: "root",
          action: "rotate-owner",
          ownerPubNext: ownerPubOfRoot(root, s.logId),
        },
      },
    );
    root.fill(0);
    logger.info("glog.owner_key_rotation_queued", { log: hexOf(s.logId).slice(0, 8) });
    return true;
  }

  /** The owner roots a `group.secret` carries: the newest this device holds, bounded. */
  private async ownerRootsToShare(conversationId: string, tx: Tx): Promise<Uint8Array[]> {
    return (await this.deps.store.ownerRoots(conversationId, tx)).slice(-OWNER_ROOTS_MAX);
  }

  /**
   * A root this device drew (an offer) handed to the siblings at once, with the member
   * secret the log records for this account, so every device of the account holds it before
   * the change that names it lands.
   */
  async shareOwnerRoots(conversationId: string, tx: Tx): Promise<boolean> {
    const sent = await this.sendCurrentSecret(conversationId, null, tx);
    if (!sent) logger.warn("glog.owner_roots_unshared", { reason: "GROUP_SECRET_NOT_HELD" });
    return sent;
  }

  /**
   * A device ADDED to the account is handed the group as a
   * sibling of its creation was — the member secret the log records for this account (its
   * current counter), the owner roots held, the conversation — to it alone. Its
   * `followAsSibling` starts the log from the oldest kept entry and opens what the secret
   * wraps. False (said by the caller) when this device holds no current secret of the group
   * (an invitation not accepted, a draw it has not adopted): it has nothing to hand.
   */
  async handToNewSibling(conversationId: string, deviceId: string, tx: Tx): Promise<boolean> {
    return this.sendCurrentSecret(conversationId, deviceId, tx);
  }

  /**
   * The secrets a `group.secret` carries, each once and held: `about`
   * (the secret the control is about) first, then the member secret of the counter the log
   * records for this account, then the secret whose wrap opened the log's current generation
   * (`GenKeys.tokenBase` / `keyCounter`, stored when the set was opened). The last two differ
   * while a `keys` entry has recorded a new counter and no rekey has wrapped to it yet — a
   * member's draw waits for an admin's rekey —, and a sibling that starts the log needs the
   * opener to read the current generation and the recorded one to read the rekey to come.
   * Bounded by `GROUP_SECRETS_MAX`: three distinct at most.
   * MUTATION: the recorded counter alone — a phone added after a member's draw opens nothing.
   */
  async secretsToHand(
    conversationId: string,
    about: GroupSecret | null,
    tx: Tx,
  ): Promise<GroupSecret[]> {
    const st = this.deps.store;
    const s = await st.load(conversationId, tx);
    if (!s) return about ? [about] : [];
    const held = await st.secrets(conversationId, tx);
    const out: GroupSecret[] = about ? [about] : [];
    const add = (kind: GroupSecret["kind"], k: number | null | undefined) => {
      if (k === null || k === undefined) return;
      if (out.some(x => x.kind === kind && x.k === k)) return;
      const sec = held.find(x => x.kind === kind && x.keyCounter === k);
      if (sec) out.push({ kind, k, ms: sec.secret });
    };
    const mine = (await st.memberKeys(conversationId, tx)).get(this.deps.selfUserId);
    add("member", mine?.keyCounter);
    const opened =
      s.setGen === null ? undefined : (await st.genKeys(conversationId, tx)).get(s.setGen);
    if (opened?.tokenBase) add(opened.tokenBase, opened.keyCounter);
    return out;
  }

  /**
   * `group.secret` of the counter the log records for this account, with what opens the log's
   * current generation (`secretsToHand`), to the siblings or one.
   */
  private async sendCurrentSecret(
    conversationId: string,
    toDevice: string | null,
    tx: Tx,
  ): Promise<boolean> {
    const st = this.deps.store;
    const s = await st.load(conversationId, tx);
    if (!s) return false;
    const mine = (await st.memberKeys(conversationId, tx)).get(this.deps.selfUserId);
    const sec = (await st.secrets(conversationId, tx)).find(
      x => x.kind === "member" && x.keyCounter === mine?.keyCounter,
    );
    if (!sec) return false;
    await this.deps.peers.sendToOwnDevices(
      tx,
      "group.secret",
      groupLogControlFields({
        type: "group.secret",
        logId: s.logId,
        secrets: await this.secretsToHand(
          conversationId,
          { kind: "member", k: sec.keyCounter, ms: sec.secret },
          tx,
        ),
        ownerRoots: await this.ownerRootsToShare(conversationId, tx),
        conversationId,
      }),
      toDevice === null ? { conversationId } : { conversationId, toDevice },
    );
    return true;
  }

  /**
   * The log's owner key moved: roots that derive neither it nor an owner key a queued
   * change of this device names are superseded, and go (a rotation's old root, the root of an
   * owner that handed the group over, an offer the owner never took once another landed).
   */
  async pruneOwnerRoots(conversationId: string, tx: Tx): Promise<void> {
    const st = this.deps.store;
    const s = await st.load(conversationId, tx);
    if (!s) return;
    const pending = await pendingOwnerPubs(st, conversationId, this.deps.selfUserId, tx);
    const current = s.ownerPub ? hexOf(s.ownerPub) : null;
    const keep: Uint8Array[] = [];
    for (const root of await st.ownerRoots(conversationId, tx)) {
      const pub = ownerPubOfRoot(root, s.logId);
      if (pub === current || pending.has(pub)) keep.push(root);
    }
    await st.keepOwnerRoots(conversationId, keep, tx);
  }

  /**
   * A sibling's `group.secret` (own account only): every secret it carries held; a member secret
   * is current if it derives the recorded publics. `new`: at least one was not held before (what
   * reads a log this device never opened again, `GroupLogRuntime`).
   */
  async onSecret(
    from: { userId: string },
    conversationId: string,
    secrets: GroupSecret[],
    ownerRoots: Uint8Array[],
    tx: Tx,
  ): Promise<"held" | "new" | "refused"> {
    if (from.userId !== this.deps.selfUserId) {
      logger.warn("glog.secret_refused", { reason: "GROUP_SECRET_NOT_OWN_ACCOUNT" });
      return "refused";
    }
    const fresh = await this.holdSecrets(conversationId, secrets, tx);
    for (const root of ownerRoots) await this.deps.store.putOwnerRoot(conversationId, root, tx);
    return fresh > 0 ? "new" : "held";
  }

  /**
   * A sibling's secrets held (`group.secret`, or the follow that starts the log from one). Forward
   * secrecy, the applier's prune rule: a member secret below the one that opened this
   * device's current generation is never held again (a sibling behind the rekey still sends it).
   * The first held wins: different bytes for a held `(kind, k)` are refused by name
   * and the held one kept; at the counter the log records for this account, a member secret that
   * does not derive the recorded publics is refused, and one that does replaces a held one that
   * does not (a losing draw). Answers how many were not held before (the same secret again, or a
   * refused one, is not new): what decides whether a log with no head is read again.
   */
  async holdSecrets(conversationId: string, secrets: GroupSecret[], tx: Tx): Promise<number> {
    // MUTATION: put regardless — a pruned secret comes back with every draw a slower sibling sends.
    const s = await this.deps.store.load(conversationId, tx);
    const opened =
      !s || s.setGen === null
        ? undefined
        : (await this.deps.store.genKeys(conversationId, tx)).get(s.setGen);
    const floor = opened?.tokenBase === "member" ? opened.keyCounter : null;
    const mine = (await this.deps.store.memberKeys(conversationId, tx)).get(this.deps.selfUserId);
    const recorded = mine?.record ?? null;
    const before = await this.deps.store.secrets(conversationId, tx);
    let fresh = 0;
    for (const sec of secrets) {
      if (sec.kind === "member" && floor !== null && sec.k < floor) continue;
      const had = before.find(x => x.kind === sec.kind && x.keyCounter === sec.k);
      if (had && constantTimeEqual(had.secret, sec.ms)) continue;
      if (sec.kind === "member" && recorded && recorded.keyCounter === sec.k) {
        // MUTATION: not judged against the record — a sibling's wrong secret takes the counter.
        if (!derivesRecord(sec.ms, recorded)) {
          logger.warn("glog.secret_refused", { reason: "GROUP_SECRET_NOT_RECORDED", k: sec.k });
          continue;
        }
        // A held secret that derives the record is the same one; one that does not gives way.
        if (had && derivesRecord(had.secret, recorded)) continue;
      } else if (had) {
        // MUTATION: replaced — a sibling's other bytes take a counter this device already reads.
        logger.warn("glog.secret_refused", {
          reason: "GROUP_SECRET_CONFLICT",
          kind: sec.kind,
          k: sec.k,
        });
        continue;
      }
      await this.deps.store.putSecret(conversationId, sec.kind, sec.k, sec.ms, tx);
      fresh++;
    }
    return fresh;
  }

  /** The set of secrets this device holds for a log (`heldStateOf`). */
  async heldState(conversationId: string, tx: Tx): Promise<string> {
    return heldStateOf(await this.deps.store.secrets(conversationId, tx));
  }

  /**
   * A log this device holds and never opened (no head after its read):
   * the siblings are asked for what opens it (`group.secret-want`), with the highest member
   * counter held (0 when none: an accept's invite secret alone). The answer is `secretsToHand`.
   */
  async wantUnopened(conversationId: string, tx: Tx): Promise<number> {
    const member = (await this.deps.store.secrets(conversationId, tx))
      .filter(x => x.kind === "member")
      .map(x => x.keyCounter);
    const k = member.length > 0 ? Math.max(...member) : 0;
    await this.want(conversationId, k, tx);
    return k;
  }

  /**
   * A sibling's `group.secret-want`: answered with the secret of that counter if held, and with
   * what opens the log here (`secretsToHand`: the recorded counter, the current generation's
   * opener) whether or not it is — a sibling that never opened the log
   * asks with the counter it holds, and needs the others. Nothing held to hand: no answer.
   * Only for a device the CURRENT VERIFIED own roster lists, and to that device
   * alone: a device the account removed is handed nothing, whatever its account says.
   * MUTATION: the asked counter alone — the unopened sibling gets back what it already holds.
   */
  async onWant(
    from: { userId: string; deviceId: string },
    conversationId: string,
    k: number,
    tx: Tx,
  ): Promise<boolean> {
    if (from.userId !== this.deps.selfUserId) return false;
    if (from.deviceId === this.deps.deviceId) return false;
    let listed: readonly string[];
    try {
      listed = this.deps.roster.deviceIds();
    } catch (err) {
      if (!(err instanceof OwnRosterNotReadError)) throw err;
      logger.warn("glog.secret_want_refused", { reason: "GROUP_SECRET_WANT_ROSTER_UNREAD" });
      return false;
    }
    // MUTATION: not checked — a revoked device that still holds the account's door is answered.
    if (!listed.includes(from.deviceId)) {
      logger.warn("glog.secret_want_refused", { reason: "GROUP_SECRET_WANT_NOT_ON_ROSTER" });
      return false;
    }
    const s = await this.deps.store.load(conversationId, tx);
    if (!s) return false;
    const sec = (await this.deps.store.secrets(conversationId, tx)).find(
      x => x.kind === "member" && x.keyCounter === k,
    );
    const secrets = await this.secretsToHand(
      conversationId,
      sec ? { kind: "member", k, ms: sec.secret } : null,
      tx,
    );
    if (secrets.length === 0) return false;
    await this.deps.peers.sendToOwnDevices(
      tx,
      "group.secret",
      groupLogControlFields({
        type: "group.secret",
        logId: s.logId,
        secrets,
        ownerRoots: await this.ownerRootsToShare(conversationId, tx),
        conversationId,
      }),
      { conversationId, toDevice: from.deviceId },
    );
    return true;
  }
}
