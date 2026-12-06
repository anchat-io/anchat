/**
 * A push's account tag.
 *
 * A deposit's push goes to the DEVICE's topic, never to an account, and the wake names no
 * account: it carries a tag `t` that only this phone can map back to the account the deposit is
 * for. The server cannot compute it (Orama keeps only SHA-256 of the topic secret), so the device
 * computes it and registers it on its mailbox row (`mailbox.push-topic`); the server copies it
 * into the wake as it stands.
 *
 *   t = hex( HMAC-SHA-256(key = alert topic secret, msg = canonicalBytes(["anchat-push-tag-v1", mailbox_id]))[0..8] )
 *
 * The mailbox id is in the message because two accounts on one phone share a topic until Orama
 * A tag of the topic alone could not tell them apart. A new secret gives a new tag; Apple and
 * Google see the tag, never the account. Until Orama P1 a secret is drawn again only when the
 * provider token changes, so the tag lives as long as the token.
 */
import { hmacSha256, sha256 } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import { canonicalBytes } from "./canonical";

/** The first frame of the tag's message. Protocol, not configuration. */
export const LABEL_PUSH_TAG = "anchat-push-tag-v1";
/** 8 bytes of HMAC, as 16 lowercase hex characters. */
export const PUSH_TAG_BYTES = 8;
export const PUSH_TAG_PATTERN = /^[0-9a-f]{16}$/;
/** A topic secret's size (Orama accepts 16-64 bytes, `pkg/push/topic.go`). */
export const PUSH_TOPIC_SECRET_BYTES = 32;

const HEX_PATTERN = /^(?:[0-9a-f]{2})+$/;

/** The bytes of a lowercase hex text; anything else is refused by name. */
export function bytesOfHex(hex: string, what: string): Uint8Array {
  if (!HEX_PATTERN.test(hex)) throw new Error(`push tag: ${what} is not lowercase hex`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The tag a deposit to `mailboxId` carries while this phone's alert topic secret is `secretHex`. */
export function pushTagOf(secretHex: string, mailboxId: string): string {
  const secret = bytesOfHex(secretHex, "the topic secret");
  if (secret.length !== PUSH_TOPIC_SECRET_BYTES) {
    throw new Error(`push tag: the topic secret must be ${PUSH_TOPIC_SECRET_BYTES} bytes`);
  }
  if (typeof mailboxId !== "string" || mailboxId === "") {
    throw new Error("push tag: a mailbox id is required");
  }
  const mac = hmacSha256(secret, canonicalBytes([LABEL_PUSH_TAG, mailboxId]));
  return toHex(mac.slice(0, PUSH_TAG_BYTES));
}

/** The topic id Orama files a secret under: lowercase hex SHA-256 of its bytes (`TopicIDFromSecret`). */
export function pushTopicIdOf(secretHex: string): string {
  return toHex(sha256(bytesOfHex(secretHex, "the topic secret")));
}
