/**
 * Draw, seal and publish this device's prekeys.
 *
 * Called by the identity bootstrap once this device is a member of its
 * account, to seed both pools, and then whenever a pool falls below its
 * low-water mark.
 *
 * SAME ORDERING RULE AS THE DEVICE KEYS, SAME REASON
 *
 * Private halves are sealed and written locally BEFORE the publish is
 * enqueued, in one transaction. Publishing first would let a peer fetch a
 * bundle whose private half this device never stored — and because prekeys are
 * random by design, that key cannot be regenerated. The handshake would
 * fail with nothing to point at.
 *
 * ONE PUBLISH PER CALL, DELIBERATELY — AND A ROTATION IS ITS OWN
 *
 * The server accepts at most 90 one-time prekeys per request (the host caps a
 * batch at 100 statements, and exceeding it is deterministic). Filling the msg
 * pool from empty therefore takes two calls. This function does NOT loop to
 * fill the pool: it draws one batch, enqueues one publish, and returns what it
 * did. Looping here would put an unbounded amount of key material into a
 * single transaction and a single outbox row, and a partial failure would be
 * far harder to reason about than "call it again".
 */

import type { Tx } from "@/infrastructure/db";
import type {
  DevicePrekeySecretRepository,
  DevicePrekeySecretRow,
} from "@/data/repositories/DevicePrekeySecretRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import {
  generateOneTimePrekeys,
  generateSignedPrekey,
  replenishCount,
  type PrekeyPool,
} from "@/data/crypto/v2/prekeyGeneration";
import { openDeviceIdentitySecret } from "@/data/crypto/v2/secretStore";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { generateUUID } from "@/shared/uuid";

interface PublishPrekeysInput {
  userId: string;
  deviceId: string;
  /** The signed date of the keys, served to anyone signed in: the day. */
  createdAt: string;
  /** Which pool to top up. Call once per pool. */
  pool: PrekeyPool;
  /** Unused prekeys this device still holds for the pool. */
  remaining: number;
  /**
   * Draw a new signed prekey in this call (daily), numbered `spkSeq`
   * — above every number this device or the server holds (`planSignedPrekey`).
   * Null: no rotation, only a top-up.
   *
   * The previous pair is NOT retired here. Its grace runs from the SERVER's
   * acceptance of this one, which this device learns from the
   * publish's ack or from the bundle the server serves; until then both pairs
   * open bootstraps, and the old one stays current.
   */
  rotate: { spkSeq: number } | null;
  /**
   * Unique id source. A repeated id collides with an existing row, the
   * server's INSERT OR IGNORE drops it silently, and the device is left
   * holding a private half whose public half was never published. Never a
   * time: `prekeys.fetch` serves the ids to anyone signed in.
   */
  nextKeyId: (kind: "spk" | "opk") => string;
}

export interface PublishPrekeysDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  prekeySecrets: DevicePrekeySecretRepository;
  /** The pair's number, recorded with its secret (migration 0149). */
  signedPrekeyMarks: Pick<SignedPrekeyMarkRepository, "insertPending">;
  outbox: OutboxRepository;
  wrapKey: Uint8Array;
}

/**
 * A new prekey id: its kind and a UUID v4 (122 random bits, 32 hex), nothing
 * else. Not a timestamp (`prekeys.fetch` serves ids to anyone with key access,
 * and a stamp would tell them when this phone last ran); not the device id or a
 * counter (the ids travel inside every handshake header, and a fixed width
 * keeps every handshake the same size whatever key, device or pass it names).
 */
export function newPrekeyId(kind: "spk" | "opk"): string {
  return `${kind}-${generateUUID().replace(/-/g, "")}`;
}

/** The outbox key of a signed prekey's publish: one row per pair, deduped on retry. */
export function signedPrekeyPublishKey(userId: string, deviceId: string, spkId: string): string {
  return `${userId}:${deviceId}:prekeys:${spkId}`;
}

interface PublishPrekeysResult {
  oneTimePrekeysDrawn: number;
  signedPrekeyId: string | null;
}

