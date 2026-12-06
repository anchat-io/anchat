/**
 * What this phone keeps of its push topics (state version 2):
 * a stock of topic capabilities, and per account on the phone its own topic pair, what that pair
 * was registered with, which mailbox row names it, and the pair it replaced; the secrets still to
 * delete. One JSON text in the secure store (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`). Pure: parse,
 * the tag table, the cap stock.
 *
 * Version 1 (one pair shared by every account, registered under a session) is read once more: its
 * secrets go on the delete list and every account draws its own pair when it next serves
 * (`parsePushTopicState`). No compatibility is owed beyond that.
 */
import { PUSH_TAG_PATTERN, pushTagOf } from "@/data/crypto/v2/pushTag";
import type { PushProvider } from "@/channels/pushTypes";

const DAY_MS = 24 * 3600 * 1000;

/**
 * A registration is made again, the same secrets, once it is this old, give or take
 * `REGISTER_JITTER_MS` (drawn once per registration): Orama forgets a topic 30 to 31 days after
 * it was registered, however many pushes it carried.
 */
export const REGISTER_EVERY_MS = 7 * DAY_MS;
export const REGISTER_JITTER_MS = 2 * DAY_MS;
/** A pair is drawn again after this long, give or take `ROTATE_JITTER_MS` (drawn once per pair). */
export const ROTATE_EVERY_MS = 30 * DAY_MS;
export const ROTATE_JITTER_MS = 3 * DAY_MS;
/** A replaced pair's tags still map this long, so a wake already in flight is still named. */
export const PREVIOUS_KEPT_MS = 2 * DAY_MS;

/** How many caps one mint asks for, and the life it asks for them (the gateway's most: 7 days). */
export const CAP_MINT_COUNT = 8;
export const CAP_TTL_SECONDS = 7 * 24 * 3600;
/** Below this many caps with at least `CAP_FRESH_MS` of life left, a pass mints. */
export const CAP_LOW_WATER = 4;
export const CAP_FRESH_MS = DAY_MS;
/** A cap is not used this close to its expiry: the request could arrive after it. */
export const CAP_USABLE_MARGIN_MS = 60_000;

/** A topic capability (Orama `topic_caps.go`): the phone's, not an account's. Used once. */
export interface TopicCap {
  /** 32 lowercase hex: the gateway's id of the cap (never logged). */
  id: string;
  /** What `X-Orama-Topic-Cap` carries. A credential: never logged. */
  token: string;
  expiresAtMs: number;
}

/** What a pair's topic was last registered with at the gateway. */
export interface TopicRegistration {
  provider: PushProvider;
  token: string;
  voipToken: string | null;
  /** When the gateway last accepted it. */
  atMs: number;
}

/** One account's topic pair: its alert topic and, on an iPhone, its PushKit topic. */
export interface TopicPair {
  /** 64 lowercase hex: 32 random bytes. */
  alert: string;
  /** 64 lowercase hex, or null where there is no PushKit (every build but the App Store's). */
  voip: string | null;
  drawnMs: number;
  /** The pair is drawn again from this moment on (`ROTATE_EVERY_MS` ± its jitter). */
  rotateAtMs: number;
  registered: TopicRegistration | null;
  /** Registered again from this moment on (`REGISTER_EVERY_MS` ± its jitter); 0 before the first. */
  reregisterAtMs: number;
}

/** The mailbox row as this phone last named it (`mailbox.push-topic`). */
export interface NamedRow {
  mailboxId: string;
  /** The alert topic id the row names. */
  topicId: string;
  provider: PushProvider;
}

/** A replaced pair: its tags map for `PREVIOUS_KEPT_MS`; its secrets go to the delete list. */
export interface RetiredPair {
  alert: string;
  voip: string | null;
  /** The mailbox its tag was drawn for. */
  mailboxId: string;
  retiredMs: number;
  /** Its secrets are on the delete list: the row names the new pair. */
  queued: boolean;
}

export interface AccountTopics {
  /** The mailbox the pair's tag is drawn for. */
  mailboxId: string;
  pair: TopicPair;
  named: NamedRow | null;
  previous: RetiredPair | null;
}

/** Which provider token a topic was registered under: a 409 heal evicts one token's topics. */
export type TopicKind = "alert" | "voip";

export interface PendingDelete {
  secret: string;
  kind: TopicKind;
}

export interface PushTopicState {
  v: 2;
  caps: TopicCap[];
  accounts: Record<string, AccountTopics>;
  deleting: PendingDelete[];
}

const SECRET_HEX = /^[0-9a-f]{64}$/;
const CAP_ID = /^[0-9a-f]{32}$/;
const PROVIDERS: readonly PushProvider[] = ["apns", "fcm", "ntfy"];

export const emptyPushTopicState = (): PushTopicState => ({
  v: 2,
  caps: [],
  accounts: {},
  deleting: [],
});

const isSecret = (s: unknown): s is string => typeof s === "string" && SECRET_HEX.test(s);
const isSecretOrNull = (s: unknown): boolean => s === null || isSecret(s);
const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const isProvider = (p: unknown): p is PushProvider => PROVIDERS.includes(p as PushProvider);

const isRegistration = (r: unknown): r is TopicRegistration => {
  const o = r as Partial<TopicRegistration> | null;
  return (
    !!o &&
    isProvider(o.provider) &&
    typeof o.token === "string" &&
    (o.voipToken === null || typeof o.voipToken === "string") &&
    isNum(o.atMs)
  );
};

