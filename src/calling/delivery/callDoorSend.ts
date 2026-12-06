/**
 * One call frame on a door socket, sent again ONCE on a fresh socket when the socket it went
 * out on was found closed. A call holds a door socket from its answer, and
 * for the minutes WebRTC carries the audio nothing else goes through it: the network or the
 * gateway may close it meanwhile, and the end frame that comes next found it closed. The
 * pool has dropped that socket by then, so the second send opens a new one. The frame carries
 * its own id (`relay_id`, `deposit_id`), the same both times. Any other failure (a timeout,
 * an answer, a stopped pool) is the caller's, as it came.
 */
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import type { DoorCaller, DoorOp, HeldDoor } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";

export async function sendCallFrame(
  pool: Pick<DoorCaller, "call">,
  door: HeldDoor,
  op: DoorOp,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await pool.call(door, op, payload);
  } catch (err) {
    if (!(err instanceof DoorSocketError) || err.failure !== "closed") throw err;
    logger.info("call.frame_resent_on_new_socket", { op });
    await pool.call(door, op, payload);
  }
}
