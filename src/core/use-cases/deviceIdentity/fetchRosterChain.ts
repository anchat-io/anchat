/**
 * Fetch an account's roster links after a version this device already holds
 * (`roster.chain`) — for a peer's chain and for our own alike.
 *
 * Paged: a long-lived account's chain grows with every device event and every
 * expiry refresh, and a first contact walks it from genesis. The links are
 * returned as served; judging them is `walkChain`'s, never this function's.
 */
import {
  isNoSharedConversationRefusal,
  NoSharedConversationError,
} from "@/core/use-cases/peerTrust/noSharedConversation";
import type { RpcClient } from "@/infrastructure/sync/types";
import { RpcError } from "@/infrastructure/sync/types";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { ServerClock } from "@/infrastructure/time/ServerClock";

/** The server's page ceiling (roster-chain). */
const PAGE = 50;
/**
 * A bound on how far one fetch will page. A chain this long means something is
 * wrong — a runaway refresher, or a gateway serving an endless chain — and an
 * unbounded loop would turn either into a hung send.
 */
const MAX_LINKS = 2000;

export interface ServedRosterChain {
  links: SignedRoster[];
  /** The account key the server serves beside the roster, base64. Judged by the caller. */
  accountPublicKeyB64: string;
  successionVersion: number;
  latestVersion: number;
  /** Owner-only labels, served when the caller IS the account. Never signed. */
  joinedAt: Record<string, string>;
  names: Record<string, string>;
}

interface WireLink {
  roster_version: number;
  roster_blob: string;
  account_sig: string;
  cosig: string;
}

export interface RosterChainResponse {
  links?: WireLink[];
  latest_version?: number;
  account_public_key?: string;
  succession_version?: number;
  device_joined_at?: Record<string, string>;
  device_names?: Record<string, string>;
  /** The server's database clock when it answered. */
  server_now_ms?: number;
}

/**
 * Where an answer's `server_now_ms` goes: the device's measured offset to the
 * server's clock, what every roster link it builds is signed with.
 */
export type ClockObserver = Pick<ServerClock, "observe" | "deviceNowMs" | "nowMs">;

/**
 * Null when the account has published nothing (`NOT_FOUND`) — an account that
 * has not finished setting up its first device. Every other failure throws.
 *
 * Every answer — the refusal included — carries the server's clock, and the
 * device measures its offset from it: the genesis of a new account
 * is signed straight after a NOT_FOUND here.
 */
export async function fetchRosterChain(
  userId: string,
  afterVersion: number,
  deps: { rpc: Pick<RpcClient, "invoke">; clock: ClockObserver },
): Promise<ServedRosterChain | null> {
  const links: SignedRoster[] = [];
  let after = afterVersion;
  let accountPublicKeyB64 = "";
  let successionVersion = 1;
  let latestVersion = afterVersion;
  let joinedAt: Record<string, string> = {};
  let names: Record<string, string> = {};
  for (;;) {
    let res: RosterChainResponse;
    const sentAt = deps.clock.deviceNowMs();
    try {
      res = await deps.rpc.invoke<
        { user_id: string; after_version: number; limit: number },
        RosterChainResponse
      >("roster.chain", { user_id: userId, after_version: after, limit: PAGE });
    } catch (err) {
      if (err instanceof RpcError && err.code === "NOT_FOUND") {
        observeClock(deps.clock, err.details?.server_now_ms, sentAt);
        return null;
      }
      // Not "nothing published": nothing is served to this account.
      if (isNoSharedConversationRefusal(err)) throw new NoSharedConversationError(userId);
      throw err;
    }
    observeClock(deps.clock, res.server_now_ms, sentAt);
    const page = parseRosterChainPage(userId, res);
    accountPublicKeyB64 = page.accountPublicKeyB64;
    successionVersion = page.successionVersion;
    latestVersion = page.latestVersion;
    joinedAt = res.device_joined_at ?? joinedAt;
    names = res.device_names ?? names;
    links.push(...page.links);
    const last = links.length ? links[links.length - 1].rosterVersion : after;
    if (page.links.length === 0 || last >= latestVersion) break;
    if (links.length >= MAX_LINKS) {
      throw new Error(`fetchRosterChain: ${userId}'s chain exceeds ${MAX_LINKS} links`);
    }
    after = last;
  }
  return { links, accountPublicKeyB64, successionVersion, latestVersion, joinedAt, names };
}

/**
 * One `roster.chain` answer, parsed: its links checked against their envelopes
 * and against the account asked about. The same parse reads the roster section
 * of a `door.keys` answer ("as roster.chain answers"), so a chain
 * served through a door is held to exactly the wire a chain served to an
 * account is. Judging the links is `walkChain`'s, never this function's.
 */
export function parseRosterChainPage(
  userId: string,
  res: RosterChainResponse,
): Omit<ServedRosterChain, "joinedAt" | "names"> {
  if (
    !res.account_public_key ||
    !Number.isInteger(res.latest_version) ||
    !Array.isArray(res.links)
  ) {
    throw new Error("fetchRosterChain: roster.chain returned an incomplete response");
  }
  const links: SignedRoster[] = [];
  for (const l of res.links) {
    const link = parseRosterBlob(l.roster_blob, l.account_sig, l.cosig);
    if (link.rosterVersion !== l.roster_version || link.userId !== userId) {
      throw new Error("fetchRosterChain: a served link does not match its envelope");
    }
    links.push(link);
  }
  return {
    links,
    accountPublicKeyB64: res.account_public_key,
    successionVersion: res.succession_version ?? 1,
    latestVersion: res.latest_version as number,
  };
}

function observeClock(clock: ClockObserver, serverNowMs: unknown, sentAt: number): void {
  if (typeof serverNowMs !== "number") {
    // Every roster.chain answer carries it; one without it is a
    // server this build cannot sign links against.
    throw new Error("fetchRosterChain: roster.chain answered without server_now_ms");
  }
  clock.observe(serverNowMs, sentAt, clock.deviceNowMs());
}
