/**
 * Keep this account findable by its username and its pair code, and by nothing
 * else.
 *
 * A stranger who knows the name opens the account's SEALED INTRO RECORD
 * (`directoryLookup.ts`): the intro door, the account id and the signing device,
 * sealed under a key only the name's VOPRF output `y` gives. The server stores
 * the record and cannot open it; this device writes it. What it needs:
 *
 * - **`y` per form.** Obtained the way a stranger obtains it: one private
 *   evaluation of the account's own name (and code), one lookup token for both,
 *   the proof checked against the pinned key. Kept in the account record
 *   `directory-secret` (key = the form, sealed to the account's own devices,
 *   C4's `AccountRecords`) beside the value it is for, so every own device can
 *   republish without a token, and a value that changed is seen as stale.
 * - **The intro door.** The account record `intro` (`{door_id, token,
 *   expires_min}`, written by the primary when it mints one).
 * - **The device key.** The record is signed by this device's `I_dev`
 *   (`signAsThisDevice`), which every finder checks against the roster the intro
 *   door answers.
 *
 * WHEN. ANY device of the account publishes (the primary may be
 * closed, or on another account, for days). `republish()` is called by C3's `DoorKeeper`
 * after every intro-door mint (the primary's, pinned) and by this publisher
 * itself, on every device, when the own row changes (`users_changed` for this account: a
 * rename) or the own settings change (`user_settings_changed:<id>`: a pair code the server
 * accepted, at its seq) — so the device that makes the change publishes what it changed.
 *
 * WHAT. One `directory.publish { record: {form, blob, tag, door_min} }` per form that changed,
 * through the outbox (a write, durable and retried; the blob is a sealed record, no secret):
 * the username record, Invite Only or not (directory-find skips the username record of an
 * Invite Only account: nothing is removed, so turning it off needs nothing), and the
 * code record while the account has a code the server holds — the code as the settings row last
 * took it from the server's order (`invite_code_seq`), never one drawn here and not yet
 * accepted. Nothing is ever removed: a record for a name or a code the server replaced is
 * reached by no tag, and the account's vanish deletes them all.
 *
 * ORDER. The server orders the records, never the devices: a record is stored only while its
 * `tag` is the account's current one of the form and, for the tag held, only with a later door
 * (`door_min`, the intro door's expiry); anything else is `DIRECTORY_RECORD_STALE`, an expected
 * outcome the flusher names and closes (another device published as new, or this device's view
 * lagged). A rename's record is the CHILD of the `username.set` still on its way, so it never
 * reaches the server before the name it is sealed for, and closes with a refused rename.
 *
 * A form whose published door is what the secret record says was last published is not sent
 * again: each `directory-secret` (an account record every own device reads) carries
 * `published` (the intro door it was last sealed with), written in the transaction that queues
 * the publish.
 *
 * Every step that cannot run says why by name (`awaiting-intro`, a missing
 * token is the token source's own error) and leaves the published state as it
 * was: a finder then opens the last record, whose door still works until it
 * expires.
 */
