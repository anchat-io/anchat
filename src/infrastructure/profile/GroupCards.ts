/**
 * A PUBLIC GROUP'S MEMBERS LEAVE THEIR CARD KEY FOR THE GROUP.
 *
 * Whoever joins a public group must see every member's name and avatar at once.
 * A card key that travels only device to device arrives when its owner's phone
 * next runs, so a newcomer drew a placeholder for every member who was not
 * online, and one that had already asked did not ask again for an hour.
 *
 * So each member that shows itself in a group leaves ONE small row for it on the
 * server: its card key, sealed under the group's archive key and signed by its
 * account (`groupCard.ts`). The server reads nothing and tells nobody. A newcomer
 * holds the archive key from its admission, reads the rows of the members whose
 * key it lacks, and stores each key exactly where a grant is stored — after which
 * the ordinary profile read does the rest, with every check it already has.
 *
 * This service is both directions:
 *
 *   WRITE  one reconcile, derived from the device's own rows, not a hook in each
 *          act. Whether a group's row must be written again is a function of
 *          three things: does the account show itself there (Ghost Trail, and its
 *          exception for the group), the epoch of its profile key, the newest
 *          archive key held there. `group_cards_out` remembers them as last
 *          settled; when one moved, ONE outbox row is queued that names only the
 *          group. Everything else is read when the row is SENT (`publish`), so a
 *          retry converges on the latest state and two devices of one account
 *          converge on one row.
 *
 *   READ   `resolve`, asked when a co-member's card key is missing or stale,
 *          BEFORE a want is mailed to that member's devices. A want goes only for
 *          what the group's rows did not give.
 *
 * WHAT IS NOT WRITTEN. A profile edit writes nothing here: the row holds a key,
 * and the profile is its own publish. A member hidden by Ghost Trail writes a
 * row only where it showed itself: a message or a reaction of its own there. It
 * never takes a row down. The server is the judge: it keeps the row of a hidden
 * member that wrote, and drops a row in the commit that hides its member, deletes
 * its last message or removes its last reaction. So a hidden device that finds
 * its own row served keeps it, and writes it again when it is out of date: a new
 * or recovered phone holds only part of the history. A member that leaves writes
 * nothing: the server drops its row in the commit that ends its membership.
 *
 * NEVER UNDER A KEY OF A CLOSED ERA. After a removal the old archive key is held
 * by whoever left. A card key sealed under it afterwards is one they could still
 * open, and a profile key rotated because they left would reach them anyway. The
 * row is sealed under the newest key of an era that may still write, the rule a
 * send follows, and nothing is minted for a card.
 *
 * Every outcome is named and logged with counts and ids, never a key or a name.
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { GROUP_CARD_SEALED_BYTES } from "@/data/crypto/v2/groupCard";
import { PROFILE_TIER_CARD, deriveProfileKey } from "@/data/crypto/v2/profileKeys";
import type { GroupCardInputs, GroupCardRepository } from "@/data/repositories/GroupCardRepository";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { GroupMessageCrypto } from "@/infrastructure/crypto/GroupMessageCrypto";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import {
  RpcError,
  type OutboxOpInput,
  type OutboxRow,
  type RpcClient,
} from "@/infrastructure/sync/types";
import { generateUUID } from "@/shared/uuid";
import type { ProfileSync } from "./ProfileSync";

export const GROUP_CARD_PUBLISH_OP = "group-card.publish";
export const GROUP_CARDS_FETCH_OP = "group-cards.fetch";

/** The most ids one read names (the server's bound). */
export const GROUP_CARDS_FETCH_BATCH = 100;
/** Rounds of read, decide, write one row may take before it backs off. */
export const MAX_GROUP_CARD_CAS_ATTEMPTS = 5;
/**
 * How long a read waits for an archive key that is on its way (a newcomer's
 * key arrives with its admission, a moment after the member rows do). Past it
 * the owner is asked directly, as before: a name never waits on a key for ever.
 */
export const GROUP_CARD_KEY_WAIT_MS = 20_000;
/** Asks that arrive within this of each other are read together. */
export const GROUP_CARD_RESOLVE_GATHER_MS = 150;
/** The public groups tried for one account in one resolve. */
const MAX_GROUPS_TRIED = 3;

/**
 * The row cannot be written NOW and a later try may:
 *
 *  - `chain-unverified`, `not-in-chain`: this device cannot verify the group's
 *    membership chain now, or its verified head does not name this account yet
 *    (the link that admits it is still on its way);
 *  - `membership-not-on-server`: this device holds the account a member and the
 *    server does not (yet, or any more): one of the two is behind;
 *  - `profile-behind`: the profile publish that carries this epoch has not landed;
 *  - `hidden-on-server`: the server still holds the account hidden while this
 *    device shows it (the setting's own write is on its way).
 *
 * The row backs off like any retry and is parked after its attempts — never
 * retried for ever, and never settled: while it waits it is the one row of its
 * group, so a pass that finds the same inputs queues nothing beside it.
 */
