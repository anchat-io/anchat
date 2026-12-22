/**
 * The group log's pairwise controls: DM-class
 * group control events (`GROUP_CONTROL_EVENT_TYPES`, `groupEvent.ts`), opened with no
 * sender key. Each is read here strictly (every field, its type and length, nothing
 * else), and a control that does not read is dropped by name (`glog.control_malformed`).
 *
 *   glog.invite          { conversation_id, log_id, rev, entry_hash, receipt, invite_secret,
 *                          genesis_owner_pub, door }  the invitation, to the invitee
 *   glog.notice          { log_id, rev, entry_hash, receipt }  a wake, a reference:
 *                        the entry is read from the log, never carried
 *   glog.slot            { log_id, token_pub, put_count, slot_receipt }       a slot to read
 *   group.secret         { log_id, secrets, owner_roots?, conversation_id? }  own devices only
 *                        (`secrets` = [{ kind, k, ms }], 1 to `GROUP_SECRETS_MAX`: the
 *                        secret the control is about, the counter the log records for this
 *                        account, and the secret whose wrap opened the log's current
 *                        generation — what a sibling that starts the log needs to open it; every owner root this device holds
 *                        for the group, at most `OWNER_ROOTS_MAX`; the conversation names a log
 *                        a sibling does not follow yet: an own create or accept on another
 *                        device, or a device added to the account)
 *   group.secret-want    { log_id, k }                    own devices only
 *   group.rejoin-request { log_id, request, door }        to an admin
 *   group.rejoin-ask     { log_id, conversation_id?, door? }  to a re-listed member;
 *                        with the conversation and the admin's door, the re-announce of a
 *                        group to an account back from a full recovery: what it
 *                        follows the log by and asks to rejoin through — never an owner root
 *   group.leave-request  { log_id, link, device_proof }   to an admin
 *
 * Every byte field is lowercase hex (32-byte values) or standard base64 (the rest).
 */

import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { bytesOfHex, hexOf } from "@/data/crypto/v2/glogWire";
import type { BoxDoor } from "@/data/crypto/v2/glogMember";
import { logger } from "@/infrastructure/logger";
import type { GroupLogControlType } from "./ports";

export const GROUP_LOG_CONTROL_TYPES: readonly GroupLogControlType[] = [
  "glog.invite",
  "glog.notice",
  "glog.slot",
  "group.secret",
  "group.secret-want",
  "group.rejoin-request",
  "group.rejoin-ask",
  "group.leave-request",
];

export type GroupLogControl =
  | {
      type: "glog.invite";
      conversationId: string;
      logId: Uint8Array;
      rev: number;
      entryHash: Uint8Array;
      receipt: Uint8Array;
      /** The invite key's and the invite base's private halves: `glogMemberKeys(invite_secret)`. */
      inviteSecret: Uint8Array;
      /** The genesis owner key of the log, as the inviter's device holds it. */
      genesisOwnerPub: Uint8Array;
      /** The inviter's door minted for the invitee. */
      door: BoxDoor;
    }
  | {
      type: "glog.notice";
      logId: Uint8Array;
      rev: number;
      entryHash: Uint8Array;
      receipt: Uint8Array;
    }
  | {
      type: "glog.slot";
      logId: Uint8Array;
      tokenPub: Uint8Array;
      putCount: number;
      slotReceipt: Uint8Array;
    }
  | {
      type: "group.secret";
      logId: Uint8Array;
      /**
       * Every secret a sibling needs to open the log as this device does:
       * the one the control is about, the counter the log records for this account, and the one
       * whose wrap opened the current generation. Never empty, at most `GROUP_SECRETS_MAX`.
       */
      secrets: GroupSecret[];
      /** The owner roots the sender holds for the group; empty for a member. */
      ownerRoots: Uint8Array[];
      /** The group's conversation: what a sibling that does not follow the log yet starts it under. */
      conversationId: string | null;
    }
  | { type: "group.secret-want"; logId: Uint8Array; k: number }
  | { type: "group.rejoin-request"; logId: Uint8Array; request: Uint8Array; door: BoxDoor }
  | {
      type: "group.rejoin-ask";
      logId: Uint8Array;
      /**
       * The re-announce: the group's conversation, the announcing admin's door, and
       * the group's current admin key's signature over them (`recoveryAnnounceMessage`).
       */
      announce: RecoveryAnnounce | null;
    }
  | { type: "group.leave-request"; logId: Uint8Array; link: Uint8Array; deviceProof: Uint8Array };

