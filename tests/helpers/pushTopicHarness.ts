/**
 * The keeper with recording parts: a stored state, a gateway that mints, registers
 * and removes with caps and says each step, a tag table, timers that only run when asked.
 * Shared by push-topic-keeper.test.ts and push-topic-caps.test.ts.
 */
import {
  PushTopicKeeper,
  type MailboxPushTopicPayload,
  type PushTokens,
  type PushTopicKeeperDeps,
  type ServingAccount,
} from "@/infrastructure/notify/PushTopicKeeper";
import { parsePushTopicState } from "@/infrastructure/notify/pushTopicState";

export const HOUR = 3600 * 1000;
export const DAY = 24 * HOUR;
export const MAILBOX_A = "aa".repeat(16);
export const MAILBOX_B = "bb".repeat(16);
export const MAILBOX_A2 = "a2".repeat(16);

export interface HarnessOpts {
  tokens?: PushTokens;
  failRemove?: boolean;
  onPhone?: string[] | null;
  failRegister?: { times: number };
  /** Register answers 409 for the next N shared registrations. */
  tokenFull?: { times: number };
  /** The mint fails (no session, a refusal). */
  failMint?: boolean;
  /** The tokens never come: a pass that hangs. */
  hang?: boolean;
  /** The jitter draw, in [0, 1): 0.5 is no jitter. */
  random?: number;
}

export function harness(opts: HarnessOpts = {}) {
  const steps: string[] = [];
  const timers: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
  let stored: string | null = null;
  let draws = 0;
  let mints = 0;
  let now = 1_000_000;
  let tokens: PushTokens | null = opts.tokens ?? {
    provider: "fcm",
    token: "tok-1",
    voipToken: null,
  };
  const capsUsed: string[] = [];
  const tagTables: Array<Record<string, string>> = [];
  const deps: PushTopicKeeperDeps = {
    state: {
      read: async () => stored,
      write: async text => {
        stored = text;
      },
    },
    drawSecret: () => (++draws).toString(16).padStart(2, "0").repeat(32),
    random: () => opts.random ?? 0.5,
    tokens: () =>
      opts.hang ? new Promise<PushTokens | null>(() => undefined) : Promise.resolve(tokens),
    gateway: {
      mintCaps: async (count, ttlSeconds) => {
        if (opts.failMint) {
          steps.push("mint:failed");
          throw new Error("push topic mint answered 401");
        }
        mints += 1;
        steps.push(`mint:${count}`);
        return Array.from({ length: count }, (_, i) => ({
          id: (mints * 100 + i).toString(16).padStart(32, "0"),
          token: `cap-${mints}-${i}`,
          // Each later cap of a batch lives a second longer: "oldest first" is by expiry.
          expiresAtMs: now + ttlSeconds * 1000 + i * 1000,
        }));
      },
      register: async (cap, secret, provider, token, shared) => {
        capsUsed.push(cap);
        if (opts.failRegister && opts.failRegister.times > 0) {
          opts.failRegister.times -= 1;
          steps.push("register:failed");
          throw new Error("gateway unreachable");
        }
        if (shared && opts.tokenFull && opts.tokenFull.times > 0) {
          opts.tokenFull.times -= 1;
          steps.push(`register:${secret.slice(0, 2)}:${provider}:${token}:full`);
          return "token_full";
        }
        steps.push(`register:${secret.slice(0, 2)}:${provider}:${token}${shared ? "" : ":alone"}`);
        return "ok";
      },
      remove: async (cap, secret) => {
        capsUsed.push(cap);
        steps.push(`remove:${secret.slice(0, 2)}`);
        if (opts.failRemove) throw new Error("gateway 503");
        return "removed";
      },
    },
    tags: {
      set: async table => {
        steps.push("tags");
        tagTables.push(table);
      },
    },
    accountsOnPhone: async () => (opts.onPhone === undefined ? ["acct-a"] : opts.onPhone),
    now: () => now,
    schedule: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const keeper = new PushTopicKeeper(deps);
  const account = (
    accountId: string,
    mailboxId: string,
    clear: () => Promise<void> = async () => undefined,
  ): ServingAccount & { sent: MailboxPushTopicPayload[]; mailbox: { id: string } } => {
    const sent: MailboxPushTopicPayload[] = [];
    const mailbox = { id: mailboxId };
    return {
      accountId,
      sent,
      mailbox,
      mailboxId: async () => mailbox.id,
      pushTopic: async payload => {
        steps.push(`row:${accountId}`);
        sent.push(payload);
      },
      clearPushTopic: async () => {
        steps.push(`clear:${accountId}`);
        await clear();
      },
    };
  };
  return {
    keeper,
    deps,
    steps,
    tagTables,
    account,
    timers,
    capsUsed,
    state: () => parsePushTopicState(stored),
    setStored: (text: string) => {
      stored = text;
    },
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    setTokens: (t: PushTokens | null) => {
      tokens = t;
    },
    /** The steps since the last call, and forgets them. */
    take: () => steps.splice(0, steps.length),
  };
}

/** Attach and wait for the pass it starts. */
export async function serve(
  h: ReturnType<typeof harness>,
  a: ServingAccount,
): Promise<{ detach(): void }> {
  const attached = h.keeper.attach(a);
  await attached.pass;
  return attached;
}