export class GroupCardWaitingError extends Error {
  constructor(
    readonly why:
      | "chain-unverified"
      | "not-in-chain"
      | "membership-not-on-server"
      | "profile-behind"
      | "hidden-on-server",
  ) {
    super(`group-card-waiting: ${why}`);
    this.name = "GroupCardWaitingError";
  }
}

/** What a publish row came to, for the flusher's log and the specs. */
export type GroupCardPublishOutcome =
  | { kind: "published"; epoch: number }
  | {
      kind: "skipped";
      why:
        | "not-a-member"
        | "no-root"
        | "hidden"
        | "no-writable-key"
        | "up-to-date"
        | "sibling-key-not-held"
        | "root-behind"
        | "not-a-group";
    };

/** A row as the server serves it. */
interface ServedCard {
  user_id: string;
  archive_key_id: string;
  profile_epoch: number;
  sealed: string;
}

export interface GroupCardsDeps {
  selfUserId: () => string | null;
  selfDeviceId: () => Promise<string>;
  /** The device acts for its account right now (a roster member, session bound). */
  acts: () => boolean;
  rpc: Pick<RpcClient, "invoke">;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  cards: Pick<
    GroupCardRepository,
    | "listOwnGroups"
    | "ownGroup"
    | "settle"
    | "forget"
    | "sharedGroupsOf"
    | "conversationsOfGroups"
    | "ownPlacedWriteIn"
  >;
  keys: Pick<
    ProfileKeyRepository,
    "getOwnFresh" | "ownEpochFresh" | "getInbound" | "getInboundFresh" | "storeInbound"
  >;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  /** The archive side: which key seals, the sealing itself, the opening, a want for a key. */
  archive: Pick<
    GroupMessageCrypto,
    "cardSealingKey" | "sealOwnCard" | "openMemberCard" | "wantArchiveKeys"
  >;
  /** A key was stored: the account's other devices learn it from the keyring, queued in `tx`. */
  queueKeyring: (tx: Tx) => Promise<unknown>;
  profileSync: Pick<ProfileSync, "request">;
  run: (label: string, work: () => Promise<void>, onFailure: (err: unknown) => void) => void;
  isRunning: () => boolean;
  /**
   * Resolves after `ms`, or at once when the stack is closing: the gather window
   * and the bound of a wait for a key. The stack's own wait, so a read that waits
   * never outlives it.
   */
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}

interface Ask {
  ownerUserId: string;
  heldEpoch: number;
  done: (found: boolean) => void;
}

/** Rows of one group whose archive key is not held yet. */
interface AwaitingKey {
  conversationId: string;
  cards: ServedCard[];
}

type TakeVerdict =
  | { kind: "stored"; epoch: number }
  | { kind: "awaiting-key" }
  | { kind: "refused"; reason: string };

export class GroupCards {
  private reconcileAsked = false;
  private reconciling = false;
  private asks: Ask[] = [];
  private reading = false;
  /** Who waits for an archive key of a group to arrive, released by `keyArrived`. */
  private readonly keyWaiters = new Map<string, Array<() => void>>();
  /** The accounts whose card in a group could not be opened for want of its archive key. */
  private readonly awaitingKey = new Map<string, Set<string>>();
  /**
   * The conversations to watch for this account's own placed write, each with its
   * group: every public group where the last pass found the account hidden by the
   * setting and not yet shown, and that group's rooms. Empty: no write moves a card.
   */
  private watched = new Map<string, string>();
  /** Conversations a message or a reaction moved in, not checked yet. */
  private readonly writesSeen = new Set<string>();
  private checkingWrites = false;

  constructor(private readonly deps: GroupCardsDeps) {}

  private iso(): string {
    return new Date((this.deps.now ?? Date.now)()).toISOString();
  }

  // ---------------------------------------------------------------------------
  // write: the reconcile
  // ---------------------------------------------------------------------------

  /**
   * Something a group's row depends on may have moved (a membership, Ghost Trail
   * or its exception, the profile key, an archive key), or the app started: look
   * again. Coalesced and single-flight; a pass that finds nothing new queues nothing.
   */
  requestReconcile(reason: string): void {
    this.reconcileAsked = true;
    if (this.reconciling) return;
    this.reconciling = true;
    this.deps.run(
      "group_cards.reconcile",
      async () => {
        try {
          while (this.reconcileAsked) {
            this.reconcileAsked = false;
            if (!this.deps.isRunning() || !this.deps.acts()) return;
            await this.reconcile();
          }
        } finally {
          this.reconciling = false;
        }
      },
      err => logStepFailure("group_cards.reconcile_failed", err, { reason }),
    );
  }

