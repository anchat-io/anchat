/**
 * Who the prekey drain can aim at (development build): the accepted DM
 * peers of this account, each with the devices their VERIFIED roster lists.
 *
 * Local reads only. The roster is the one a send already verified and stored
 * (`peer_rosters`); a peer whose roster this phone does not hold has no devices
 * here, and is said to have none rather than guessed at from the gateway, which
 * is a list the server controls.
 */

import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { liveDevices } from "@/data/crypto/v2/roster";

export interface DrainTarget {
  userId: string;
  /** Device ids of the peer's roster that have not lapsed at server time. */
  deviceIds: string[];
}

interface DrainTargetsDeps {
  conversations: Pick<ConversationRepository, "listDirectPeerIds">;
  peerTrust: Pick<PeerTrustRepository, "findRoster">;
  /** Server time, never the raw device clock (`ServerClock`). */
  nowMs: () => number;
}

export async function listDrainTargets(
  selfUserId: string,
  deps: DrainTargetsDeps,
): Promise<DrainTarget[]> {
  const peerIds = await deps.conversations.listDirectPeerIds(selfUserId);
  const out: DrainTarget[] = [];
  for (const userId of peerIds) {
    const row = await deps.peerTrust.findRoster(userId);
    const deviceIds = row
      ? liveDevices(parseRosterBlob(row.roster_blob, row.account_sig, row.cosig), deps.nowMs()).map(
          d => d.deviceId,
        )
      : [];
    out.push({ userId, deviceIds });
  }
  return out;
}
