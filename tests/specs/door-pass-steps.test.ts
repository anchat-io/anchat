/**
 * The door pass's run of its steps: the standing facts read once and handed to the steps that
 * judge by them; a failed read of the facts holds back only those steps, never the ones that
 * need no facts (the pool, the call caps, the revokes, the identities).
 */
import type { DoorPassFacts } from "@/infrastructure/delivery/doorKeeper";
import { runDoorPassSteps, type DoorPassStep } from "@/infrastructure/delivery/doorPassSteps";

const FACTS: DoorPassFacts = { primary: true, ownDeviceIds: new Set(["d1"]), recordsCurrent: true };

function keeper(readPassFacts: () => Promise<DoorPassFacts>) {
  const reads = { n: 0 };
  return {
    reads,
    doors: {
      readPassFacts: async () => {
        reads.n++;
        return readPassFacts();
      },
    },
  };
}

function steps(ran: string[], seen: Array<DoorPassFacts>) {
  type K = { readPassFacts(): Promise<DoorPassFacts> };
  const list: Array<DoorPassStep<K>> = [
    { step: "pool", needsFacts: false, work: async () => void ran.push("pool") },
    {
      step: "own_doors",
      needsFacts: true,
      work: async (_d, f) => {
        ran.push("own_doors");
        seen.push(f);
      },
    },
    { step: "revoke_unlisted", needsFacts: false, work: async () => void ran.push("revoke") },
    {
      step: "handovers",
      needsFacts: true,
      work: async (_d, f) => {
        ran.push("handovers");
        seen.push(f);
      },
    },
  ];
  return list;
}

const hooks = (failed: string[], closing = () => false) => ({
  closing,
  isStop: () => false,
  failed: (step: string) => void failed.push(step),
});

describe("the door pass's steps", () => {
  it("read the facts once and hand the same facts to every step that judges by them", async () => {
    const k = keeper(async () => FACTS);
    const ran: string[] = [];
    const seen: DoorPassFacts[] = [];
    const failed: string[] = [];
    expect(await runDoorPassSteps(k.doors, steps(ran, seen), hooks(failed))).toBe("done");
    expect(k.reads.n).toBe(1);
    expect(ran).toEqual(["pool", "own_doors", "revoke", "handovers"]);
    expect(seen).toEqual([FACTS, FACTS]);
    expect(failed).toEqual([]);
  });

  it("a failed read of the facts holds back only the steps that need them", async () => {
    const k = keeper(async () => {
      throw new Error("roster read failed");
    });
    const ran: string[] = [];
    const failed: string[] = [];
    expect(await runDoorPassSteps(k.doors, steps(ran, []), hooks(failed))).toBe("done");
    // MUTATION: the whole pass skipped on the facts' failure — the pool is not refilled and the
    //   revokes wait for a read they never use.
    expect(ran).toEqual(["pool", "revoke"]);
    expect(failed).toEqual(["facts"]);
  });

  it("a failing step is said by name and the steps after it still run", async () => {
    const k = keeper(async () => FACTS);
    const ran: string[] = [];
    const failed: string[] = [];
    const list = steps(ran, []);
    list[1] = {
      step: "own_doors",
      needsFacts: true,
      work: async () => {
        throw new Error("boom");
      },
    };
    await runDoorPassSteps(k.doors, list, hooks(failed));
    expect(failed).toEqual(["own_doors"]);
    expect(ran).toEqual(["pool", "revoke", "handovers"]);
  });

  it("a stack that closes ends the pass between steps", async () => {
    const k = keeper(async () => FACTS);
    const ran: string[] = [];
    let closing = false;
    const list = steps(ran, []);
    list[0] = {
      step: "pool",
      needsFacts: false,
      work: async () => {
        ran.push("pool");
        closing = true;
      },
    };
    expect(
      await runDoorPassSteps(
        k.doors,
        list,
        hooks([], () => closing),
      ),
    ).toBe("ended");
    expect(ran).toEqual(["pool"]);
  });
});
