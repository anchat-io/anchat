import { ENV } from "@/config/env";

/**
 * The URL of the public `mailbox-peek` function, which the iPhone's notification
 * extension calls with no session (its credential is the peek key's signature). The
 * same route every direct function takes (`authRpcInvoke`): `/v1/invoke/<ns>/<fn>` on
 * the primary gateway.
 */
export function peekFunctionUrl(): string {
  return `${ENV.GATEWAY_URL}/v1/invoke/${ENV.NAMESPACE}/mailbox-peek`;
}
