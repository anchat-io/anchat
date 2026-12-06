/**
 * The two door reads the private directory asks of package C3,
 * in the shapes C5 publishes (`privateLookup.ts` IntroDoorReader,
 * `verifyHandle.ts` UsernameTagReader; registered through `wireDirectory`).
 *
 *   IntroDoorReader    first contact: `door.keys` and `door.profile` on the
 *                      intro door a sealed intro record named, each paid with
 *                      ONE intro token (a token spent on this door may be
 *                      shown again on it within its window, and counts no use),
 *                      the served roster verified under its chain — trust on
 *                      first use, as every first contact has been.
 *   UsernameTagReader  a contact's `username_tag` from `door.profile` on the
 *                      door this device holds for them, through the one
 *                      contact-door reader (`doorProfile.ts`).
 *
 * The intro token comes from C5's wallet (one source for both purposes); the
 * socket is C1's door socket pool; the chain verification is the peer-trust
 * layer's. Each is a dependency here, never rebuilt.
 */
import type { ServedRosterVerifier as ServedRosterVerifierImpl } from "./servedRosterVerifier";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { encodeIntroToken } from "@/data/crypto/v2/introToken";
import { DoorAnswerMalformedError, readDoorTier, type DoorProfiles } from "./doorProfile";

/** C1's door socket pool, for a door known only by its token (an intro door from a record). */
export interface TokenDoorCaller {
  callWithToken<Res>(
    doorToken: string,
    op: "door.keys" | "door.profile",
    payload: Record<string, unknown>,
  ): Promise<Res>;
}

/** C5's token wallet, intro purpose: one token per first contact. */
export interface IntroTokenSource {
  take(): Promise<IntroToken>;
}

/** The peer-trust layer's verification of a `door.keys` answer (`servedRosterVerifier.ts`). */
export type ServedRosterVerifier = Pick<ServedRosterVerifierImpl, "verifyServed">;

/** There is no open contact door to the account: nothing to ask its profile through. */
export class NoDoorToAskError extends Error {
  readonly code = "NO_DOOR_TO_ASK";
  constructor() {
    super("NO_DOOR_TO_ASK");
    this.name = "NoDoorToAskError";
  }
}

export function makeIntroDoorReader(deps: {
  caller: TokenDoorCaller;
  introTokens: IntroTokenSource;
  roster: ServedRosterVerifier;
}) {
  return {
    async read(introDoorToken: string) {
      const token = encodeIntroToken(await deps.introTokens.take());
      const keys = await deps.caller.callWithToken<{
        user_id?: unknown;
        roster?: unknown;
        devices?: unknown;
      }>(introDoorToken, "door.keys", { pool: "msg", claim_prekeys: false, intro_token: token });
      if (typeof keys?.user_id !== "string" || keys.user_id === "") {
        throw new DoorAnswerMalformedError("door.keys", "user_id");
      }
      const verified = await deps.roster.verifyServed(keys.user_id, keys.roster, keys.devices);
      // The same token, shown again on the same door within its window.
      const profile = await deps.caller.callWithToken<unknown>(introDoorToken, "door.profile", {
        intro_token: token,
      });
      return {
        userId: keys.user_id,
        identityKeyOf: (deviceId: string) => verified.identityKeyOf(deviceId),
        tier: readDoorTier(profile),
      };
    },
  };
}

export function makeUsernameTagReader(deps: { profiles: Pick<DoorProfiles, "read"> }) {
  return {
    async usernameTagOf(userId: string): Promise<string | null> {
      const reading = await deps.profiles.read(userId);
      if (reading.kind === "no-door") throw new NoDoorToAskError();
      return reading.usernameTag;
    },
  };
}