/**
 * One secret of this account in a group: a member secret `ms[k]`, or the invite secret an
 * accept has not been rekeyed past yet (`kind: "invite"`, its counter 0).
 */
export interface GroupSecret {
  kind: "member" | "invite";
  k: number;
  ms: Uint8Array;
}

/**
 * The secrets one `group.secret` carries: the secret it is about, the counter the log records, the
 * one that opened the current generation — three distinct at most (a draw in flight over a
 * recorded counter whose rekey has not landed).
 */
export const GROUP_SECRETS_MAX = 3;

/** A re-announce's own fields. */
export interface RecoveryAnnounce {
  conversationId: string;
  door: BoxDoor;
  /** The admin generation whose key signed it. */
  adminGen: number;
  /** `Sign_{admin}(recoveryAnnounceMessage(…))`, 64 bytes. */
  adminSig: Uint8Array;
}

export class GroupLogControlMalformedError extends Error {
  constructor(type: string, field: string) {
    super(`GLOG_CONTROL_MALFORMED: ${type}.${field}`);
    this.name = "GroupLogControlMalformedError";
  }
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

function keys(type: string, f: Record<string, unknown>, want: string[], optional: string[] = []) {
  const allowed = new Set([...want, ...optional, "event_id", "conversation_id"]);
  for (const k of Object.keys(f))
    if (!allowed.has(k)) throw new GroupLogControlMalformedError(type, k);
  for (const k of want) if (!(k in f)) throw new GroupLogControlMalformedError(type, k);
}

function hex32(type: string, f: Record<string, unknown>, k: string): Uint8Array {
  const v = f[k];
  if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v))
    throw new GroupLogControlMalformedError(type, k);
  return bytesOfHex(v);
}

function b64(type: string, f: Record<string, unknown>, k: string, len?: number): Uint8Array {
  const v = f[k];
  if (typeof v !== "string" || !B64.test(v)) throw new GroupLogControlMalformedError(type, k);
  const b = fromBase64(v);
  if (toBase64(b) !== v || (len !== undefined && b.length !== len)) {
    throw new GroupLogControlMalformedError(type, k);
  }
  return b;
}

function int(type: string, f: Record<string, unknown>, k: string): number {
  const v = f[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    throw new GroupLogControlMalformedError(type, k);
  }
  return v;
}

/**
 * A group's owner roots in one `group.secret`: the owner's and any drawn for a change not
 * landed yet (an offer, a rotation). Bounded: a device holds a handful at most.
 */
export const OWNER_ROOTS_MAX = 8;

function ownerRoots(type: string, v: unknown): Uint8Array[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > OWNER_ROOTS_MAX) {
    throw new GroupLogControlMalformedError(type, "owner_roots");
  }
  return v.map(r => b64(type, { owner_roots: r }, "owner_roots", 32));
}

function groupSecrets(type: string, v: unknown): GroupSecret[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > GROUP_SECRETS_MAX) {
    throw new GroupLogControlMalformedError(type, "secrets");
  }
  const seen = new Set<string>();
  return v.map(e => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) {
      throw new GroupLogControlMalformedError(type, "secrets");
    }
    const f = e as Record<string, unknown>;
    if (Object.keys(f).length !== 3 || (f.kind !== "member" && f.kind !== "invite")) {
      throw new GroupLogControlMalformedError(type, "secrets");
    }
    const s: GroupSecret = { kind: f.kind, k: int(type, f, "k"), ms: b64(type, f, "ms", 32) };
    // An invite secret has one counter; the same secret twice is no list of distinct ones.
    // MUTATION: not refused — a list longer in effect than its bound says.
    const key = `${s.kind}:${s.k}`;
    if ((s.kind === "invite" && s.k !== 0) || seen.has(key)) {
      throw new GroupLogControlMalformedError(type, "secrets");
    }
    seen.add(key);
    return s;
  });
}

