/**
 * The private lookup a door pass reaches a doorless contact with (`DoorKeeper.
 * reachDoorlessContacts`): the contact's VERIFIED handle looked up as a person types it in search
 * (C5's `privateLookup`, one lookup token, no session), answered as the account found and its
 * intro door — the found account's key checked against the one the contact record pinned BEFORE
 * any of its served roster is walked or stored. A restored account holds no pin outside its
 * records, so the plain intro reader would pin whatever the server served (trust on first use).
 */
import { privateLookup, type PrivateLookupDeps } from "@/core/use-cases/directory/privateLookup";
import type { TokenPurpose } from "@/data/crypto/v2/introToken";
import type { IntroDoorFinder } from "./doorKeeper";
import {
  makeIntroDoorReader,
  type IntroTokenSource,
  type ServedRosterVerifier,
  type TokenDoorCaller,
} from "./introDoorReader";

/** The account a name found serves another key than the contact record pinned. */
export class FoundAccountKeyMismatchError extends Error {
  readonly code = "FOUND_ACCOUNT_KEY_MISMATCH";
  constructor() {
    super("FOUND_ACCOUNT_KEY_MISMATCH: the account a handle found serves another key");
    this.name = "FoundAccountKeyMismatchError";
  }
}

export interface IntroDoorFinderDeps {
  /** The directory's lookup deps (`directoryWiring()` and the anonymous invoke), read per lookup. */
  lookup: () => Omit<PrivateLookupDeps, "introDoors">;
  /** The intro door reader's parts, as the directory's own reader is built. */
  caller: TokenDoorCaller;
  introTokens: IntroTokenSource;
  roster: ServedRosterVerifier;
  /** The wallet's count of unspent tokens of a purpose. */
  tokenCount: (purpose: TokenPurpose) => Promise<number>;
}

/**
 * The served roster judged only when its account key is the one the contact record pinned: a
 * key that differs is refused by name before the chain is walked, so nothing of it is pinned.
 * MUTATION: the key not compared before the walk — a server substituting the account behind a
 *   contact's name has its key pinned on the restored device.
 */
export function keyCheckedRoster(
  roster: ServedRosterVerifier,
  accountKey: string,
): ServedRosterVerifier {
  return {
    verifyServed: async (userId, served, devices) => {
      const key = (served as { account_public_key?: unknown } | null)?.account_public_key;
      if (key !== accountKey) throw new FoundAccountKeyMismatchError();
      return roster.verifyServed(userId, served, devices);
    },
  };
}

export function makeIntroDoorFinder(deps: IntroDoorFinderDeps): IntroDoorFinder {
  return {
    async spare(reserve) {
      return (
        (await deps.tokenCount("lookup")) > reserve && (await deps.tokenCount("intro")) > reserve
      );
    },
    async find(username, accountKey) {
      const introDoors = makeIntroDoorReader({
        caller: deps.caller,
        introTokens: deps.introTokens,
        roster: keyCheckedRoster(deps.roster, accountKey),
      });
      const outcome = await privateLookup(username, { ...deps.lookup(), introDoors });
      if (!outcome.found) return null;
      return {
        userId: outcome.userId,
        introDoor: {
          door_id: outcome.introDoor.doorId,
          token: outcome.introDoor.token,
          expires_min: outcome.introDoor.expiresMin,
        },
      };
    },
  };
}
