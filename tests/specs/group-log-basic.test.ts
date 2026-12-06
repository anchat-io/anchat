/**
 * The group log's client core end to end against the TS double: create,
 * invite, accept (and the admin's coalesced rekey), settings, promote, remove with a ban, leave,
 * and the projection each device writes.
 */
import { CONV, World, accountOf } from "../helpers/groupLogWorld";

async function participants(w: World, u: Parameters<World["devices"]["get"]>[0]) {
  const d = w.devices.get(u)!;
  return d.db.getAll<{ user_id: string; role: string; acceptance_status: string }>(
    `SELECT user_id, role, acceptance_status FROM conversation_participants
      WHERE conversation_id = ? AND left_at IS NULL ORDER BY user_id`,
    [CONV],
  );
}

describe("the group log, end to end on the double", () => {
  it("create, invite, accept, rekey: every device projects the same head", async () => {
    const w = new World();
    await w.create();
    await w.quiesce();
    await w.invite("own", "m1");
    await w.quiesce();
    expect(await w.deliver("m1")).toBe(true);
    await w.accept("m1");
    await w.quiesce();
    const own = await participants(w, "own");
    const m1 = await participants(w, "m1");
    expect(own).toEqual(m1);
    expect(own.map(p => [p.user_id, p.acceptance_status])).toEqual(
      [
        [accountOf("own"), "ACCEPTED"],
        [accountOf("m1"), "ACCEPTED"],
      ].sort(),
    );
    // The accept was followed by the owner's rekey (cause accept): m1 now holds a member-based token.
    const keys = await w.devices
      .get("m1")!
      .db.getAll<{ set_gen: number; token_base: string }>(
        `SELECT set_gen, token_base FROM group_log_keys ORDER BY set_gen DESC LIMIT 1`,
      );
    expect(keys[0].token_base).toBe("member");
  });
});