function door(type: string, v: unknown): BoxDoor {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new GroupLogControlMalformedError(type, "door");
  }
  const d = v as Record<string, unknown>;
  const ok =
    Object.keys(d).length === 4 &&
    typeof d.door_id === "string" &&
    d.door_id !== "" &&
    typeof d.token === "string" &&
    d.token !== "" &&
    typeof d.expires_min === "number" &&
    Number.isSafeInteger(d.expires_min) &&
    typeof d.issuer_device === "string" &&
    d.issuer_device !== "";
  if (!ok) throw new GroupLogControlMalformedError(type, "door");
  return {
    doorId: d.door_id as string,
    token: d.token as string,
    expiresMin: d.expires_min as number,
    issuerDevice: d.issuer_device as string,
  };
}

/** A door kept as its fields (a stored re-announce), read back strictly. */
export function readStoredDoor(v: unknown): BoxDoor {
  return door("stored", v);
}

export function doorFields(d: BoxDoor): Record<string, unknown> {
  return {
    door_id: d.doorId,
    token: d.token,
    expires_min: d.expiresMin,
    issuer_device: d.issuerDevice,
  };
}

/** Read a control's fields; throws `GroupLogControlMalformedError` by field. */
export function readGroupLogControl(type: string, f: Record<string, unknown>): GroupLogControl {
  switch (type) {
    case "glog.invite": {
      keys(type, f, [
        "conversation_id",
        "log_id",
        "rev",
        "entry_hash",
        "receipt",
        "invite_secret",
        "genesis_owner_pub",
        "door",
      ]);
      const conv = f.conversation_id;
      if (typeof conv !== "string" || conv === "" || conv.length > 64) {
        throw new GroupLogControlMalformedError(type, "conversation_id");
      }
      return {
        type,
        conversationId: conv,
        logId: hex32(type, f, "log_id"),
        rev: int(type, f, "rev"),
        entryHash: hex32(type, f, "entry_hash"),
        receipt: b64(type, f, "receipt", 64),
        inviteSecret: b64(type, f, "invite_secret", 32),
        genesisOwnerPub: hex32(type, f, "genesis_owner_pub"),
        door: door(type, f.door),
      };
    }
    case "glog.notice":
      // A REFERENCE to the entry, never the entry: the removal's link used to
      // ride here, up to 79872 bytes at the group rules' maxima, past the deposit's bound; no
      // reader ever read it — the receiver reads the log, the removed member included
      // (`removal_sealed`, under the generation it holds). A notice carrying it is an
      // older shape, refused by name.
      // MUTATION: `removal_link` allowed again — a removal's notice past the deposit bound.
      keys(type, f, ["log_id", "rev", "entry_hash", "receipt"]);
      return {
        type,
        logId: hex32(type, f, "log_id"),
        rev: int(type, f, "rev"),
        entryHash: hex32(type, f, "entry_hash"),
        receipt: b64(type, f, "receipt", 64),
      };
    case "glog.slot":
      keys(type, f, ["log_id", "token_pub", "put_count", "slot_receipt"]);
      return {
        type,
        logId: hex32(type, f, "log_id"),
        tokenPub: hex32(type, f, "token_pub"),
        putCount: int(type, f, "put_count"),
        slotReceipt: b64(type, f, "slot_receipt", 64),
      };
    case "group.secret":
      keys(type, f, ["log_id", "secrets"], ["owner_roots"]);
      if (
        f.conversation_id !== undefined &&
        (typeof f.conversation_id !== "string" ||
          f.conversation_id === "" ||
          f.conversation_id.length > 64)
      ) {
        throw new GroupLogControlMalformedError(type, "conversation_id");
      }
      return {
        type,
        logId: hex32(type, f, "log_id"),
        secrets: groupSecrets(type, f.secrets),
        ownerRoots: f.owner_roots === undefined ? [] : ownerRoots(type, f.owner_roots),
        conversationId: (f.conversation_id as string | undefined) ?? null,
      };
    case "group.secret-want":
      keys(type, f, ["log_id", "k"]);
      return { type, logId: hex32(type, f, "log_id"), k: int(type, f, "k") };
    case "group.rejoin-request":
      keys(type, f, ["log_id", "request", "door"]);
      return {
        type,
        logId: hex32(type, f, "log_id"),
        request: b64(type, f, "request"),
        door: door(type, f.door),
      };
    case "group.rejoin-ask": {
      keys(type, f, ["log_id"], ["door", "admin_gen", "admin_sig"]);
      // The re-announce carries both or neither: a door without the conversation it is for (or
      // the reverse) is no re-announce.
      if (f.door === undefined) {
        // `conversation_id` may ride every control's envelope: a plain ask names no door.
        return { type, logId: hex32(type, f, "log_id"), announce: null };
      }
      const conv = f.conversation_id;
      if (typeof conv !== "string" || conv === "" || conv.length > 64) {
        throw new GroupLogControlMalformedError(type, "conversation_id");
      }
      return {
        type,
        logId: hex32(type, f, "log_id"),
        announce: {
          conversationId: conv,
          door: door(type, f.door),
          adminGen: int(type, f, "admin_gen"),
          adminSig: b64(type, f, "admin_sig", 64),
        },
      };
    }
    case "group.leave-request":
      keys(type, f, ["log_id", "link", "device_proof"]);
      return {
        type,
        logId: hex32(type, f, "log_id"),
        link: b64(type, f, "link"),
        deviceProof: b64(type, f, "device_proof"),
      };
    default:
      throw new GroupLogControlMalformedError(type, "type");
  }
}

