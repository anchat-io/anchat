/**
 * "End your other call to answer.": an answer refused because another call (a phone call) holds
 * the microphone and could not be put on hold (Android). The ring goes on.
 *
 * Said once per refusal. The notification's Answer and the in-app Accept join one answer
 * (CallManager.acceptCall), so one refusal reaches both of their catch sites; a later Accept that
 * is refused again is a new refusal, and is said again.
 */
import { showAlert } from "@/shared/alert";
import { logger } from "@/infrastructure/logger";
import { isOtherCallInTheWay } from "./systemLine";

const said = new WeakSet<object>();

/** Whether `error` was that refusal (said now, or already). */
export function alertIfOtherCallInTheWay(error: unknown): boolean {
  if (!isOtherCallInTheWay(error)) return false;
  const refusal = error as object;
  // MUTATION: said for each catch site — the same alert twice, one behind the other.
  if (said.has(refusal)) return true;
  said.add(refusal);
  logger.info("call.not_answered_other_call_alert");
  showAlert("End your other call to answer.");
  return true;
}
