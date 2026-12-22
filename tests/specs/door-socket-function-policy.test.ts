/**
 * The functions a capability socket reaches, as the router names them (`doorSocketOps` and
 * `callCapSocketOps`, `serverless/rpc-router/doors.go`): each is public, reached through the
 * router alone, and declares neither `self_bounded` nor a `rate_limit` of its own, so the
 * gateway counts every call to it as it counts the socket that made it. A door function judges
 * the door it was handed and charges that door's budget.
 *
 * `self_bounded` would take the call off the caller's count and put it in one count the whole
 * function shares with every caller; a per-function `rate_limit` likewise. Neither belongs here.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SERVERLESS = join(__dirname, "..", "..", "serverless");
const DOORS_GO = readFileSync(join(SERVERLESS, "rpc-router", "doors.go"), "utf8");

/** The op constants `doors.go` declares: `opName = "op.value"`. */
const OP_VALUES = new Map(
  [...DOORS_GO.matchAll(/^\s*(op[A-Za-z]+)\s*=\s*"([^"]+)"/gm)].map(m => [m[1], m[2]] as const),
);

/** The ops of one of the router's socket maps, by their values. */
function opsOf(map: string): string[] {
  const body = new RegExp(`var ${map} = map\\[string\\]bool\\{([^}]*)\\}`, "m").exec(DOORS_GO);
  if (!body) throw new Error(`${map} not found in doors.go`);
  return [...body[1].matchAll(/(op[A-Za-z]+):\s*true/g)].map(m => {
    const v = OP_VALUES.get(m[1]);
    if (!v) throw new Error(`${m[1]} has no value in doors.go`);
    return v;
  });
}

/** The function an op reaches (the router's `opToHandlerName`: dots become hyphens). */
const functionOf = (op: string) => op.replace(/\./g, "-");

const yamlOf = (fn: string) => readFileSync(join(SERVERLESS, fn, "function.yaml"), "utf8");
const sourceOf = (fn: string) => readFileSync(join(SERVERLESS, fn, "function.go"), "utf8");

/** What each door function charges its door's budget with before it acts. */
const BUDGET_CHARGE: Record<string, RegExp> = {
  "mailbox-deposit": /oh\.DepositBudgetGate\(/,
  "mailbox-relay": /oh\.AckRelayCounted\(/,
  "door-keys": /oh\.AckDoorReadBudgetSpent\(/,
  "door-profile": /oh\.AckDoorReadBudgetSpent\(/,
  "door-presence": /oh\.AckDoorReadBudgetSpent\(/,
};

const doorFunctions = opsOf("doorSocketOps").map(functionOf);
const seatFunctions = opsOf("callCapSocketOps").map(functionOf);

describe("the functions a capability socket reaches", () => {
  it("are the five door functions and the seven seat functions", () => {
    expect(doorFunctions.sort()).toEqual(Object.keys(BUDGET_CHARGE).sort());
    expect(seatFunctions).toHaveLength(7);
    for (const fn of [...doorFunctions, ...seatFunctions]) {
      expect(existsSync(join(SERVERLESS, fn, "function.yaml"))).toBe(true);
    }
  });

  it.each([...doorFunctions, ...seatFunctions])(
    "%s is public, reached through the router alone, with no count of its own",
    fn => {
      const yaml = yamlOf(fn);
      expect(yaml).toMatch(/^public:\s*true\s*$/m);
      expect(yaml).toMatch(/^invocable_by:\s*\[\s*rpc-router\s*\]\s*$/m);
      // MUTATION: `self_bounded: true` added to one — its calls leave the socket's count.
      expect(yaml).not.toMatch(/^\s*self_bounded\s*:/m);
      expect(yaml).not.toMatch(/^\s*rate_limit\s*:/m);
    },
  );

  it.each(doorFunctions)("%s judges the door it was handed and charges its budget", fn => {
    const src = sourceOf(fn);
    expect(src).toMatch(/oh\.(JudgeDoor|DoorGate)\(/);
    expect(src).toMatch(BUDGET_CHARGE[fn]);
  });
});