export async function publishPrekeys(
  input: PublishPrekeysInput,
  deps: PublishPrekeysDeps,
): Promise<PublishPrekeysResult> {
  // A rotation publishes the signed prekey ALONE. The server accepts it by
  // number and may refuse it for good (`spk_seq_stale`); one-time prekeys
  // riding in the same request would be refused with it, leaving this device
  // holding private halves whose public halves the server never took.
  const count = input.rotate ? 0 : replenishCount(input.pool, input.remaining);
  if (count === 0 && !input.rotate) {
    // Above the low-water mark and no rotation due. Doing nothing is the
    // correct outcome and is reported as such rather than as an error.
    return { oneTimePrekeysDrawn: 0, signedPrekeyId: null };
  }

  const rows: DevicePrekeySecretRow[] = [];
  const payload: Record<string, unknown> = {
    device_id: input.deviceId,
    created_at: input.createdAt,
  };

  let signedPrekeyId: string | null = null;

  if (input.rotate) {
    // The device's own signing key, read back from the sealed identity row.
    // It is never held in application state between calls — signing material
    // is opened, used, and left to go out of scope.
    const identityRow = await deps.prekeySecrets.findOne(
      input.deviceId,
      "identity",
      input.deviceId,
    );
    if (!identityRow) {
      // Not recoverable by retrying: a device cannot sign a prekey without its
      // identity. Whoever calls this before provisioning has a bug, and hiding
      // it behind a silent skip would publish an unsigned pool.
      throw new Error(`publishPrekeys: device ${input.deviceId} has no sealed identity`);
    }
    const identity = openDeviceIdentitySecret(identityRow.sealed_secret, deps.wrapKey);

    const spkId = input.nextKeyId("spk");
    // Drawn, sealed and signed by the native core: the pair's private halves
    // are never in JS, only the sealed blob that is stored below.
    const spk = await generateSignedPrekey(
      input.deviceId,
      spkId,
      input.rotate.spkSeq,
      input.createdAt,
      identity.ed25519Seed,
      deps.wrapKey,
    );
    signedPrekeyId = spkId;

    rows.push({
      device_id: input.deviceId,
      kind: "spk",
      key_id: spkId,
      pool: null,
      sealed_secret: spk.sealedSecret,
      created_at: input.createdAt,
      retired_at: null,
      // The set signed into the pair: what a handshake naming it is judged
      // against, whatever this build accepts by then.
      session_suites: spk.sessionSuites,
    });

    payload.signed_prekey = {
      suite: spk.suite,
      // The advertisement: signed inside the pair, stored and served by
      // the server beside it, checked by every peer that fetches it.
      session_suites: spk.sessionSuites,
      spk_id: spkId,
      spk_seq: input.rotate.spkSeq,
      x25519_spk_pub: toBase64(spk.x25519Pub),
      mlkem_spk_pub: toBase64(spk.mlkemPub),
      device_sig: toBase64(spk.deviceSig),
    };
  }

  if (count > 0) {
    const opks = await generateOneTimePrekeys(
      deps.wrapKey,
      Array.from({ length: count }, () => input.nextKeyId("opk")),
    );
    for (const o of opks) {
      rows.push({
        device_id: input.deviceId,
        kind: "opk",
        key_id: o.keyId,
        pool: input.pool,
        sealed_secret: o.sealedSecret,
        created_at: input.createdAt,
        retired_at: null,
        session_suites: null,
      });
    }
    payload.one_time_prekeys = opks.map(o => ({
      opk_id: o.keyId,
      x25519_opk_pub: toBase64(o.x25519Pub),
      mlkem_opk_pub: toBase64(o.mlkemPub),
      pool: input.pool,
    }));
  }

  await deps.db.runInTransaction(async tx => {
    await deps.prekeySecrets.insertMany(rows, tx);

    // The idempotency key names the SPK when one is being rotated, and
    // otherwise the first one-time prekey id. Both are unique to this batch
    // (random ids), so a retry of the same publish dedupes while a genuinely
    // new batch does not collide with it.
    const batchKey = signedPrekeyId
      ? signedPrekeyPublishKey(input.userId, input.deviceId, signedPrekeyId)
      : `${input.userId}:${input.deviceId}:prekeys:${
          (payload.one_time_prekeys as Array<{ opk_id: string }>)[0].opk_id
        }`;

    await deps.outbox.enqueue(tx, {
      op: "prekeys.publish",
      idempotency_key: batchKey,
      payload,
    });

    // The pair's number, with its secret and its publish, in this transaction:
    // the device's high-water mark can never be behind a pair it has drawn.
    if (signedPrekeyId && input.rotate) {
      await deps.signedPrekeyMarks.insertPending(
        {
          userId: input.userId,
          deviceId: input.deviceId,
          spkId: signedPrekeyId,
          spkSeq: input.rotate.spkSeq,
        },
        tx,
      );
    }
  });

  return {
    oneTimePrekeysDrawn: count,
    signedPrekeyId,
  };
}
