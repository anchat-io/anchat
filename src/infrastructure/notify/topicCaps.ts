/**
 * The gateway's topic-capability routes (Orama `handlers/push/topic_caps.go`), as the keeper calls them:
 *
 *   - MINT, under the session, at the namespace gateway:
 *     `POST /v1/push/topic-caps {count, ttl_seconds}` → `{namespace, caps: [{id, token, expires_at}]}`;
 *   - REGISTER / REFRESH, with the capability and NOTHING else:
 *     `POST /v1/push/topics/relayed` (`X-Orama-Topic-Cap`)
 *     `{topic_secret, provider, token, shared_token}` → 200, or 409 when the token holds 16 topics;
 *   - DELETE, the same way: `DELETE /v1/push/topics/relayed {topic_secret}` → 200, or 404.
 *
 * A relayed request carries no `Authorization`, no API key and no cookie: the gateway refuses a
 * cap that rides with any of them (`400 TOPIC_CAP_NOT_ALONE`), and a phone whose registrations
 * all fail that way stops being pushed when its topics lapse (design risk 1). Every non-2xx is
 * said by name with its status and the gateway's error code, never a body, a secret or a cap.
 * `push-relayed-no-bearer.test.ts` holds the request's headers.
 */
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { logger } from "@/infrastructure/logger";
import type { RegisterAnswer, TopicProvider } from "./PushTopicKeeper";
import type { TopicCap } from "./pushTopicState";

export const TOPIC_CAPS_PATH = "/v1/push/topic-caps";
export const RELAYED_TOPICS_PATH = "/v1/push/topics/relayed";
export const TOPIC_CAP_HEADER = "X-Orama-Topic-Cap";

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const CAP_ID = /^[0-9a-f]{32}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The gateway answered a topic call no: its status and its error code, never its body. */
export class TopicCallRefused extends Error {
  constructor(
    readonly call: "mint" | "register" | "remove",
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`push topic ${call} answered ${status}${code ? ` ${code}` : ""}`);
    this.name = "TopicCallRefused";
  }
}

/** The error code of a refusal's JSON body (`code`, else `error` when it is one), or null. */
async function codeOf(res: Response): Promise<string | null> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return null;
  }
  try {
    const body = JSON.parse(text) as { code?: unknown; error?: unknown } | null;
    for (const v of [body?.code, body?.error]) {
      if (typeof v === "string" && ERROR_CODE.test(v)) return v;
    }
  } catch {
    // Not JSON: no code to name.
  }
  return null;
}

/** A refusal, said by name (risk 1 has its own line), and thrown. */
async function refused(call: TopicCallRefused["call"], res: Response): Promise<never> {
  const code = await codeOf(res);
  if (code === "TOPIC_CAP_NOT_ALONE") {
    // A credential rode with the cap: every registration fails until the fetch layer is fixed.
    logger.error("push.topic_cap_not_alone", { call, status: res.status });
  } else {
    logger.warn("push.topic_refused", { call, status: res.status, code });
  }
  throw new TopicCallRefused(call, res.status, code);
}

export interface TopicCapsWire {
  /** The namespace gateway's base URL, or null when there is none yet. */
  gateway(): string | null;
  /** The serving account's session, renewed when it has expired. */
  session(): Promise<string>;
  timeoutMs: number;
}

async function bounded<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function baseOf(wire: TopicCapsWire, what: string): string {
  const gateway = wire.gateway();
  if (!gateway) throw new Error(`push topic ${what}: no gateway`);
  return gateway;
}

/** The mint's answer, checked: a shape that is not this is a named error, never "no caps". */
export function parseMintedCaps(body: unknown): TopicCap[] {
  const caps = (body as { caps?: unknown } | null)?.caps;
  if (!Array.isArray(caps)) throw new Error("push topic mint: the answer holds no caps list");
  return caps.map(c => {
    const o = c as { id?: unknown; token?: unknown; expires_at?: unknown } | null;
    if (
      !o ||
      typeof o.id !== "string" ||
      !CAP_ID.test(o.id) ||
      typeof o.token !== "string" ||
      o.token === "" ||
      typeof o.expires_at !== "number" ||
      !Number.isFinite(o.expires_at)
    ) {
      throw new Error("push topic mint: a cap is not {id, token, expires_at}");
    }
    return { id: o.id, token: o.token, expiresAtMs: o.expires_at * 1000 };
  });
}

/** Mints `count` caps under the session (the one call here that carries it). */
export async function mintTopicCaps(
  wire: TopicCapsWire,
  count: number,
  ttlSeconds: number,
): Promise<TopicCap[]> {
  const base = baseOf(wire, "mint");
  const jwt = await wire.session();
  return bounded(wire.timeoutMs, async signal => {
    const res = await noStoreFetch(`${base}${TOPIC_CAPS_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ count, ttl_seconds: ttlSeconds }),
      signal,
    });
    if (res.status < 200 || res.status >= 300) return refused("mint", res);
    return parseMintedCaps(await res.json());
  });
}

/**
 * One relayed call: the cap is the only credential. `credentials: "omit"` keeps the platform's
 * cookie jar out of it, and the headers are built here and nowhere else.
 */
function relayed(
  wire: TopicCapsWire,
  method: "POST" | "DELETE",
  cap: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const base = baseOf(wire, method === "POST" ? "register" : "remove");
  return bounded(wire.timeoutMs, signal =>
    noStoreFetch(`${base}${RELAYED_TOPICS_PATH}`, {
      method,
      headers: { "Content-Type": "application/json", [TOPIC_CAP_HEADER]: cap },
      credentials: "omit",
      body: JSON.stringify(body),
      signal,
    }),
  );
}

export async function registerRelayedTopic(
  wire: TopicCapsWire,
  cap: string,
  secretHex: string,
  provider: TopicProvider,
  token: string,
  shared: boolean,
): Promise<RegisterAnswer> {
  const body: Record<string, unknown> = { topic_secret: secretHex, provider, token };
  if (shared) body.shared_token = true;
  const res = await relayed(wire, "POST", cap, body);
  if (res.status === HTTP_CONFLICT && shared) {
    logger.warn("push.topic_token_full", { provider });
    return "token_full";
  }
  if (res.status < 200 || res.status >= 300) return refused("register", res);
  return "ok";
}

export async function removeRelayedTopic(
  wire: TopicCapsWire,
  cap: string,
  secretHex: string,
): Promise<"removed" | "gone"> {
  const res = await relayed(wire, "DELETE", cap, { topic_secret: secretHex });
  if (res.status === HTTP_NOT_FOUND) return "gone";
  if (res.status < 200 || res.status >= 300) return refused("remove", res);
  return "removed";
}