  /**
   * A message or a reaction landed or moved in `conversationId` on this device.
   * Only this account's own write, placed by the server, in a public group where
   * it is hidden by Ghost Trail and not yet shown, lets its card show there: then,
   * and only then, a pass is asked. Any other conversation costs nothing, and a
   * burst (a catch-up of many messages) is read in one check per run: what arrives
   * while a check runs is read by the next, which starts when that one ends.
   */
  writesChanged(conversationId: unknown): void {
    if (typeof conversationId !== "string") return;
    // MUTATION: not filtered — every message of every chat reads the database.
    if (!this.watched.has(conversationId)) return;
    this.writesSeen.add(conversationId);
    if (this.checkingWrites) return;
    this.checkingWrites = true;
    this.deps.run(
      "group_cards.own_write",
      async () => {
        try {
          while (this.writesSeen.size > 0) {
            const batch = [...this.writesSeen];
            this.writesSeen.clear();
            const self = this.deps.selfUserId();
            if (!self || !this.deps.isRunning()) return;
            const shown = await this.deps.cards.ownPlacedWriteIn(self, batch, "fresh");
            // MUTATION: asked for any write — another member's message runs a pass.
            if (shown.some(id => this.watched.has(id))) {
              this.requestReconcile("own-write");
            }
          }
        } finally {
          this.checkingWrites = false;
        }
      },
      err => logStepFailure("group_cards.own_write_failed", err),
    );
  }

  /** One pass over every public group this account is in. Public for the specs. */
  async reconcile(): Promise<number> {
    const self = this.deps.selfUserId();
    if (!self) return 0;
    // The epoch alone: a pass follows every conversation change, and the sealed
    // root is opened only by a row that is about to seal with it.
    const ownEpoch = await this.deps.keys.ownEpochFresh(self);
    // No profile key on this device: there is nothing to seal, and nothing this
    // device may take down on a sibling's behalf. The root's arrival asks again.
    if (ownEpoch === null) return 0;
    const groups = await this.deps.cards.listOwnGroups(self, "fresh");
    const awaiting = groups.filter(g => g.hiddenBySetting && !g.visible).map(g => g.conversationId);
    this.watched =
      awaiting.length === 0
        ? new Map()
        : await this.deps.cards.conversationsOfGroups(awaiting, "fresh");
    let queued = 0;
    for (const group of groups) {
      const now: GroupCardInputs = {
        visible: group.visible,
        profileEpoch: ownEpoch,
        newestKeyId: group.newestKeyId,
      };
      if (!owesRow(group.settled, now)) continue;
      const added = await this.deps.db.runInTransaction(tx =>
        this.queuePublish(self, group.conversationId, tx),
      );
      if (added) queued += 1;
    }
    if (queued > 0) logger.info("group_cards.publish_queued", { groups: queued });
    return queued;
  }

