/**
 * Sign a queued retry request as it is sent.
 *
 * Every attempt: the server holds `requested_at` within ten minutes of its own
 * clock, so a signature kept from an earlier attempt would age out while the
 * row waited behind a backoff. The request id stays the row's, so the server
 * stores each item once however often it is sent.
 */

import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { signAsDevice } from "@/data/crypto/v2/joinProtocol";
import { retryRequestBytes } from "@/data/crypto/v2/retryRequest";
import { userActionStands, type RetryRequestPayload } from "@/infrastructure/sync/retryRequests";

interface SignRetryRequestDeps {
  userId: string;
  /** This device's id and `I_dev` secret key, loaded for this signature. */
  loadDevice: () => Promise<{ deviceId: string; secretKey: Uint8Array; suite: number }>;
  /** Server time, for a time the server checks (`ServerClock.issuedAtIso`). */
  requestedAtIso: () => string;
  /** This device's clock, which the user's action was recorded on. */
  deviceNowMs: () => number;
}

export async function signRetryRequest(
  payload: RetryRequestPayload,
  deps: SignRetryRequestDeps,
): Promise<Record<string, unknown>> {
  const device = await deps.loadDevice();
  const requestedAt = deps.requestedAtIso();
  const sig = signAsDevice(
    retryRequestBytes({
      suite: device.suite,
      requestId: payload.request_id,
      userId: deps.userId,
      deviceId: device.deviceId,
      conversationId: payload.conversation_id,
      senderUserId: payload.sender_user_id,
      retryClass: payload.class,
      items: payload.items,
      requestedAt,
    }),
    device.secretKey,
  );
  return {
    request_id: payload.request_id,
    sender_device_id: device.deviceId,
    conversation_id: payload.conversation_id,
    sender_user_id: payload.sender_user_id,
    class: payload.class,
    items: payload.items,
    requested_at: requestedAt,
    user_action: userActionStands(payload, deps.deviceNowMs()),
    sig: toBase64(sig),
  };
}

/**
 * A contact's request, signed ONCE, when its `dm.control` row is planned
 * — the inner bytes of its `retry.request` deposit.
 *
 * Not every attempt, as the server's op is: the answering device is what
 * judges the age now (72 hours, `answerRetries`), not a server holding
 * `requested_at` within ten minutes, and the scheduler keeps the planned
 * bytes on the row so a re-seal past the accept window sends the same request. The request carries the device's account-signed credential beside
 * it, because no server stands between the two devices to serve it: the
 * answering device verifies the credential under the requester's roster and
 * the signature under the credential, as it does a server-listed request.
 *
 * Bytes: UTF-8 JSON of the signed wire plus `credential` (base64 of the
 * credential as it travels, `encodeCredential`).
 */
export async function signRetryRequestDeposit(
  payload: RetryRequestPayload,
  deps: SignRetryRequestDeps & {
    /** This device's credential as it travels (`ThisDeviceCosigner.credentialBytes`). */
    loadCredentialBytes: () => Promise<Uint8Array>;
  },
): Promise<Uint8Array> {
  const wire = await signRetryRequest(payload, deps);
  // The keys by the hash the roster pins, never the keys: the answering
  // device holds them, as the credential this deposit's certificate is verified under.
  const keysHash = toBase64(deviceKeysHash(decodeCredential(await deps.loadCredentialBytes())));
  return new TextEncoder().encode(JSON.stringify({ ...wire, keys_hash: keysHash }));
}
