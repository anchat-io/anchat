/**
 * Where the hand-over to this device stands, from what it holds.
 *
 * Each state is a fact the device holds, never a timer (`OwnHandoverRepository.facts`):
 *
 *   - none      this device did not join by approval, or its hand-over completed;
 *   - complete  every fact has landed: the own root; the own-device keyring read under it (merged
 *               at the server's version, or the account holds none yet); as many groups held
 *               (or ended) as the hand-over said it carried; the own doors. The notice records it
 *               (`completeOwnHandover`) and never shows again;
 *   - waiting   the root has not arrived and this device's ask is in the sibling's mailbox: the
 *               sibling must come online to answer;
 *   - bringing  anything else while owed: on its way, or partly landed.
 */
import type { OwnHandoverFacts } from "@/data/repositories/OwnHandoverRepository";

export type OwnHandoverState =
  | { kind: "none" }
  | { kind: "complete" }
  | { kind: "bringing"; fromDeviceName: string }
  | { kind: "waiting"; fromDeviceName: string };

export function ownHandoverState(f: OwnHandoverFacts): OwnHandoverState {
  if (!f.expected || f.expected.completedAtMs !== null) return { kind: "none" };
  const from = f.expected.fromDeviceName;
  // MUTATION: the keyring not required — the notice goes while every contact still shows "User".
  const keyringRead = f.keyring !== "not-read";
  // MUTATION: the count not required — the notice goes before a group of the hand-over landed.
  const groupsLanded = f.groupsExpected !== null && f.groupsHeld >= f.groupsExpected;
  const landed = f.rootHeld && keyringRead && groupsLanded && f.ownDoorsHeld;
  if (landed) return { kind: "complete" };
  // MUTATION: the ask alone — a root that arrived still reads as an absent sibling.
  if (!f.rootHeld && f.expected.askDepositedAtMs !== null) {
    return { kind: "waiting", fromDeviceName: from };
  }
  return { kind: "bringing", fromDeviceName: from };
}