const isPair = (p: unknown): p is TopicPair => {
  const o = p as Partial<TopicPair> | null;
  return (
    !!o &&
    isSecret(o.alert) &&
    isSecretOrNull(o.voip) &&
    isNum(o.drawnMs) &&
    isNum(o.rotateAtMs) &&
    isNum(o.reregisterAtMs) &&
    (o.registered === null || isRegistration(o.registered))
  );
};

const isNamed = (n: unknown): n is NamedRow => {
  const o = n as Partial<NamedRow> | null;
  return (
    !!o &&
    typeof o.mailboxId === "string" &&
    typeof o.topicId === "string" &&
    isProvider(o.provider)
  );
};

const isRetired = (r: unknown): r is RetiredPair => {
  const o = r as Partial<RetiredPair> | null;
  return (
    !!o &&
    isSecret(o.alert) &&
    isSecretOrNull(o.voip) &&
    typeof o.mailboxId === "string" &&
    isNum(o.retiredMs) &&
    typeof o.queued === "boolean"
  );
};

const isAccount = (a: unknown): a is AccountTopics => {
  const o = a as Partial<AccountTopics> | null;
  return (
    !!o &&
    typeof o.mailboxId === "string" &&
    isPair(o.pair) &&
    (o.named === null || isNamed(o.named)) &&
    (o.previous === null || isRetired(o.previous))
  );
};

const isCap = (c: unknown): c is TopicCap => {
  const o = c as Partial<TopicCap> | null;
  return (
    !!o &&
    typeof o.id === "string" &&
    CAP_ID.test(o.id) &&
    typeof o.token === "string" &&
    o.token !== "" &&
    isNum(o.expiresAtMs)
  );
};

const isDelete = (d: unknown): d is PendingDelete => {
  const o = d as Partial<PendingDelete> | null;
  return !!o && isSecret(o.secret) && (o.kind === "alert" || o.kind === "voip");
};

/**
 * A version 1 state (one pair for the phone): every secret it still held goes on the delete
 * list, and nothing else is kept. Its rows named that one pair; each account names its own pair
 * the next time it serves.
 */
function fromVersion1(s: Record<string, unknown>): PushTopicState {
  const state = emptyPushTopicState();
  const pairs = [s.current, s.previous] as Array<Record<string, unknown> | null | undefined>;
  for (const pair of pairs) {
    if (!pair || typeof pair !== "object") continue;
    if (pair.deleted === true) continue;
    if (!isSecret(pair.alert) || !isSecretOrNull(pair.voip)) {
      throw new Error("push topic state: the stored version 1 text is not a topic state");
    }
    state.deleting.push({ secret: pair.alert, kind: "alert" });
    if (pair.voip) state.deleting.push({ secret: pair.voip as string, kind: "voip" });
  }
  return state;
}

/**
 * The state stored, or a named error: a text that is not this shape is never read as "no topic"
 * (a phone would then register new pairs over rows it cannot name, and say nothing).
 */
export function parsePushTopicState(text: string | null): PushTopicState {
  if (text === null) return emptyPushTopicState();
  const s = JSON.parse(text) as Record<string, unknown> | null;
  if (s && s.v === 1) return fromVersion1(s);
  const accounts = s?.accounts as Record<string, unknown> | undefined;
  if (
    !s ||
    s.v !== 2 ||
    !Array.isArray(s.caps) ||
    !s.caps.every(isCap) ||
    !accounts ||
    typeof accounts !== "object" ||
    !Object.values(accounts).every(isAccount) ||
    !Array.isArray(s.deleting) ||
    !s.deleting.every(isDelete)
  ) {
    throw new Error("push topic state: the stored text is not a topic state");
  }
  return s as unknown as PushTopicState;
}

/** Every tag a wake to one of this phone's accounts may carry now, to its account. */
export function tagTable(state: PushTopicState, nowMs: number): Record<string, string> {
  const table: Record<string, string> = {};
  for (const [accountId, entry] of Object.entries(state.accounts)) {
    table[pushTagOf(entry.pair.alert, entry.mailboxId)] = accountId;
    const prev = entry.previous;
    if (prev && nowMs - prev.retiredMs < PREVIOUS_KEPT_MS) {
      table[pushTagOf(prev.alert, prev.mailboxId)] = accountId;
    }
  }
  return table;
}

/** The account a wake's tag names on this phone, or null (`push.tag_unknown`). */
export function accountOfTag(
  state: PushTopicState,
  tag: string | null,
  nowMs: number,
): string | null {
  if (tag === null || !PUSH_TAG_PATTERN.test(tag)) return null;
  return tagTable(state, nowMs)[tag] ?? null;
}

/** The caps not yet expired (with the margin), oldest first. */
export function usableCaps(state: PushTopicState, nowMs: number): TopicCap[] {
  return state.caps
    .filter(c => c.expiresAtMs - nowMs > CAP_USABLE_MARGIN_MS)
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs);
}

/** Whether the stock is low: fewer than `CAP_LOW_WATER` caps with a day of life left. */
export function capsLow(state: PushTopicState, nowMs: number): boolean {
  return state.caps.filter(c => c.expiresAtMs - nowMs >= CAP_FRESH_MS).length < CAP_LOW_WATER;
}

/**
 * Takes the oldest usable cap out of the stock (and drops the expired ones): it is used once and
 * discarded, whatever its request answers. Null when the stock holds none.
 */
export function takeCap(state: PushTopicState, nowMs: number): TopicCap | null {
  const usable = usableCaps(state, nowMs);
  const cap = usable[0] ?? null;
  state.caps = usable.slice(1);
  return cap;
}

/** A moment `every` ± `jitter` from `fromMs`; `unit` is a draw in [0, 1). */
export function jittered(fromMs: number, every: number, jitter: number, unit: number): number {
  return fromMs + every + Math.round((2 * unit - 1) * jitter);
}
