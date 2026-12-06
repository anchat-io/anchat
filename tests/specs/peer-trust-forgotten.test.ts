/**
 * Deleting a contact's trust says so.
 *
 * What the sender-trust refresher concluded from a roster — "still unknown
 * after a refresh" — must go when the roster goes, or a contact re-added later
 * is never refreshed and its first message waits for good. The announcement is
 * the only thing that tells the refresher.
 */
import { forgetPeer, PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { makeTestDb } from "../helpers/sqlite";

it("announces a deleted contact's trust, so what was concluded from it is dropped", async () => {
  const db = makeTestDb();
  const repo = new PeerTrustRepository(db as never);
  await repo.endVerification("peer-1", db.tx());
  await forgetPeer("peer-2", db.tx());
  expect(db.emitted).toEqual(
    expect.arrayContaining([
      { topic: "peer_trust_forgotten", payload: { userId: "peer-1" } },
      { topic: "peer_trust_forgotten", payload: { userId: "peer-2" } },
    ]),
  );
  db.close();
});