import type { DirectorySecretBody } from "@/data/crypto/v2/accountRecord";
import {
  type DirectoryForm,
  DIRECTORY_FORMS,
  directorySecretOf,
  normalizeDirectoryValue,
  introRecordPublishedMark,
  sealIntroRecord,
  signIntroRecordWith,
} from "@/data/crypto/v2/directoryLookup";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { SqlArg, Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { generateUUID } from "@/shared/uuid";
import { USERNAME_SET_OP } from "@/core/use-cases/profile/publishProfile";
import {
  privateEvaluate,
  type DirectoryEvaluateDeps,
} from "@/core/use-cases/directory/privateLookup";

export const DIRECTORY_PUBLISH_OP = "directory.publish";

/** The `directory-secret` record's body (key = the form): one declaration, the record schema's. */
export type { DirectorySecretBody };

/** The `intro` record's body (key `self`, the primary writes it). */
export interface IntroRecordBody {
  door_id: string;
  token: string;
  expires_min: number;
}

/**
 * The part of C4's `AccountRecords` this publisher uses: the two kinds it reads
 * and the one it writes. `put` queues the record's write in `tx`.
 */
export interface DirectoryAccountRecords {
  put(
    kind: "directory-secret",
    key: DirectoryForm,
    body: DirectorySecretBody,
    tx: Tx,
  ): Promise<void>;
  read(kind: "directory-secret" | "intro", key: string, tx?: Tx): Promise<unknown | null>;
}

export interface DirectoryPublisherDeps {
  userId: string;
  deviceId: string;
  directory: DirectoryEvaluateDeps;
  records: DirectoryAccountRecords;
  signAsThisDevice: (message: Uint8Array) => Promise<Uint8Array>;
  db: {
    getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  };
  outbox: {
    enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
    /** The newest write of `op` of this account not settled yet (a rename on its way), or null. */
    newestUnsettledOfOp(op: string, userId: string, tx: Tx): Promise<{ outbox_id: string } | null>;
  };
  emitter: { on(event: string, handler: (payload?: unknown) => void): () => void };
  now?: () => number;
}

export type PublishOutcome =
  /** No intro door is recorded yet: nothing can be sealed (the next mint republishes). */
  | { kind: "awaiting-intro" }
  /** Everything published already matches the account's state. */
  | { kind: "unchanged" }
  | { kind: "queued"; published: DirectoryForm[] };

/**
 * What the account is findable by right now: each form's normalised value, or null. The code
 * is `undefined` while no server state of it is known here: a code drawn or cleared
 * on this device and not yet accepted — the record of the code the server still holds stays as
 * it is until the write's answer says otherwise.
 */
interface OwnState {
  username: string | null;
  code: string | null | undefined;
}

function readSecret(raw: unknown): DirectorySecretBody | null {
  if (raw === null) return null;
  const b = raw as Partial<DirectorySecretBody>;
  if (
    typeof b !== "object" ||
    typeof b.value !== "string" ||
    typeof b.y !== "string" ||
    fromBase64(b.y).length !== 64 ||
    !(b.published === null || typeof b.published === "string")
  ) {
    throw new Error("directory-secret record is not a secret body");
  }
  return { value: b.value, y: b.y, published: b.published };
}

function readIntro(raw: unknown): IntroRecordBody | null {
  if (raw === null) return null;
  const b = raw as Partial<IntroRecordBody>;
  if (
    typeof b !== "object" ||
    typeof b.door_id !== "string" ||
    typeof b.token !== "string" ||
    b.token === "" ||
    !Number.isSafeInteger(b.expires_min)
  ) {
    throw new Error("intro record is not an intro door");
  }
  return { door_id: b.door_id, token: b.token, expires_min: b.expires_min as number };
}

export class DirectoryPublisher {
  private running: Promise<PublishOutcome> | null = null;
  private rerun = false;

  constructor(private readonly deps: DirectoryPublisherDeps) {}

  /** Follow the own row and settings; returns the undo. */
  start(): () => void {
    const kick = () => {
      this.republish().catch(err =>
        logger.warn("directory.publish_failed", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    };
    const offUsers = this.deps.emitter.on("users_changed", payload => {
      if ((payload as { userId?: unknown } | undefined)?.userId === this.deps.userId) kick();
    });
    const offSettings = this.deps.emitter.on(`user_settings_changed:${this.deps.userId}`, kick);
    kick();
    return () => {
      offUsers();
      offSettings();
    };
  }

  /**
   * Bring the published records in line with the account's state. One pass at a
   * time; a call while one runs makes it run once more after (the state it read
   * may already be old).
   */
  republish(): Promise<PublishOutcome> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    const run = async (): Promise<PublishOutcome> => {
      let outcome: PublishOutcome;
      do {
        this.rerun = false;
        outcome = await this.pass();
      } while (this.rerun);
      return outcome;
    };
    this.running = run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async ownState(): Promise<OwnState> {
    const row = await this.deps.db.getFresh<{
      username: string | null;
      invite_code: string | null;
      invite_code_seq: number | null;
    }>(
      `SELECT u.username, s.invite_code, s.invite_code_seq
         FROM users u LEFT JOIN user_settings s ON s.user_id = u.user_id
        WHERE u.user_id = ?`,
      [this.deps.userId],
    );
    if (!row) throw new Error("directory: the account's own users row is missing");
    // A value without its form's shape has no tag the server could store: it is
    // not findable by it, so it is not published.
    return {
      username: row.username ? normalizeDirectoryValue("username", row.username) : null,
      // The code as the server last held it (its seq known), never a code mail or a draw put
      // here out of the server's order.
      code:
        row.invite_code_seq === null
          ? undefined
          : row.invite_code
            ? normalizeDirectoryValue("code", row.invite_code)
            : null,
    };
  }

  private async pass(): Promise<PublishOutcome> {
    // Through a transaction (the write connection): a rotation that just committed the new intro
    // door asked for this pass, and the read connection may still answer the old one, which
    // matches what was published — "unchanged", and the new door never published.
    // MUTATION: read on the read connection — after a recovery the directory names a dead door.
    const intro = readIntro(
      await this.deps.db.runInTransaction(tx => this.deps.records.read("intro", "self", tx)),
    );
    if (!intro) {
      logger.info("directory.publish_awaits_intro");
      return { kind: "awaiting-intro" };
    }
    const state = await this.ownState();
    const secrets = new Map<DirectoryForm, DirectorySecretBody | null>();
    for (const form of DIRECTORY_FORMS) {
      secrets.set(form, readSecret(await this.deps.records.read("directory-secret", form)));
    }

    // What each form is sealed under now; null or `undefined`: nothing to publish (no name or
    // code, or a code whose server state is not known here yet). Nothing is ever removed.
    const wanted = new Map<DirectoryForm, string | null | undefined>([
      ["username", state.username],
      ["code", state.code],
    ]);

    // Evaluate, with ONE token, every shown form whose secret is for another value. A VERIFY
    // token (the background budget), never a lookup one: publishing this account's own
    // record is not a search, and since any device publishes a device that
    // spent its day's searches could no longer publish a code it had just rotated.
    const stale = DIRECTORY_FORMS.filter(form => {
      const value = wanted.get(form);
      return typeof value === "string" && secrets.get(form)?.value !== value;
    }).map(form => ({ form, normalized: wanted.get(form) as string }));
    const fresh = new Map<DirectoryForm, DirectorySecretBody>();
    if (stale.length > 0) {
      const { secrets: evaluated } = await privateEvaluate(stale, "verify", this.deps.directory);
      for (const s of evaluated) {
        fresh.set(s.form, { value: s.normalized, y: toBase64(s.y), published: null });
      }
    }

    const nowMin = Math.floor((this.deps.now?.() ?? Date.now()) / 60_000);
    const records: Array<{
      form: DirectoryForm;
      blob: string;
      tag: string;
      secret: DirectorySecretBody;
    }> = [];
    const mark = introRecordPublishedMark(intro.door_id);
    for (const form of DIRECTORY_FORMS) {
      const value = wanted.get(form);
      if (typeof value !== "string") continue;
      const secret = fresh.get(form) ?? secrets.get(form) ?? null;
      if (!secret) throw new Error(`directory: no secret for ${form} after its evaluation`);
      if (secret.published === mark && !fresh.has(form)) continue;
      const s = directorySecretOf(form, secret.value, fromBase64(secret.y));
      const record = await signIntroRecordWith(
        {
          suite: CURRENT_SUITE.id,
          form,
          userId: this.deps.userId,
          introDoorId: intro.door_id,
          introDoorToken: intro.token,
          doorExpiresMin: intro.expires_min,
          publishedMin: nowMin,
          deviceId: this.deps.deviceId,
        },
        this.deps.signAsThisDevice,
      );
      records.push({
        form,
        blob: toBase64(sealIntroRecord(record, s.recordKey)),
        tag: s.tag,
        secret: { ...secret, published: mark },
      });
    }

    if (records.length === 0) return { kind: "unchanged" };
    await this.deps.db.runInTransaction(async tx => {
      // A rename's record waits for the rename the server has not answered yet: sealed for a
      // name whose tag the server does not hold, it would be refused stale (or, sent ahead,
      // read as nothing), and a refused rename closes it.
      const rename = records.some(r => r.form === "username")
        ? await this.deps.outbox.newestUnsettledOfOp(USERNAME_SET_OP, this.deps.userId, tx)
        : null;
      for (const r of records) {
        await this.deps.records.put("directory-secret", r.form, r.secret, tx);
        await this.deps.outbox.enqueue(tx, {
          op: DIRECTORY_PUBLISH_OP,
          idempotency_key: `directory_publish_${generateUUID()}`,
          payload: {
            record: { form: r.form, blob: r.blob, tag: r.tag, door_min: intro.expires_min },
          },
          ...(r.form === "username" && rename ? { parent_outbox_id: rename.outbox_id } : {}),
        });
      }
    });
    return { kind: "queued", published: records.map(r => r.form) };
  }
}
