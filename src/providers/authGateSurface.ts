/**
 * What the session gate (`AuthProvider`) draws instead of, or as, the app.
 * Pure, so each case is pinned by a spec rather than by a device.
 *
 * A refused database open (`DbKeyError`: the key is gone, the key is wrong, the
 * file is plain SQLite, the build has no SQLCipher) never makes the infra ready,
 * and the gate's only answer to "not ready" was the encryption spinner — up for
 * ever, the refusal only in the console. "Still opening" and "will never open"
 * were one representation. A refusal is its own surface now, named by its code,
 * and it comes before the spinner.
 *
 * A device arriving in an existing account (a QR link, a typed 12-word phrase:
 * `linkArrival.ts`) is shown ONE screen from the start of its way in to the end. Its sign-in builds the new account's infra (a fresh database, its
 * migrations), and for that second the gate drew the bare encryption spinner over
 * "Adding this phone". While an arrival is held, the gate's
 * "not ready yet" is that arrival's screen (`arriving`), the same view the link step
 * and the typed phrase's step draw (`linkArrivalView`); a refusal still comes first.
 *
 * A build of the account's stack that failed for any other reason (a migration, the
 * disk, a native open) never makes it ready either, and the gate drew the spinner —
 * or, during an arrival, "Adding this phone" — for ever. It is its own
 * surface (`infra_failed`), after a refusal and ahead of every wait. The failure
 * is the build of the account the gate waits on (`gateOnInfra`): a failure to go
 * live comes with a ready stack, and is retried by the lifecycle on its own. And a
 * build that neither fails nor finishes is bounded under the arrival screen by the
 * admission gate's fact: past `SETTLE_SLOW_MS` it says so and offers the way off
 * (`gateArrivalView`).
 *
 * The phone store (what the app keeps outside any account) that cannot be opened is not a surface
 * here: its gate, above this one, takes this tree down and draws it (`PhoneStoreGate`), and the
 * restore this gate waits for starts only once the store opened.
 */

import { DbKeyError, type DbKeyFailure } from "@/infrastructure/db/dbKey";
import { linkArrivalView, type ArrivalView, type LinkArrivalKind } from "@/shared/arrivalView";

export type AuthGateSurface =
  /** A duress wipe: a blank screen, nothing on it. */
  | { kind: "silent_teardown" }
  /** A logout or a Forget is running. */
  | { kind: "logging_out" }
  /** The account's database refused to open, and why. */
  | { kind: "database_refused"; code: DbKeyFailure }
  /** The build of the account's stack failed otherwise: said, with the way off. */
  | { kind: "infra_failed"; error: Error }
  /** Not ready yet, while a device arrives in its account: the arrival screen. */
  | { kind: "arriving"; view: ArrivalView }
  /** The session is being restored, encryption set up, or the database opened. */
  | { kind: "loading" }
  | { kind: "app" };

export interface AuthGateFacts {
  isLoggingOut: boolean;
  /** The running logout is a silent one (duress). */
  loggingOutSilent: boolean;
  userId: string | undefined;
  isRestoring: boolean;
  isEncryptionReady: boolean;
  /** The app's render waits for the account's infra (see AuthProvider). */
  gateOnInfra: boolean;
  /** The last build of this user's infra failed with this, or null. */
  infraError: Error | null;
  /** The arrival held (`linkArrivalStore`), or null. */
  arrival: LinkArrivalKind | null;
  /** The network is up, or not known yet (the arrival screen says when it is not). */
  online: boolean;
}

export function authGateSurface(facts: AuthGateFacts): AuthGateSurface {
  if (facts.isLoggingOut) {
    return facts.loggingOutSilent ? { kind: "silent_teardown" } : { kind: "logging_out" };
  }
  // Before the spinner, and whatever the auth status: a build without SQLCipher
  // refuses during onboarding too, where the render does not wait for the infra.
  if (facts.userId && facts.infraError instanceof DbKeyError) {
    return { kind: "database_refused", code: facts.infraError.code };
  }
  // MUTATION: checked after the wait — the spinner (or "Adding this phone") for ever.
  if (facts.userId && facts.infraError && facts.gateOnInfra) {
    return { kind: "infra_failed", error: facts.infraError };
  }
  if (facts.isRestoring || !facts.isEncryptionReady || facts.gateOnInfra) {
    // An arrival with nothing of its own to draw (a joined link: the admission gate's from
    // here) is the spinner, as any other wait.
    const view = linkArrivalView(facts.arrival, facts.online);
    return view ? { kind: "arriving", view } : { kind: "loading" };
  }
  return { kind: "app" };
}

/**
 * The arrival screen the gate draws: past `SETTLE_SLOW_MS` of waiting for the account's
 * stack, the slow footer — "taking longer than usual", and the way off — as the admission gate's
 * settle does. Before it, the view as the link step draws it.
 */
export function gateArrivalView(view: ArrivalView, slow: boolean): ArrivalView {
  // MUTATION: never slow — a build that hangs leaves "Adding this phone" with no way off.
  return slow ? { ...view, footer: { kind: "slow" } } : view;
}

/**
 * Who the app's tree was last shown for: `{ userId }` (undefined while nobody is signed
 * in), or null while the tree is not mounted (never shown yet, or a teardown unmounted it).
 */
export type GateTreeOwner = { userId: string | undefined } | null;

/**
 * What the gate does with the app's tree, the expo-router `<Stack>` included (F2b):
 *
 *   - `shown` — the app;
 *   - `frozen` — a wait (`loading`, `arriving`, `infra_failed`, `database_refused`): the tree
 *     stays mounted under the cover and commits no render (react-freeze), so a
 *     `router.replace` issued under the cover updates the navigation state and the new route
 *     is drawn once the surface is `app`. The gate unmounted it before, React Navigation
 *     dropped the Stack's state from the root route, and a replace to (tabs) at the end of a
 *     sign-in or a QR link diverged at expo-router's root stack: the root layout and every
 *     provider under it were built again. A tree never shown renders nothing while frozen;
 *   - `unmounted` — a teardown (`logging_out`, `silent_teardown`): the account is being torn
 *     down and ends at /login, and a mounted screen's effects against a half-torn infra were
 *     the old logout crash. Also a wait for ANOTHER user than the one the tree was shown for
 *     (an account switch without a logout): the tree holds the previous account's screens,
 *     whose subscriptions belong to its torn-down stack; they are never kept under a freeze.
 */
export type GateTree = "shown" | "frozen" | "unmounted";

export function gateTree(
  kind: AuthGateSurface["kind"],
  owner: GateTreeOwner,
  userId: string | undefined,
): GateTree {
  // MUTATION: frozen on a teardown — screens kept mounted against an infra being torn down.
  if (kind === "logging_out" || kind === "silent_teardown") return "unmounted";
  if (kind === "app") return "shown";
  // A tree shown signed out (the login, the link and onboarding screens) is the one a sign-in
  // or a link completes from: kept. Shown for another account: unmounted.
  // MUTATION: never unmounted on a switch — A's screens kept under the freeze while B builds.
  if (owner && owner.userId !== undefined && owner.userId !== userId) return "unmounted";
  return "frozen";
}