  /**
   * One row per group, naming the group and nothing else; coalesced with a row
   * for that group still waiting (one in flight has already read its state and
   * does not cover what moved since).
   */
  private async queuePublish(self: string, conversationId: string, tx: Tx): Promise<boolean> {
    const waiting = await tx.get<{ queued: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox
                       WHERE op = ? AND status = 'PENDING'
                         AND json_extract(payload, '$.conversation_id') = ?) AS queued`,
      [GROUP_CARD_PUBLISH_OP, conversationId],
    );
    if (waiting?.queued === 1) return false;
    await this.deps.outbox.enqueue(tx, {
      op: GROUP_CARD_PUBLISH_OP,
      idempotency_key: `${self}:group-card:${conversationId}:${generateUUID()}`,
      // No `conversation_id` on the row itself: it rides the account's lane, so a
      // card that waits never stands in front of a message of the group.
      payload: { user_id: self, conversation_id: conversationId },
    });
    return true;
  }

  // ---------------------------------------------------------------------------
  // write: the row being sent
  // ---------------------------------------------------------------------------

  /**
   * Send one queued row (the flusher's callback): read what stands on the server,
   * decide against it, seal and write with compare-and-set. Whatever it comes to
   * is recorded as settled, except where a later look may answer otherwise.
   */
  async publish(row: OutboxRow): Promise<GroupCardPublishOutcome> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("GroupCards.publish: no account");
    const conversationId = conversationOf(row);

    for (let attempt = 0; attempt < MAX_GROUP_CARD_CAS_ATTEMPTS; attempt++) {
      const group = await this.deps.cards.ownGroup(self, conversationId, "fresh");
      if (!group) {
        // Left, removed or erased since the row was queued: the server dropped the
        // row in the commit that ended the membership.
        await this.deps.db.runInTransaction(tx => this.deps.cards.forget(conversationId, tx));
        return this.skipped("not-a-member");
      }
      const own = await this.deps.keys.getOwnFresh(self);
      if (!own) return this.skipped("no-root");
      const inputs: GroupCardInputs = {
        visible: group.visible,
        profileEpoch: own.epoch,
        newestKeyId: group.newestKeyId,
      };
      const settle = () =>
        this.deps.db.runInTransaction(tx => this.deps.cards.settle(conversationId, inputs, tx));

      let stored: ServedCard | null;
      try {
        stored = await this.readOwnRow(conversationId, self);
      } catch (err) {
        throw this.waitOr(err);
      }

      // Hidden here as far as this device knows: the server judges whether the
      // account showed itself, and a row it serves says it did. Nothing served:
      // nothing to write. Never a take-down: the server owns that.
      // MUTATION: the old take-down — a phone that holds only part of the history
      //   takes down the card a sibling wrote.
      if (!group.visible && !stored) {
        await settle();
        return this.skipped("hidden");
      }

      const sealing = await this.deps.archive.cardSealingKey(
        conversationId,
        stored?.archive_key_id ?? null,
      );
      // Nothing is decided on a chain this device cannot verify now, or whose head
      // does not name this account yet: the row waits and is tried again.
      // MUTATION: settled — a member admitted a moment ago never writes its row.
      if (sealing.kind === "unverified") throw new GroupCardWaitingError("chain-unverified");
      if (sealing.kind === "not-a-member") throw new GroupCardWaitingError("not-in-chain");

      const verdict = decideCard(
        stored ? { epoch: stored.profile_epoch, key: sealing.stored } : null,
        own.epoch,
        sealing.writable !== null,
        group.hiddenBySetting,
      );
      if (verdict !== "put") {
        if (verdict === "root-behind") {
          // A sibling rotated the profile key and wrote the row: this device asks
          // for its own profile, which is how it learns its root is behind.
          this.deps.profileSync.request([self], "sibling-updated");
        }
        await settle();
        return this.skipped(verdict);
      }
      const key = sealing.writable;
      if (!key) throw new Error("GroupCards.publish: a put with no key to seal under");

      const sealed = await this.deps.archive.sealOwnCard({
        key,
        epoch: own.epoch,
        cardKey: deriveProfileKey(own.root, PROFILE_TIER_CARD, self, own.epoch),
      });
      let outcome: WriteOutcome;
      try {
        outcome = await this.write(row, conversationId, self, stored, {
          archive_key_id: toBase64(key.keyId),
          profile_epoch: own.epoch,
          sealed: toBase64(sealed),
        });
      } catch (err) {
        const reason = refusalReason(err);
        if (reason === "group_only") {
          await settle();
          return this.skipped("not-a-group");
        }
        if (reason === "card_hidden") {
          // Hidden here, and the row it found went meanwhile (its last message or
          // reaction): settled as hidden. A device that shows the account still waits
          // for the server to agree (the setting's own write is on its way).
          // MUTATION: a wait for both — the row is parked and tried again for nothing.
          if (!group.visible) {
            await settle();
            return this.skipped("hidden");
          }
          throw new GroupCardWaitingError("hidden-on-server");
        }
        if (reason === "card_epoch") {
          const current = (err as RpcError).details?.current_epoch;
          if (typeof current === "number" && current > own.epoch) {
            this.deps.profileSync.request([self], "sibling-updated");
            await settle();
            return this.skipped("root-behind");
          }
          // The publish that carries this epoch has not landed yet.
          throw new GroupCardWaitingError("profile-behind");
        }
        throw this.waitOr(err);
      }
      if (outcome === "changed") continue;
      await settle();
      logger.info("group_cards.published", { conversationId, epoch: own.epoch });
      return { kind: "published", epoch: own.epoch };
    }
    throw new RpcError({
      code: "CONFLICT",
      message: `lost the card's compare-and-set ${MAX_GROUP_CARD_CAS_ATTEMPTS} times in one flush`,
      retryable: true,
      details: { reason: "card_changed" },
    });
  }

  /**
   * This device holds the account a member and the server does not: one of the two
   * is behind (the admission has not reached the server's rows, or the removal has
   * not reached this device's). A wait, never settled and never final: when the
   * removal lands here the row finds no membership and ends by itself. Any other
   * failure is returned as it came.
   */
  private waitOr(err: unknown): unknown {
    return refusalReason(err) === "not_a_participant"
      ? new GroupCardWaitingError("membership-not-on-server")
      : err;
  }

  private skipped(
    why: Extract<GroupCardPublishOutcome, { kind: "skipped" }>["why"],
  ): GroupCardPublishOutcome {
    logger.info("group_cards.publish_skipped", { why });
    return { kind: "skipped", why };
  }

  /** This account's own row in a group as the server holds it, or null. */
  private async readOwnRow(conversationId: string, self: string): Promise<ServedCard | null> {
    const cards = await this.fetch(conversationId, [self]);
    return cards.find(card => card.user_id === self) ?? null;
  }

  /**
   * One compare-and-set write: over exactly `expected`, or over nothing. A lost
   * race is `changed` (the caller reads again); every other refusal is thrown.
   */
  private async write(
    row: OutboxRow,
    conversationId: string,
    self: string,
    expected: ServedCard | null,
    card: { archive_key_id: string; profile_epoch: number; sealed: string } | null,
  ): Promise<WriteOutcome> {
    // A new request key per round: each round seals again from what it read.
    const nonce = `${row.idempotency_key}:${generateUUID()}`;
    try {
      await this.deps.rpc.invoke(
        GROUP_CARD_PUBLISH_OP,
        {
          user_id: self,
          nonce,
          sender_device_id: await this.deps.selfDeviceId(),
          conversation_id: conversationId,
          expected: expected
            ? { archive_key_id: expected.archive_key_id, profile_epoch: expected.profile_epoch }
            : null,
          card,
        },
        { idempotencyKey: nonce },
      );
      return "written";
    } catch (err) {
      if (refusalReason(err) === "card_changed") {
        logger.info("group_cards.changed_meanwhile", { outbox_id: row.outbox_id });
        return "changed";
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // read
  // ---------------------------------------------------------------------------

  /**
   * A co-member's card key is missing, or older than its profile (`heldEpoch`, 0
   * for none). Resolves true when a NEWER key was read from a public group shared
   * with it and stored — the profile is then fetched again — and false when the
   * group's rows gave nothing, so the caller asks the owner's devices as before.
   * Never rejects: a read that failed is "nothing found", and the want still goes.
   */
  resolve(ownerUserId: string, heldEpoch: number): Promise<boolean> {
    return new Promise<boolean>(done => {
      // A stack that is ending runs no more work: answered, never left waiting.
      if (!this.deps.isRunning()) {
        done(false);
        return;
      }
      this.asks.push({ ownerUserId, heldEpoch, done });
      if (this.reading) return;
      this.reading = true;
      this.deps.run(
        "group_cards.read",
        async () => {
          try {
            while (this.asks.length > 0) {
              // The asks of one profile read arrive one by one, each after its own
              // write: gathered for a moment, they are one read a group.
              await this.deps.sleep(GROUP_CARD_RESOLVE_GATHER_MS);
              const batch = this.asks.splice(0);
              if (!this.deps.isRunning() || !this.deps.acts()) {
                for (const ask of batch) ask.done(false);
                continue;
              }
              await this.answer(batch);
            }
          } finally {
            this.reading = false;
            // Whatever a failure left unanswered is answered "nothing found".
            for (const ask of this.asks.splice(0)) ask.done(false);
          }
        },
        err => logStepFailure("group_cards.read_failed", err),
      );
    });
  }

  /**
   * An archive key of a conversation reached this device. A read that waited for
   * it goes on; the accounts whose card could not be opened for want of it are
   * read again; and this account's own row may now be sealed under it.
   */
  keyArrived(conversationId: string): void {
    for (const release of this.keyWaiters.get(conversationId) ?? []) release();
    this.keyWaiters.delete(conversationId);
    const owners = this.awaitingKey.get(conversationId);
    if (owners && owners.size > 0) {
      this.awaitingKey.delete(conversationId);
      // Through the ordinary read: it finds the key still missing and asks here again.
      this.deps.profileSync.request([...owners], "want-answered");
    }
    this.requestReconcile("archive-key");
  }

  /**
   * One gathered batch. What opens is stored and answered AT ONCE; a row whose
   * archive key is not here yet is handed to a wait of its own, so one member's
   * card under a key still on its way never holds back the names beside it, nor
   * the asks that arrive meanwhile.
   */
  private async answer(batch: readonly Ask[]): Promise<void> {
    const asksOf = new Map<string, Ask[]>();
    for (const ask of batch) {
      const list = asksOf.get(ask.ownerUserId);
      if (list) list.push(ask);
      else asksOf.set(ask.ownerUserId, [ask]);
    }
    /** Answer every ask of an owner: found only when the key stored is newer than the asker held. */
    const settleOwner = (ownerUserId: string, storedEpoch: number | null) => {
      for (const ask of asksOf.get(ownerUserId) ?? []) {
        ask.done(storedEpoch !== null && storedEpoch > ask.heldEpoch);
      }
      asksOf.delete(ownerUserId);
    };
    let awaiting: AwaitingKey[] = [];
    try {
      awaiting = await this.read([...asksOf.keys()], settleOwner);
    } catch (err) {
      // The want is the fallback and it still goes: said, never thrown at the asker.
      logStepFailure("group_cards.read_failed", err);
    }
    const held = new Set(awaiting.flatMap(group => group.cards.map(card => card.user_id)));
    // Everyone the group's rows gave nothing for: the caller asks the owner's devices.
    for (const ownerUserId of [...asksOf.keys()]) {
      if (!held.has(ownerUserId)) settleOwner(ownerUserId, null);
    }
    for (const group of awaiting) this.waitForKey(group, settleOwner);
  }

  /**
   * Read the rows of `owners` from the public groups shared with each, store what
   * opens, and return the rows that wait for an archive key, by group.
   */
  private async read(
    owners: readonly string[],
    settleOwner: (ownerUserId: string, storedEpoch: number | null) => void,
  ): Promise<AwaitingKey[]> {
    const self = this.deps.selfUserId();
    if (!self) return [];
    const asked = owners.filter(id => id !== self);
    const shared = await this.deps.cards.sharedGroupsOf(self, asked, "fresh");
    const tally = { asked: 0, served: 0, stored: 0, refused: new Map<string, number>() };
    const refuse = (reason: string) =>
      tally.refused.set(reason, (tally.refused.get(reason) ?? 0) + 1);
    const found = new Set<string>();
    const awaiting = new Map<string, ServedCard[]>();

    try {
      for (let round = 0; round < MAX_GROUPS_TRIED; round++) {
        // Each account not found yet, in the next public group shared with it.
        const byGroup = new Map<string, string[]>();
        for (const owner of asked) {
          if (found.has(owner)) continue;
          const group = shared.get(owner)?.[round];
          if (!group) continue;
          const list = byGroup.get(group);
          if (list) list.push(owner);
          else byGroup.set(group, [owner]);
        }
        if (byGroup.size === 0) break;

        for (const [conversationId, ids] of byGroup) {
          const served: ServedCard[] = [];
          for (let at = 0; at < ids.length; at += GROUP_CARDS_FETCH_BATCH) {
            const page = ids.slice(at, at + GROUP_CARDS_FETCH_BATCH);
            tally.asked += page.length;
            try {
              served.push(...(await this.fetch(conversationId, page)));
            } catch (err) {
              // The server no longer holds this account a member there (its local
              // rows are behind): nothing is read from that group, the others go on.
              if (refusalReason(err) !== "not_a_participant") throw err;
              refuse("not_a_participant");
            }
          }
          tally.served += served.length;
          const named = new Set(ids);
          const storedNow: string[] = [];
          for (const card of served) {
            // Only what was asked for: a row for anyone else is not this read's to store.
            if (!named.has(card.user_id)) continue;
            const verdict = await this.take(conversationId, card);
            if (verdict.kind === "stored") {
              found.add(card.user_id);
              storedNow.push(card.user_id);
              tally.stored += 1;
              settleOwner(card.user_id, verdict.epoch);
            } else if (verdict.kind === "awaiting-key") {
              const list = awaiting.get(conversationId);
              if (list) list.push(card);
              else awaiting.set(conversationId, [card]);
            } else refuse(verdict.reason);
          }
          // The profiles those keys open are read now, group by group.
          if (storedNow.length > 0) this.deps.profileSync.request(storedNow, "grant-stored");
        }
      }
    } finally {
      const waits = [...awaiting.values()].reduce((n, cards) => n + cards.length, 0);
      logger.info("group_cards.read", {
        asked: tally.asked,
        served: tally.served,
        stored: tally.stored,
        awaiting_key: waits,
        refused:
          tally.refused.size === 0
            ? null
            : [...tally.refused].map(([reason, count]) => `${reason}:${count}`).join(","),
      });
    }
    // A card found in a later group needs no key of an earlier one.
    return [...awaiting]
      .map(([conversationId, cards]) => ({
        conversationId,
        cards: cards.filter(card => !found.has(card.user_id)),
      }))
      .filter(group => group.cards.length > 0);
  }

  /**
   * The archive key some rows of a group name is not here yet (a newcomer's key
   * arrives with its admission, a moment after the member rows do). Ask the group
   * for it, give it the time a hand-over takes, and judge those rows once more.
   * Past the bound the owners are answered "nothing found" — the caller asks their
   * devices, as before — and remembered, so the key's arrival reads them again.
   */
  private waitForKey(
    group: AwaitingKey,
    settleOwner: (ownerUserId: string, storedEpoch: number | null) => void,
  ): void {
    const owners = [...new Set(group.cards.map(card => card.user_id))];
    const giveUp = () => {
      for (const owner of owners) settleOwner(owner, null);
    };
    // A stack that began to end during the read starts no more work: a job handed
    // to it now would never run, and these asks would never be answered.
    // MUTATION: not asked — the asker's own job waits on a promise nobody settles.
    if (!this.deps.isRunning()) {
      giveUp();
      return;
    }
    this.deps.run(
      "group_cards.key_wait",
      async () => {
        const stored: string[] = [];
        try {
          const arrived = await this.awaitKey(
            group.conversationId,
            group.cards.map(card => card.archive_key_id),
          );
          const still = new Set<string>();
          if (arrived && this.deps.isRunning() && this.deps.acts()) {
            for (const card of group.cards) {
              const verdict = await this.take(group.conversationId, card);
              if (verdict.kind === "stored") {
                stored.push(card.user_id);
                settleOwner(card.user_id, verdict.epoch);
              } else if (verdict.kind === "awaiting-key") still.add(card.user_id);
            }
          } else {
            for (const owner of owners) still.add(owner);
          }
          if (still.size > 0) {
            // Another key than the one that arrived, or none within the bound.
            const owed = this.awaitingKey.get(group.conversationId) ?? new Set<string>();
            for (const owner of still) owed.add(owner);
            this.awaitingKey.set(group.conversationId, owed);
          }
          logger.info("group_cards.key_wait_ended", {
            arrived,
            stored: stored.length,
            still_awaiting: still.size,
          });
        } finally {
          if (stored.length > 0) this.deps.profileSync.request(stored, "grant-stored");
          giveUp();
        }
      },
      err => {
        logStepFailure("group_cards.key_wait_failed", err);
        giveUp();
      },
    );
  }

  /**
   * Judge one served row and store its key. Fail-closed, in this order: a key
   * already held at that epoch or above needs nothing; the row must be the fixed
   * size; the archive key it names must be held; it must open, name this group,
   * key and owner, and carry the owner account's signature; the epoch it was
   * SIGNED with must be the one it was served with; and it must still be newer
   * than what is held when the transaction that stores it reads again.
   */
  private async take(conversationId: string, card: ServedCard): Promise<TakeVerdict> {
    const held = await this.deps.keys.getInboundFresh(card.user_id, PROFILE_TIER_CARD);
    if (held && held.epoch >= card.profile_epoch) return { kind: "refused", reason: "not-newer" };
    // Decoding never refuses: whatever the text held, only the fixed size is a card.
    const sealed = fromBase64(card.sealed);
    if (sealed.length !== GROUP_CARD_SEALED_BYTES) return { kind: "refused", reason: "malformed" };
    const opened = await this.deps.archive.openMemberCard({
      groupId: conversationId,
      ownerUserId: card.user_id,
      archiveKeyId: card.archive_key_id,
      sealed,
    });
    if (!opened.ok) {
      return opened.reason === "awaiting-key"
        ? { kind: "awaiting-key" }
        : { kind: "refused", reason: opened.reason };
    }
    // MUTATION: the served epoch trusted — the server files a real, older card
    //   under a higher number and every later key of that member is ignored.
    if (opened.epoch !== card.profile_epoch) return { kind: "refused", reason: "epoch-mismatch" };
    const stored = await this.deps.db.runInTransaction(async tx => {
      const now = await this.deps.keys.getInbound(card.user_id, PROFILE_TIER_CARD, tx);
      if (now && now.epoch >= opened.epoch) return false;
      const kept = await this.deps.keys.storeInbound(
        {
          ownerUserId: card.user_id,
          tier: PROFILE_TIER_CARD,
          epoch: opened.epoch,
          key: opened.cardKey,
        },
        this.iso(),
        tx,
      );
      // The account's other devices learn it from the keyring, as for a grant.
      if (kept) await this.deps.queueKeyring(tx);
      return kept;
    });
    return stored
      ? { kind: "stored", epoch: opened.epoch }
      : { kind: "refused", reason: "not-newer" };
  }

  /** Ask for the archive keys by id and wait, bounded, for one of the group's to arrive. */
  private async awaitKey(conversationId: string, keyIds: readonly string[]): Promise<boolean> {
    let arrived = false;
    const arrival = new Promise<void>(resolve => {
      const release = () => {
        arrived = true;
        resolve();
      };
      const list = this.keyWaiters.get(conversationId);
      if (list) list.push(release);
      else this.keyWaiters.set(conversationId, [release]);
    });
    try {
      await this.deps.archive.wantArchiveKeys(conversationId, keyIds);
    } catch (err) {
      // The key may still be on its way by the admission's own hand-over.
      logStepFailure("group_cards.key_want_failed", err);
    }
    await Promise.race([arrival, this.deps.sleep(GROUP_CARD_KEY_WAIT_MS)]);
    return arrived;
  }

  private async fetch(conversationId: string, userIds: readonly string[]): Promise<ServedCard[]> {
    const answer = (await this.deps.rpc.invoke(GROUP_CARDS_FETCH_OP, {
      conversation_id: conversationId,
      user_ids: userIds,
    })) as { cards?: unknown } | undefined;
    if (!answer || !Array.isArray(answer.cards)) {
      throw new Error("group-cards.fetch answered no list of cards");
    }
    const cards: ServedCard[] = [];
    for (const raw of answer.cards as Array<Partial<ServedCard> | null>) {
      if (
        !raw ||
        typeof raw.user_id !== "string" ||
        typeof raw.archive_key_id !== "string" ||
        typeof raw.sealed !== "string" ||
        typeof raw.profile_epoch !== "number" ||
        !Number.isInteger(raw.profile_epoch) ||
        raw.profile_epoch < 1
      ) {
        throw new Error("group-cards.fetch answered a card that is not one");
      }
      cards.push({
        user_id: raw.user_id,
        archive_key_id: raw.archive_key_id,
        profile_epoch: raw.profile_epoch,
        sealed: raw.sealed,
      });
    }
    return cards;
  }
}

type WriteOutcome = "written" | "changed";

/** The conversation a queued row names. A row that names none was written by a bug. */
function conversationOf(row: OutboxRow): string {
  const payload = JSON.parse(row.payload) as { conversation_id?: unknown };
  if (typeof payload.conversation_id !== "string" || payload.conversation_id === "") {
    throw new Error("group-card.publish row names no conversation");
  }
  return payload.conversation_id;
}

/** The server's named reason for a refusal, or null when the failure is not one. */
function refusalReason(err: unknown): string | null {
  if (!(err instanceof RpcError)) return null;
  const reason = err.details?.reason;
  return typeof reason === "string" ? reason : null;
}

/**
 * Whether a group's row must be looked at again: the inputs moved since they
 * were last settled. A group never settled owes one look when there is an
 * archive key to seal under, hidden or not: a hidden account may still hold a row
 * the server keeps (it wrote there from another phone), which this device must
 * refresh after a rotation.
 */
export function owesRow(settled: GroupCardInputs | null, now: GroupCardInputs): boolean {
  // MUTATION: `now.visible &&` back — a recovered phone never refreshes its old row.
  if (!settled) return now.newestKeyId !== null;
  return (
    settled.visible !== now.visible ||
    settled.profileEpoch !== now.profileEpoch ||
    settled.newestKeyId !== now.newestKeyId
  );
}

/**
 * What a device does about its account's row in a group, given what stands on
 * the server. Written so two devices of one account converge and never take
 * turns overwriting each other:
 *
 *  - no row → put (when there is a key to seal under);
 *  - the stored epoch is older than this device's profile key → put;
 *  - it is newer → leave: this device's root is behind a sibling's rotation;
 *  - the same epoch → put ONLY when this device holds the stored row's archive
 *    key and that key's era is closed. A row under a writable key is as good as
 *    this device's own, and one under a key this device does not hold cannot be
 *    judged from here: a sibling that holds it will.
 *
 * HIDDEN BY GHOST TRAIL (`hidden`), a row is written only on the account's own
 * acts: its first placed write there (no row yet) or its own rotation (a newer
 * epoch). At the same epoch it is left whatever key seals it: a rewrite when an
 * era closes would move the row at the moment this device next runs, a sample of
 * its presence any member polling the rows could take. The row then holds the old
 * epoch's key, which whoever left already held; the rotation the removal owes
 * rewrites it under the newest era.
 */
export function decideCard(
  stored: { epoch: number; key: "writable" | "closed" | "not-held" | null } | null,
  ownEpoch: number,
  hasWritableKey: boolean,
  hidden = false,
): "put" | "up-to-date" | "no-writable-key" | "sibling-key-not-held" | "root-behind" | "hidden" {
  if (stored && stored.epoch > ownEpoch) return "root-behind";
  if (!stored || stored.epoch < ownEpoch) return hasWritableKey ? "put" : "no-writable-key";
  // MUTATION: dropped — a hidden member's row moves when an era closes, at a moment
  //   its phone ran.
  if (hidden) return "hidden";
  if (stored.key === "writable") return "up-to-date";
  if (stored.key === "not-held") return "sibling-key-not-held";
  // MUTATION: `put` whenever the keys differ — two devices holding two keys of one
  //   era overwrite each other's row at every pass.
  return hasWritableKey ? "put" : "no-writable-key";
}