/** The fields a control is sent with (the inverse of `readGroupLogControl`). */
export function groupLogControlFields(c: GroupLogControl): Record<string, unknown> {
  switch (c.type) {
    case "glog.invite":
      return {
        conversation_id: c.conversationId,
        log_id: hexOf(c.logId),
        rev: c.rev,
        entry_hash: hexOf(c.entryHash),
        receipt: toBase64(c.receipt),
        invite_secret: toBase64(c.inviteSecret),
        genesis_owner_pub: hexOf(c.genesisOwnerPub),
        door: doorFields(c.door),
      };
    case "glog.notice":
      return {
        log_id: hexOf(c.logId),
        rev: c.rev,
        entry_hash: hexOf(c.entryHash),
        receipt: toBase64(c.receipt),
      };
    case "glog.slot":
      return {
        log_id: hexOf(c.logId),
        token_pub: hexOf(c.tokenPub),
        put_count: c.putCount,
        slot_receipt: toBase64(c.slotReceipt),
      };
    case "group.secret":
      return {
        log_id: hexOf(c.logId),
        secrets: c.secrets.map(s => ({ kind: s.kind, k: s.k, ms: toBase64(s.ms) })),
        ...(c.ownerRoots.length ? { owner_roots: c.ownerRoots.map(r => toBase64(r)) } : {}),
        ...(c.conversationId ? { conversation_id: c.conversationId } : {}),
      };
    case "group.secret-want":
      return { log_id: hexOf(c.logId), k: c.k };
    case "group.rejoin-request":
      return { log_id: hexOf(c.logId), request: toBase64(c.request), door: doorFields(c.door) };
    case "group.rejoin-ask":
      return {
        log_id: hexOf(c.logId),
        ...(c.announce
          ? {
              conversation_id: c.announce.conversationId,
              door: doorFields(c.announce.door),
              admin_gen: c.announce.adminGen,
              admin_sig: toBase64(c.announce.adminSig),
            }
          : {}),
      };
    case "group.leave-request":
      return {
        log_id: hexOf(c.logId),
        link: toBase64(c.link),
        device_proof: toBase64(c.deviceProof),
      };
  }
}

/** Where a read control goes: the group log's runtime, in the deposit's transaction. */
export interface GroupLogControlHandler {
  onControl(
    from: { userId: string; deviceId: string },
    c: GroupLogControl,
    tx: import("@/infrastructure/db").Tx,
  ): Promise<void>;
}

/**
 * Where the delivery plane hands the group log's controls. The account's
 * group-log runtime is attached once the device serves the account and its own roster chain
 * is read (`attach`); a deposit can be opened before that. Such a control is KEPT, in the
 * deposit's own transaction (`group_log_controls_held`, migration 0241): an invitation is
 * sent once and never repeated, so dropping it lost the group for good.
 * When the runtime attaches, each held control is handed to it in a transaction of its own,
 * which deletes the row (`glog.control_held`, `glog.control_released`); one the runtime
 * throws on stays held, said by name, and is handed again at the next attach.
 */
export class GroupLogControlInbox implements GroupLogControlHandler {
  private runtime: GroupLogControlHandler | null = null;
  private draining: Promise<number> | null = null;

