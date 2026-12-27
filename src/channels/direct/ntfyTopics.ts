/**
 * The APK's ntfy topics, one per account signed in on this phone: a secret (whoever knows a topic
 * can read its stream), so never in plain storage.
 *
 * One secure-store item for the phone, `{"v":1,"topics":{"<userId>":"anchat_<32 hex>"}}`: no
 * account in its name. Read once per process and held; a write replaces the item, then the copy.
 * Every read and write goes through one chain, so two callers at start (the registration and the
 * receiver) get one topic: before, each could find none and make its own, and the service then
 * listened on one topic while the gateway was given the other.
 *
 * An earlier build kept each topic in plain storage under `@anchat:ntfy-topic:v1:<userId>` (a key
 * the phone store carried over with the rest). The first ask for an account with no entry takes
 * that value into the item, and removes the old key only once the item is written: a write that
 * fails loses nothing. When nothing usable is found a new topic is made; the keeper registers it
 * and the service is started on it.
 */
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import * as SecureStore from "expo-secure-store";

import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { logger } from "@/infrastructure/logger";

const TOPICS_ITEM = "anchat-ntfy-topics-v1";
const secureOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

/** Where an earlier build kept an account's topic in plain storage. */
const RETIRED_KEY_PREFIX = "@anchat:ntfy-topic:v1:";

/** ntfy's topic: one path segment, `^[-_A-Za-z0-9]{1,64}$`. */
const TOPIC = /^[-_A-Za-z0-9]{1,64}$/;

type Topics = Record<string, string>;

/** The item's topics, held after the first read of this process. */
let held: Topics | null = null;
let chain: Promise<unknown> = Promise.resolve();

/** `run` after every call asked before it, whatever they came to. */
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  // MUTATION: no chain — two callers at start each make a topic.
  const turn = chain.then(run, run);
  chain = turn.catch(() => undefined);
  return turn;
}

/** The item's topics; only well-formed entries count. A malformed item is said by name and reads as none. */
function parse(raw: string | null): Topics {
  if (raw === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = null;
  }
  const topics =
    typeof value === "object" && value !== null && (value as { v?: unknown }).v === 1
      ? (value as { topics?: unknown }).topics
      : null;
  if (typeof topics !== "object" || topics === null) {
    logger.warn("ntfy.topics_unreadable");
    return {};
  }
  const out: Topics = {};
  for (const [userId, topic] of Object.entries(topics)) {
    if (typeof topic === "string" && TOPIC.test(topic)) out[userId] = topic;
  }
  return out;
}

async function load(): Promise<Topics> {
  if (held) return held;
  const loaded = parse(await SecureStore.getItemAsync(TOPICS_ITEM, secureOptions));
  held = loaded;
  return loaded;
}

/** The item becomes `topics` (none: deleted), then the copy. A failure throws and changes neither. */
async function store(topics: Topics): Promise<void> {
  if (Object.keys(topics).length === 0) {
    await SecureStore.deleteItemAsync(TOPICS_ITEM, secureOptions);
  } else {
    await secureStoreSetItem(TOPICS_ITEM, JSON.stringify({ v: 1, topics }), secureOptions);
  }
  held = topics;
}

async function newTopic(): Promise<string> {
  const { randomBytes } = await import("@/data/crypto/core");
  const { toHex } = await import("@/data/crypto/utils/encoding");
  return `anchat_${toHex(randomBytes(16))}`; // 39 chars, one segment: always valid
}

/** The account's topic, made on first use. One at a time: two callers get the same topic. */
export function topicFor(userId: string): Promise<string> {
  return inTurn(async () => {
    const topics = await load();
    const known = topics[userId];
    if (known) return known;
    const retiredKey = RETIRED_KEY_PREFIX + userId;
    const retired = await phoneStorage.getItem(retiredKey);
    const topic = retired !== null && TOPIC.test(retired) ? retired : await newTopic();
    await store({ ...topics, [userId]: topic });
    // MUTATION: removed before the item is written — a write that fails loses the topic.
    if (retired !== null) await phoneStorage.removeItem(retiredKey);
    return topic;
  });
}

/**
 * The topics of every account but `keep` go; with null, all of them. What an earlier build left
 * in plain storage for those accounts goes too.
 */
export function forgetTopics(keep: ReadonlySet<string> | null): Promise<void> {
  return inTurn(async () => {
    if (keep === null) {
      // Nothing to keep: nothing needs reading either.
      await store({});
    } else {
      const topics = await load();
      const kept: Topics = {};
      for (const [userId, topic] of Object.entries(topics)) {
        if (keep.has(userId)) kept[userId] = topic;
      }
      if (Object.keys(kept).length !== Object.keys(topics).length) await store(kept);
    }
    const retired = (await phoneStorage.getAllKeys()).filter(
      key => key.startsWith(RETIRED_KEY_PREFIX) && !keep?.has(key.slice(RETIRED_KEY_PREFIX.length)),
    );
    if (retired.length > 0) await phoneStorage.multiRemove(retired);
  });
}
