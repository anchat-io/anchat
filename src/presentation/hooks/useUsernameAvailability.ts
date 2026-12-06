/**
 * Is a username free, asked of the server while the person types.
 *
 * The settings editor judged a new username against the names THIS device had
 * seen (`users` rows), so a name taken by anyone it never met passed, the
 * editor closed, and the refusal came later through the outbox ("Username not
 * changed"). Usernames are kept by the server as tags: only
 * `username.check` can say whether one is free. Signup and the settings editor
 * ask it the same way, here.
 */

import { useEffect, useState } from "react";
import { authRpcInvoke } from "@/auth/authRpc";
import { validateUsername } from "@/domain/user/validators";
import { nameAvailabilityOf, type NameAvailability } from "@/shared/slug";
import { logger } from "@/infrastructure/logger";

export type UsernameAvailability =
  /** Nothing to judge: empty, or the account's current username. */
  | { status: "idle" }
  /** Not a username at all (the shared rule). */
  | { status: "invalid" }
  | { status: "checking" }
  | { status: "available" }
  /**
   * Held by the operator and granted to THIS account: it may
   * take it.
   */
  | { status: "granted" }
  /** Held by another account. */
  | { status: "taken" }
  /** Held by the operator and not granted to this account. */
  | { status: "reserved" }
  /** The server could not be asked: neither free nor taken. */
  | { status: "check-failed" };

/** What the screens say for each status that needs words. */
export const USERNAME_AVAILABILITY_TEXT = {
  invalid: "Must start with a letter. Only letters, numbers and _ allowed.",
  taken: "Username is already taken",
  reserved: "This username is reserved",
  granted: "Reserved for your account",
  "check-failed": "Couldn't check this username. Check your connection and try again.",
} as const;

/**
 * The server's answer (`username.check`): available, granted to this account,
 * taken, or reserved. No reserved name is written in the app: only the server knows which names its operator holds, and which
 * it granted the caller.
 */
export async function usernameAvailabilityOnServer(username: string): Promise<NameAvailability> {
  const result = await authRpcInvoke<{ username: string }, { status: string; available: boolean }>(
    "username.check",
    { username },
  );
  return nameAvailabilityOf(result, "username.check");
}

/** May this account take `username` now: free, or granted to it. */
export async function isUsernameAvailableOnServer(username: string): Promise<boolean> {
  const status = await usernameAvailabilityOnServer(username);
  return status === "available" || status === "granted";
}

/**
 * The availability of `username`, asked `debounceMs` after the last keystroke.
 * An answer for a name the person has since changed is dropped.
 */
export function useUsernameAvailability(
  username: string,
  current: string | null = null,
  debounceMs = 500,
): UsernameAvailability {
  const [state, setState] = useState<UsernameAvailability>({ status: "idle" });

  useEffect(() => {
    const name = username.trim();
    if (!name || (current !== null && name.toLowerCase() === current.toLowerCase())) {
      setState({ status: "idle" });
      return;
    }
    if (!validateUsername(name)) {
      setState({ status: "invalid" });
      return;
    }
    let cancelled = false;
    setState({ status: "checking" });
    const timer = setTimeout(() => {
      usernameAvailabilityOnServer(name).then(
        status => {
          if (!cancelled) setState({ status });
        },
        (err: unknown) => {
          if (cancelled) return;
          // The server's own length / charset rule: the name is not a username.
          if ((err as { code?: string })?.code === "VALIDATION_FAILED") {
            setState({ status: "invalid" });
            return;
          }
          logger.warn("username.check_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          setState({ status: "check-failed" });
        },
      );
    }, debounceMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [username, current, debounceMs]);

  return state;
}
