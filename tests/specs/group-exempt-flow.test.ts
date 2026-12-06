/**
 * A private group's privacy exception: the own record merged flag by flag and the
 * `group.exempt` deposit to the members (Voice Mask never in it). Presence is not an
 * exception's: a Ghost-Trail account shows it to no co-member of a group it exempted,
 * and the doors an earlier build left shown to them are hidden again.
 */
import { setPrivateGroupException } from "@/core/use-cases/groups/privateGroupFlows";
import { DoorKeeper, type ContactBody } from "@/infrastructure/delivery/doorKeeper";
import { CONV, world } from "../helpers/groupFixtures";
import { heldAs } from "../helpers/privateGroupRuntime";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords, type RecordsHarness } from "../helpers/accountRecords";

const ME = "own";
let f: LocalDbFixture;
let h: RecordsHarness;
let ghostOn: boolean;

beforeEach(async () => {
  f = await makeLocalDb();
  h = makeRecords(f, { userId: ME });
  ghostOn = true;
});
afterEach(async () => {
  await f.close();
});

const contact = (peer: string, via: string[], over: Partial<ContactBody> = {}): ContactBody =>
  ({
    conversation_id: `dm-${peer}`,
    generation: 1,
    state: "co_member",
    state_at: 0,
    doors_from_peer: [],
    doors_to_peer: [{ door_id: `door-${peer}` }],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 0 },
    via_groups: via,
    ...over,
  }) as never;

const keeper = () =>
  new DoorKeeper({ db: f.db, ghostTrailOn: async () => ghostOn, selfUserId: ME } as never);

const contacts = [
  { peerUserId: "adm", contact: contact("adm", [CONV]) },
  { peerUserId: "mem", contact: contact("mem", [CONV, "other-group"]) },
  { peerUserId: "outsider", contact: contact("outsider", ["other-group"], { state: "active" }) },
];

async function run(flag: "ghostTrailExempt" | "voiceMaskExempt", value: boolean) {
  const rt = {
    ...(await heldAs(f.db as never, ME, world().chain)),
    records: h.sync,
    outbox: h.outbox,
  };
  await setPrivateGroupException(rt as never, {
    conversationId: CONV,
    flag,
    value,
  });
}

/** Every op this account queued, by name. */
const queuedOps = () =>
  (f.raw.prepare(`SELECT op FROM outbox ORDER BY rowid`).all() as Array<{ op: string }>).map(
    r => r.op,
  );

const deposits = () =>
  (
    f.raw
      .prepare(`SELECT payload FROM outbox WHERE op = 'grp.control' ORDER BY rowid`)
      .all() as Array<{
      payload: string;
    }>
  )
    .map(r => JSON.parse(r.payload))
    .filter(p => p.type === "group.exempt");

describe("setPrivateGroupException", () => {
  it("Ghost Trail on: the record, a deposit to each member without Voice Mask, and no door's presence flag", async () => {
    await run("ghostTrailExempt", true);
    expect(await h.sync.read("group-exempt", CONV)).toMatchObject({
      ghost_trail: true,
      wallet_cloak: false,
      voice_mask: false,
    });
    const sent = deposits();
    expect(sent.map(p => p.peer_user_id).sort()).toEqual(["adm", "adm2", "mem"]);
    // MUTATION: voice_mask left in the body — the members learn of a mask exception that is nobody's business.
    expect(sent[0].body).toEqual({
      conversation_id: CONV,
      ghost_trail: true,
      wallet_cloak: false,
      set_at: expect.any(Number),
    });
    // MUTATION: the co-members' doors flagged shown — they see this account online and its last seen.
    expect(queuedOps()).not.toContain("door.presence-flags");
  });

  it("a change of one flag keeps the others: Voice Mask survives a Ghost Trail change, and tells no member", async () => {
    await run("voiceMaskExempt", true);
    // Voice Mask is this account's own matter: no deposit, no flag.
    expect(deposits()).toEqual([]);
    expect(queuedOps()).not.toContain("door.presence-flags");
    await run("ghostTrailExempt", true);
    // MUTATION: the flags not merged from the record — the mask is restated as off.
    expect(await h.sync.read("group-exempt", CONV)).toMatchObject({
      ghost_trail: true,
      voice_mask: true,
    });
  });

  it("taking the exception back tells the members and flags no door", async () => {
    await run("ghostTrailExempt", true);
    await run("ghostTrailExempt", false);
    // The doors were never shown for the exception: nothing to hide again.
    expect(queuedOps()).not.toContain("door.presence-flags");
    expect(deposits().pop()!.body).toMatchObject({ ghost_trail: false });
    expect(await h.sync.read("group-exempt", CONV)).toBeNull();
  });
});

describe("DoorKeeper and a co-member of an exempted group", () => {
  it("showsPresenceTo: Ghost Trail on hides from a co-member of an exempted group as from anyone; off shows", async () => {
    const k = keeper();
    const shows = (c: ContactBody) => f.db.runInTransaction(tx => k.showsPresenceTo(tx, c));
    const mem = contact("mem", [CONV, "other-group"]);
    expect(await shows(mem)).toBe(false);
    await run("ghostTrailExempt", true);
    // MUTATION: the exempted group's row read — its members see this account online.
    expect(await shows(mem)).toBe(false);
    expect(await shows(contact("x", ["other-group"]))).toBe(false);
    expect(await shows(contact("x", []))).toBe(false);
    // MUTATION: the per-contact exception let through — that contact sees online and last seen.
    expect(
      await shows(
        contact("x", [], {
          exempt: { ghost_trail: true, wallet_cloak: false, voice_mask: false, set_at: 1 },
        }),
      ),
    ).toBe(false);
    ghostOn = false;
    expect(await shows(contact("x", []))).toBe(true);
    expect(await shows(mem)).toBe(true);
  });

  it("the pass after an update hides every handed door, a co-member of a group left since included", async () => {
    // An earlier build showed presence to the co-members of an exempted group. The group
    // was left since: the exception row is gone and the contact names the group no more.
    await run("ghostTrailExempt", true);
    await run("ghostTrailExempt", false);
    expect(
      f.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM conversation_privacy_exceptions WHERE ghost_trail_exempt = 1`,
        )
        .get(),
    ).toEqual({ n: 0 });
    const left = { peerUserId: "left", contact: contact("left", [], { state: "active" }) };
    const k = keeper();
    jest.spyOn(k, "listContacts").mockResolvedValue([...contacts, left] as never);
    const queued: Array<{ doorId: string; show: boolean }> = [];
    jest.spyOn(k, "queuePresenceFlagsFor").mockImplementation(async (_tx, d) => {
      queued.push(...d);
    });
    // MUTATION: a pass that hides only the doors an exception row names → the left
    //   co-member's door stays shown.
    expect(await k.syncPresenceFlags({ onlyWhileHidden: true })).toEqual({ shown: 0, hidden: 4 });
    expect(queued.every(d => !d.show)).toBe(true);
    expect(queued.map(d => d.doorId).sort()).toEqual([
      "door-adm",
      "door-left",
      "door-mem",
      "door-outsider",
    ]);
    // Ghost Trail off: nothing.
    ghostOn = false;
    queued.length = 0;
    expect(await k.syncPresenceFlags({ onlyWhileHidden: true })).toBeNull();
    expect(queued).toEqual([]);
  });
});
