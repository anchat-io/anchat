import type { UnblockResult } from "@/core/use-cases/blocks/blockPerson";

/**
 * What the person is told after an unblock: what happened to the connection, never a bare
 * "unblocked" over a contact that stays silent. `name` is what the screen shows for them.
 * Pure; `unblock-outcome-text.test.ts`.
 */
export function unblockText(result: UnblockResult, name: string): string {
  switch (result) {
    case "reconnecting":
      return `Unblocked. You'll be reconnected with ${name} shortly.`;
    case "needs-pair":
      return `Unblocked. To talk again, add ${name} by username or pair code.`;
    case "retry-later":
      return `Unblocked. Reconnecting with ${name} will be tried again when you're online.`;
    case "unblocked":
    case "not-blocked":
      return "Unblocked.";
  }
}