  constructor(
    private readonly deps: {
      db: {
        runInTransaction<T>(fn: (tx: import("@/infrastructure/db").Tx) => Promise<T>): Promise<T>;
      };
      nowMs: () => number;
      /**
       * A `glog.notice` held: its receipt noted now, in the same transaction
       * (`noteHeldNoticeReceipt`), so the group is known to be behind until the attach reads it.
       */
      noteHeldNotice?: (
        c: Extract<GroupLogControl, { type: "glog.notice" }>,
        tx: import("@/infrastructure/db").Tx,
      ) => Promise<unknown>;
      /**
       * The group log attaches in this run (the serving run has begun: its first page starts
       * the log, whose first step reads every group known to be behind). Only then is a held
       * notice's receipt noted. A push wake's stack never attaches the log: a receipt noted there
       * would hold every listed member's message until the app is opened, where today the wake
       * tells them. Absent: never.
       */
      attachFollows?: () => boolean;
    },
  ) {}

  /**
   * Attach (or detach, null) the runtime. Attaching hands it every held control; the
   * promise settles once they were handed (the composition root runs it as a job).
   */
  attach(runtime: GroupLogControlHandler | null): Promise<number> {
    this.runtime = runtime;
    if (!runtime) return Promise.resolve(0);
    return this.release();
  }

  async onControl(
    from: { userId: string; deviceId: string },
    c: GroupLogControl,
    tx: import("@/infrastructure/db").Tx,
  ): Promise<void> {
    if (!this.runtime) {
      // MUTATION: dropped as before (`return` only) — an invitation that arrives while the
      // device starts is lost, and its group never appears.
      await tx.execute(
        `INSERT INTO group_log_controls_held
           (from_user_id, from_device_id, type, fields, held_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
        [
          from.userId,
          from.deviceId,
          c.type,
          JSON.stringify(groupLogControlFields(c)),
          this.deps.nowMs(),
        ],
      );
      // MUTATION: noted whatever follows — in a push wake the group is held behind a read that
      //   never comes, and its messages are not told.
      if (c.type === "glog.notice" && this.deps.attachFollows?.()) {
        await this.deps.noteHeldNotice?.(c, tx);
      }
      logger.info("glog.control_held", { type: c.type });
      return;
    }
    await this.runtime.onControl(from, c, tx);
  }

  /** Hand every held control to the attached runtime, oldest first; one run at a time. */
  release(): Promise<number> {
    if (this.draining) return this.draining;
    const run = (async () => {
      let handed = 0;
      // Rows at or below `after` were handed (and deleted) or failed in this run.
      let after = 0;
      for (;;) {
        const runtime = this.runtime;
        if (!runtime) return handed;
        const row = await this.deps.db.runInTransaction(tx =>
          tx.get<{
            held_id: number;
            from_user_id: string;
            from_device_id: string;
            type: string;
            fields: string;
          }>(
            `SELECT held_id, from_user_id, from_device_id, type, fields
               FROM group_log_controls_held
              WHERE held_id > ?
              ORDER BY held_id LIMIT 1`,
            [after],
          ),
        );
        if (!row) return handed;
        after = row.held_id;
        try {
          const ok = await this.deps.db.runInTransaction(async tx => {
            await tx.execute(`DELETE FROM group_log_controls_held WHERE held_id = ?`, [
              row.held_id,
            ]);
            let c: GroupLogControl;
            try {
              c = readGroupLogControl(row.type, JSON.parse(row.fields) as Record<string, unknown>);
            } catch (err) {
              if (
                !(err instanceof GroupLogControlMalformedError) &&
                !(err instanceof SyntaxError)
              ) {
                throw err;
              }
              // Written by this inbox from a control that read: one that no longer reads is
              // dropped by name, as the plane drops a malformed control.
              logger.warn("glog.control_malformed", { type: row.type, reason: "held" });
              return false;
            }
            await runtime.onControl(
              { userId: row.from_user_id, deviceId: row.from_device_id },
              c,
              tx,
            );
            return true;
          });
          if (ok) {
            handed++;
            logger.info("glog.control_released", { type: row.type });
          }
        } catch (err) {
          // The runtime threw on it: the delete rolled back with it, so the control stays
          // held, said by name, and is handed again at the next attach.
          logger.error("glog.control_release_failed", err instanceof Error ? err : undefined, {
            type: row.type,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })().finally(() => {
      this.draining = null;
    });
    this.draining = run;
    return run;
  }
}
