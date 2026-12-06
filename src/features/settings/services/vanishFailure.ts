/**
 * What a Settings vanish that did not finish says, by the error's name
 * (`accountTeardown.ts`): the overlay that showed "Vanishing your account…"
 * turns into this, with "Try again" and "Close" (a failed
 * vanish left the progress on screen with no word).
 *
 * Read by `name`, not `instanceof`, so this stays a pure module the screen and
 * its spec load without the teardown's graph. Nothing was erased in any of
 * these cases: the erase runs only after the server confirmed.
 */
export type VanishFailureKind =
  | "unconfirmed"
  | "not-sent"
  | "refused"
  | "failed"
  /** What closing an unconfirmed vanish left standing: said, not hidden. */
  | "taken-back";

export interface VanishFailure {
  kind: VanishFailureKind;
  title: string;
  message: string;
  /** Whether a new try can succeed: a device that can never vanish is not offered one. */
  retryable: boolean;
  /**
   * An unconfirmed vanish's queued row (`VanishUnconfirmedError.vanishKey`):
   * "Close" and "Try again" take it back first, with its unsent notices.
   */
  vanishKey?: string;
}

export function vanishFailureOf(error: unknown): VanishFailure {
  const name = error instanceof Error ? error.name : null;
  const said = error instanceof Error ? error.message : String(error);
  switch (name) {
    case "VanishUnconfirmedError": {
      const key = (error as { vanishKey?: unknown }).vanishKey;
      return {
        kind: "unconfirmed",
        title: "Vanish didn't confirm",
        message: said,
        retryable: true,
        ...(typeof key === "string" ? { vanishKey: key } : {}),
      };
    }
    case "VanishNotSentError":
      return {
        kind: "not-sent",
        title: "Vanish wasn't sent",
        message: `Nothing left this phone and nothing was erased. ${said}`,
        retryable: true,
      };
    case "VanishRefusedError":
      return {
        kind: "refused",
        title: "This phone can't vanish the account",
        message: `Nothing was erased. ${said}`,
        retryable: false,
      };
    default:
      return {
        kind: "failed",
        title: "Vanish didn't finish",
        message: `Nothing was erased. ${said}`,
        retryable: true,
      };
  }
}

/** What taking back an unconfirmed vanish came to (`takeBackVanish`). */
export type VanishTakeBackOutcome =
  | { kind: "taken-back"; toldAlready: number }
  | { kind: "in-flight" }
  | { kind: "landed" }
  | { kind: "none" };

/**
 * What the screen still has to say once an unconfirmed vanish was taken back, or null: nothing left this phone, and the overlay just closes.
 * Never offers a new try: what it says is final for this attempt.
 */
export function vanishTakeBackNotice(outcome: VanishTakeBackOutcome): VanishFailure | null {
  switch (outcome.kind) {
    case "none":
      return null;
    case "taken-back":
      return outcome.toldAlready === 0
        ? null
        : {
            kind: "taken-back",
            title: "Vanish stopped",
            message:
              `Your account was not vanished. ${outcome.toldAlready === 1 ? "One notice" : `${outcome.toldAlready} notices`} ` +
              "had already left this phone: some contacts may have been told you vanished, and groups you were leaving may already be left.",
            retryable: false,
          };
    case "in-flight":
      return {
        kind: "taken-back",
        title: "Vanish may still complete",
        message:
          "The vanish had already left this phone and the AnChat nodes may still erase your account. If it does, this phone erases it too.",
        retryable: false,
      };
    case "landed":
      return {
        kind: "taken-back",
        title: "Vanish reached the AnChat nodes",
        message: "The server has your vanish. This phone will erase the account.",
        retryable: false,
      };
  }
}
