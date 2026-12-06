/**
 * On every connect, take what is waiting for this device: the bodies a public
 * group's feed notices left to fetch and its mail (`device-mail`). A DM's and a private group's messages are deposits in the
 * device's mailbox, pulled by the mailbox puller: there is no owed queue on
 * the server any more, and nothing here asks for one.
 *
 * And on every feed page that carried a notice: a public group's
 * feed says a message exists and the body is taken from the conversation's
 * history (`MESSAGE_FETCHES_OWED`), after the page committed and only while
 * connected and a member, as the connect's. Both drains are single-flight: a
 * connect while one runs asks it to go round again.
 */
import { logger } from "@/infrastructure/logger";
import type { JobScope } from "@/infrastructure/infraLifetime";
import { drainDeviceMail } from "@/infrastructure/sync/deviceMail";
import { serveSpaceTap } from "@/infrastructure/sync/spaceTapPriority";
import { discardSpaceTapOf, onSpaceTap, takeSpaceTap } from "@/shared/spaceTapRequest";
import { MESSAGE_FETCHES_OWED } from "@/infrastructure/sync/applyHandlers/messageNotices";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

type Infra = ReturnType<typeof getLocalFirstInfra>;

interface RpcLifecycle {
  onStateChange: (handler: (state: string) => void) => () => void;
  getConnectionState: () => string;
}

export function wireOwedDrain(
  rpc: RpcLifecycle,
  getInfra: () => Infra,
  /** This device is a device of its account; the server serves nothing to one that is not. */
  isMember: () => boolean,
  /** Fires when this device becomes a member while connected. */
  onAdmitted: (listener: () => void) => () => void,
  /** The stack's jobs: shutdown waits for these before it closes the database. */
  jobs: JobScope,
  /**
   * Asks again about a sender the mail of which waits "unlisted": once per connection, on the
   * first fetch after it.
   */
  recheckSender: (userId: string) => void,
): () => void {
  let last = rpc.getConnectionState();
  // Unwired at teardown: a drain still running stops at its next page.
  let wired = true;
  // Named at wiring, while the infra is assembled: at teardown it may be gone.
  const accountId = getInfra().selfUserId();
  let stopWatchingSpace: () => void = () => undefined;
  // A recorded Space tap is served before anything else a connect
  // starts: the account feed is pulled first, then the drains queue behind it.
  const serveTap = (infra: Infra) => {
    const tap = takeSpaceTap();
    if (!tap) return;
    stopWatchingSpace();
    stopWatchingSpace = serveSpaceTap(infra, tap, jobs);
  };
  const fetchArchive = (infra: Infra, after: "connect" | "notice") =>
    jobs.run(
      "message_fetches.archive",
      async () => {
        const m = await import("@/infrastructure/sync/messageBodyFetcher");
        await m.fetchOwedArchiveBodies(infra, () => wired);
      },
      (err: unknown) =>
        logger.warn("message_fetches.failed", {
          after,
          error: err instanceof Error ? err.message : String(err),
        }),
    );
  const run = () => {
    if (!isMember()) return;
    let infra: Infra;
    try {
      infra = getInfra();
    } catch {
      return; // infra not assembled yet — the next connect drains
    }
    serveTap(infra);
    fetchArchive(infra, "connect");
    jobs.run(
      "device_mail.drain",
      () => drainDeviceMail(infra, () => wired, { onConnect: { recheckSender } }),
      (err: unknown) =>
        logger.warn("device_mail.drain_failed", {
          after: "connect",
          error: err instanceof Error ? err.message : String(err),
        }),
    );
  };
  if (last === "connected") run();
  // A tap while connected is served at once; while not, it stays recorded for `run`.
  const offSpaceTap = onSpaceTap(() => {
    if (last !== "connected" || !isMember()) return;
    let infra: Infra;
    try {
      infra = getInfra();
    } catch {
      // Not assembled / shutting down: the wiring exists only after assembly, so
      // this is a closing stack. The tap stays recorded; teardown discards it.
      return;
    }
    serveTap(infra);
  });
  const offAdmitted = onAdmitted(() => {
    if (last === "connected") run();
  });
  // A feed page's notices. Coalesced by the emitter: one drain, or
  // one pass over the owed fetches, per page whatever its notices.
  const noticed = (ask: (infra: Infra) => void) => () => {
    if (!wired || last !== "connected" || !isMember()) return;
    ask(getInfra());
  };
  const emitter = getInfra().emitter;
  const offFetchesOwed = emitter.on(
    MESSAGE_FETCHES_OWED,
    noticed(infra => fetchArchive(infra, "notice")),
  );
  const offState = rpc.onStateChange(state => {
    const entered = state === "connected" && last !== "connected";
    last = state;
    if (entered) run();
  });
  return () => {
    wired = false;
    stopWatchingSpace();
    // A tap this account recorded dies with its infra; another account's stays.
    discardSpaceTapOf(accountId);
    offSpaceTap();
    offAdmitted();
    offFetchesOwed();
    offState();
  };
}
