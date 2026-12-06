/**
 * What the private directory needs from the rest of the app,
 * and the one call it is sent with.
 *
 * Three parts come from elsewhere: the account's `TokenWallet` (lookup tokens,
 * `src/infrastructure/tokens/TokenWallet.ts`), the read
 * of an intro door (`door.keys` + `door.profile` on a door socket with an intro
 * token, the roster verified under its chain), and a contact's username tag
 * (`door.profile` on the door this device holds for it). The composition root
 * registers them when the account's infra is built and takes them back at its
 * teardown (`wireDirectory` returns the undo); until then every use refuses with
 * `DirectoryNotWiredError` — never a silent "no one".
 */
import { authRpcInvoke } from "@/auth/authRpc";
import type {
  AnonymousInvoke,
  IntroDoorReader,
  LookupTokens,
} from "@/core/use-cases/directory/privateLookup";
import type { UsernameTagReader } from "@/core/use-cases/directory/verifyHandle";

/**
 * `directory.evaluate` / `directory.find` over the gateway's own invoke route
 * with NO credential (`withoutSession`): no token is looked for, attached or
 * renewed, so the call names no account and no device. Any session the phone
 * holds would tie the lookup to it.
 */
export const anonymousDirectoryInvoke: AnonymousInvoke = <Req extends Record<string, unknown>, Res>(
  op: "directory.evaluate" | "directory.find",
  payload: Req,
  options: { withoutSession: true; timeoutMs: number },
): Promise<Res> =>
  authRpcInvoke<Req, Res>(op, payload, {
    withoutSession: options.withoutSession,
    timeoutMs: options.timeoutMs,
  });

export interface DirectoryWiring {
  tokens: LookupTokens;
  introDoors: IntroDoorReader;
  usernameTags: UsernameTagReader;
}

/** The directory was used before (or after) the account's infra registered its parts. */
export class DirectoryNotWiredError extends Error {
  readonly code = "DIRECTORY_NOT_WIRED";
  constructor() {
    super("DIRECTORY_NOT_WIRED: the account's lookup tokens and door reads are not registered");
    this.name = "DirectoryNotWiredError";
  }
}

let wired: DirectoryWiring | null = null;

/** Register the account's parts; the returned function takes them back (only if still these). */
export function wireDirectory(parts: DirectoryWiring): () => void {
  wired = parts;
  return () => {
    if (wired === parts) wired = null;
  };
}

/** The registered parts, or `DirectoryNotWiredError`. */
export function directoryWiring(): DirectoryWiring {
  if (!wired) throw new DirectoryNotWiredError();
  return wired;
}
