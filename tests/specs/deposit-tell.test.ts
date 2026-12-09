/**
 * What a deposit tells: `tellOf` and
 * its one table, the rule that the tell is a HINT, and the `urgent` bit that
 * follows from it (`urgentOf`).
 *
 * The sender states inside the outer seal whether the recipient's device has
 * anything to tell its person: a message, a request, a pin (as on `main`) — or nothing,
 * for everything else and for every copy to one of the account's own devices.
 * Outside the seal, `urgent` (whether the server pushes) is true exactly when
 * the tell is not nothing: one decision, read twice, never two that can drift.
 *
 * The tell is set by the sender and bound to nothing until the inner layers
 * open. Nothing under `src/` that stores, shows or changes state may read it:
 * the pipeline judges the opened event. The SCAN below holds that. The reader
 * the design adds is the iOS notification extension, which is native code.
 *
 * MUTATIONS (each makes the named cases fail):
 *   - a line of `TELL_OF_EVENT` changed (an edit that tells MESSAGE, a request
 *     that tells NOTHING)                         → "the table, line by line"
 *   - `tellOf` ignores `toOwnDevice`              → "an own device is told nothing"
 *   - a new `DmEventType` given a tell without this spec → "every event type is decided here"
 *   - `opened.tell` read by the puller, an applier or a notifier → "nothing under src/ reads the tell"
 *   - `urgentOf` answers anything but "tell is not NOTHING" → "urgent exactly when told: …"
 *   - a deposit request whose `urgent` is computed anywhere but `urgentOf`, or
 *     that leaves it out (a call's stored frame apart: tell NOTHING, `urgent`
 *     the literal false the ring requires)        → "the deposit request's urgent comes from urgentOf"
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

import { DEPOSIT_TELL, type DepositTell } from "@/data/crypto/v2/deposit";
import { DM_EVENT_TYPES, encodeDmPinSet } from "@/data/crypto/v2/dmEvent";
import {
  tellOf as tellOfEvent,
  urgentOf,
  type DmEventType,
} from "@/infrastructure/delivery/interfaces";

/**
 * The decision for every event of the catalogue, written out a second time. A
 * new event type does not compile here (`Record<DmEventType, …>`) and, once it
 * does, is compared with the table: someone decides its tell, twice.
 */
const DECIDED: Record<DmEventType, DepositTell> = {
  "message.new": DEPOSIT_TELL.MESSAGE,
  "message.edited": DEPOSIT_TELL.NOTHING,
  "message.deleted": DEPOSIT_TELL.NOTHING,
  "reaction.set": DEPOSIT_TELL.NOTHING,
  // A pin tells PIN, an unpin nothing: the line below is the unpin, the pin is tested apart.
  "pin.set": DEPOSIT_TELL.NOTHING,
  receipt: DEPOSIT_TELL.NOTHING,
  "dm.request": DEPOSIT_TELL.REQUEST,
  "dm.accept": DEPOSIT_TELL.NOTHING,
  "dm.close": DEPOSIT_TELL.NOTHING,
  "dm.cancel": DEPOSIT_TELL.NOTHING,
  "door.handover": DEPOSIT_TELL.NOTHING,
  "privacy.exempt": DEPOSIT_TELL.NOTHING,
  "profile.grant": DEPOSIT_TELL.NOTHING,
  "profile.want": DEPOSIT_TELL.NOTHING,
  "profile.changed": DEPOSIT_TELL.NOTHING,
  "profile.keys": DEPOSIT_TELL.NOTHING,
  "session.confirm": DEPOSIT_TELL.NOTHING,
  "retry.request": DEPOSIT_TELL.NOTHING,
  "retry.resend": DEPOSIT_TELL.NOTHING,
  "retry.decline": DEPOSIT_TELL.NOTHING,
  "tier.changed": DEPOSIT_TELL.NOTHING,
  "account.vanishing": DEPOSIT_TELL.NOTHING,
  "wallets.want": DEPOSIT_TELL.NOTHING,
  wallets: DEPOSIT_TELL.NOTHING,
  // A file's caps asked and answered — plumbing, nothing to show or push.
  "attachment.caps-want": DEPOSIT_TELL.NOTHING,
  "attachment.caps": DEPOSIT_TELL.NOTHING,
  // An own device's "missed calls seen": its person saw them there.
  "calls.seen": DEPOSIT_TELL.NOTHING,
  // A ring an own device answered or declined: its person did it there.
  "call.ring-word": DEPOSIT_TELL.NOTHING,
  // An own device's hand-over count (decision N4): plumbing between own devices.
  "handover.groups": DEPOSIT_TELL.NOTHING,
  // An own device took a new device's ask up: plumbing between own devices.
  "handover.taken": DEPOSIT_TELL.NOTHING,
  "archive.keys": DEPOSIT_TELL.NOTHING,
};

/**
 * An event of `type` with a body that reads as its type. Only `pin.set` has its
 * body read, so only it needs a real one; the others pass an empty body, which
 * `tellOf` must never look at.
 */
function eventOf(type: DmEventType, pinned = true) {
  const body =
    type === "pin.set"
      ? encodeDmPinSet({
          eventId: "e".repeat(32),
          conversationId: "c-1",
          messageId: "m-1",
          pinned,
          setAt: 1,
        })
      : new Uint8Array(0);
  return { type, body };
}
const tellOf = (type: DmEventType, own: boolean, pinned = true) =>
  tellOfEvent(eventOf(type, pinned), own);

describe("tellOf: what a copy tells the device it is sealed to", () => {
  it("every event type is decided here", () => {
    // MUTATION: an event added to the catalogue and the table, and not here —
    // its tell was decided by whoever added the line, with nothing holding it.
    expect(Object.keys(DECIDED).sort()).toEqual([...DM_EVENT_TYPES].sort());
  });

  it.each(DM_EVENT_TYPES.map(type => [type, DECIDED[type]] as const))(
    "the table, line by line: %s → %d",
    (type, tell) => {
      // MUTATION: this event's line of `TELL_OF_EVENT` changed.
      expect(tellOf(type, false, false)).toBe(tell);
    },
  );

  it("tells a person of a message, a request and a pin, and of nothing else", () => {
    const told = DM_EVENT_TYPES.filter(type => tellOf(type, false) !== DEPOSIT_TELL.NOTHING);
    // MUTATION: an edit, a reaction, a receipt or a close given a tell — an
    // iPhone rings for the protocol's own business.
    expect(told.sort()).toEqual(["dm.request", "message.new", "pin.set"]);
    expect(tellOf("message.new", false)).toBe(DEPOSIT_TELL.MESSAGE);
    expect(tellOf("dm.request", false)).toBe(DEPOSIT_TELL.REQUEST);
    // MUTATION: ACCEPT sealed for an accept — the requester is pushed "New message"
    // for it, which `main` never did.
    expect(tellOf("dm.accept", false)).toBe(DEPOSIT_TELL.NOTHING);
  });

  it("a pin tells PIN and an unpin tells nothing, as on main", () => {
    // MUTATION: the body not read (every pin.set tells the same) — an unpin
    // rings the other person, or a pin stays silent.
    expect(tellOf("pin.set", false, true)).toBe(DEPOSIT_TELL.PIN);
    expect(tellOf("pin.set", false, false)).toBe(DEPOSIT_TELL.NOTHING);
    // MUTATION: the own-device rule skipped for a pin — this account's other
    // phone rings for the pin its own person made.
    expect(tellOf("pin.set", true, true)).toBe(DEPOSIT_TELL.NOTHING);
    // A pin.set whose body is not a pin.set is a defect surfaced, not guessed.
    expect(() =>
      tellOfEvent({ type: "pin.set", body: eventOf("pin.set").body.slice(0, 5) }, false),
    ).toThrow();
  });

  it("answers only values the deposit wire knows", () => {
    const known = new Set<number>(Object.values(DEPOSIT_TELL));
    for (const type of DM_EVENT_TYPES) {
      for (const own of [false, true]) {
        // MUTATION: a tell the sealer refuses (`DEPOSIT_TELL_UNKNOWN`) — the copy is never sent.
        expect(known.has(tellOf(type, own))).toBe(true);
      }
    }
  });

  it.each(DM_EVENT_TYPES)("an own device is told nothing: %s", type => {
    // MUTATION: `toOwnDevice` ignored — this account's other phone rings for
    // what its own person wrote, asked or accepted.
    expect(tellOf(type, true)).toBe(DEPOSIT_TELL.NOTHING);
  });
});

describe("urgentOf: the server pushes exactly for a copy that tells something", () => {
  it.each(DM_EVENT_TYPES)("urgent exactly when told: %s, to a contact's device", type => {
    // MUTATION: `urgentOf` answers from anything but the tell (always true,
    // always false, or a list of its own) — a receipt pushes, or a message does not.
    expect(urgentOf(tellOf(type, false, false))).toBe(DECIDED[type] !== DEPOSIT_TELL.NOTHING);
  });

  it.each(DM_EVENT_TYPES)("never urgent to one of this account's own devices: %s", type => {
    // MUTATION: the own-device rule skipped for the bit — this account's other
    // phone is pushed for what its own person wrote.
    expect(urgentOf(tellOf(type, true))).toBe(false);
  });

  it("urgent for a message, a request and a pin, and for nothing else; an unpin is not", () => {
    const urgent = DM_EVENT_TYPES.filter(type => urgentOf(tellOf(type, false)));
    // MUTATION: an edit made urgent (an edit tells
    // nothing) — every correction pushes the other person's phone.
    expect(urgent.sort()).toEqual(["dm.request", "message.new", "pin.set"]);
    // MUTATION: PIN not urgent, or an unpin urgent — a pin never reaches an
    // iPhone, or an unpin pushes one.
    expect(urgentOf(tellOf("pin.set", false, false))).toBe(false);
  });

  it("every tell the wire knows: urgent unless NOTHING; a decoy (which tells NOTHING) never", () => {
    for (const tell of Object.values(DEPOSIT_TELL)) {
      // MUTATION: a tell value with an answer of its own — the bit and the hint disagree.
      expect(urgentOf(tell)).toBe(tell !== DEPOSIT_TELL.NOTHING);
    }
    // The sealer refuses a decoy that tells anything (`DEPOSIT_TELL_UNKNOWN`),
    // so the one tell a decoy can carry is never urgent.
    expect(urgentOf(DEPOSIT_TELL.NOTHING)).toBe(false);
  });
});

/** Every object literal under `src/` that is a `mailbox.deposit` request: it names a `deposit_id`. */
function depositRequests(
  fileName: string,
  source: string,
): Array<{ at: string; urgent: string | null }> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Array<{ at: string; urgent: string | null }> = [];
  const nameOf = (p: ts.ObjectLiteralElementLike): string | null =>
    p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : null;
  const visit = (node: ts.Node) => {
    if (
      ts.isObjectLiteralExpression(node) &&
      node.properties.some(p => nameOf(p) === "deposit_id")
    ) {
      const urgent = node.properties.find(p => nameOf(p) === "urgent");
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      found.push({
        at: `${fileName}:${line + 1}`,
        urgent:
          urgent === undefined
            ? null
            : ts.isPropertyAssignment(urgent)
              ? urgent.initializer.getText(sf).replace(/\s+/g, " ")
              : urgent.getText(sf),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Every call of `urgentOf` and every declaration of a function by that name. */
function urgentOfUses(fileName: string, source: string): { calls: number; declarations: number } {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  let calls = 0;
  let declarations = 0;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "urgentOf"
    ) {
      calls++;
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === "urgentOf") declarations++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { calls, declarations };
}

function srcFiles(): string[] {
  const SRC = path.join(__dirname, "..", "..", "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(full);
    }
  };
  walk(SRC);
  return files;
}

describe("the deposit request's urgent comes from urgentOf, and from nowhere else", () => {
  it("the scan sees a request, its urgent and a missing one", () => {
    // The scan must be able to fail.
    expect(depositRequests("a.ts", "send({ deposit_id: id, urgent: true });")).toEqual([
      { at: "a.ts:1", urgent: "true" },
    ]);
    expect(depositRequests("a.ts", "send({ deposit_id: id, blob });")).toEqual([
      { at: "a.ts:1", urgent: null },
    ]);
    expect(depositRequests("a.ts", "send({ deposit_id: id, urgent });")[0].urgent).toBe("urgent");
    expect(depositRequests("a.ts", 'request("ONLINE", { urgent: true });')).toEqual([]);
    expect(urgentOfUses("a.ts", "export function urgentOf(t) { return t; } urgentOf(1);")).toEqual({
      calls: 1,
      declarations: 1,
    });
  });

  it("every deposit request says urgent, as urgentOf answers it; urgentOf is called there alone", () => {
    const SRC = path.join(__dirname, "..", "..", "src");
    const requests: Array<{ at: string; urgent: string | null }> = [];
    const calls: string[] = [];
    const declarations: string[] = [];
    for (const file of srcFiles()) {
      const source = fs.readFileSync(file, "utf8");
      const rel = path.relative(SRC, file);
      requests.push(...depositRequests(rel, source));
      const uses = urgentOfUses(rel, source);
      for (let i = 0; i < uses.calls; i++) calls.push(rel);
      for (let i = 0; i < uses.declarations; i++) declarations.push(rel);
    }
    // The senders of a deposit; a new one is decided here, not by accident.
    //   - DepositScheduler: every event of the delivery pipeline.
    //   - CallOverDoors: a 1:1 call's STORED frames (the ring, its end, the
    //     decline, the answer) go at once over the peer's contact door, never queued: a ring
    //     waiting for an outbox pass has rung out. Its copies tell NOTHING (the push of a call
    //     is the ring's own path, `ring` beside the deposit), and the server refuses a deposit
    //     with a `ring` unless `urgent` is false: its bit is the literal false,
    //     which is what urgentOf answers for the tell it seals, held below.
    const CALLS = path.join("calling", "delivery", "CallOverDoors.ts");
    expect(requests.map(r => r.at.slice(0, r.at.lastIndexOf(":")))).toEqual([
      CALLS,
      path.join("infrastructure", "delivery", "DepositScheduler.ts"),
    ]);
    const callSource = fs.readFileSync(path.join(SRC, CALLS), "utf8");
    // MUTATION: a call deposit that tells MESSAGE (or a tell taken from a variable) — its
    // literal `urgent: false` would then disagree with the sealed tell.
    expect(callSource.match(/\btell:\s*[^,\n}]+/g)).toEqual(["tell: DEPOSIT_TELL.NOTHING"]);
    expect(urgentOf(DEPOSIT_TELL.NOTHING)).toBe(false);
    for (const r of requests.filter(q => q.at.startsWith(`${CALLS}:`))) {
      // MUTATION: `urgent: true` on a call deposit — the server refuses every ring.
      expect({ at: r.at, urgent: r.urgent }).toEqual({ at: r.at, urgent: "false" });
    }
    for (const r of requests.filter(q => !q.at.startsWith(`${CALLS}:`))) {
      // MUTATION: `urgent: true` (or false, or a test of the event type) in the
      // request — the bit and the sealed tell can disagree; or `urgent` left
      // out — the server refuses every deposit.
      expect({ at: r.at, urgent: r.urgent?.startsWith("urgentOf(") ?? false }).toEqual({
        at: r.at,
        urgent: true,
      });
    }
    // MUTATION: a second `urgentOf`, or a second caller computing the bit for
    // something else — two places that can each decide what pushes.
    expect(declarations).toEqual([path.join("infrastructure", "delivery", "interfaces.ts")]);
    expect(calls).toEqual([path.join("infrastructure", "delivery", "DepositScheduler.ts")]);
  });
});

// ---------------------------------------------------------------------------
// The tell is a hint: nothing under src/ reads it
// ---------------------------------------------------------------------------

/**
 * Every place a source file READS a property named `tell`: `x.tell`,
 * `x?.tell`, `x["tell"]`, and a destructuring that takes it (`{ tell }`,
 * `{ tell: t }`). Writing it (an object literal's `tell:`), declaring it (an
 * interface member) and naming it in a comment are not reads.
 */
function tellReads(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const at = (node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push(`${line + 1}: ${node.getText(sf).replace(/\s+/g, " ")}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "tell") at(node);
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "tell"
    ) {
      at(node);
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const taken = node.propertyName ?? node.name;
      if ((ts.isIdentifier(taken) || ts.isStringLiteralLike(taken)) && taken.text === "tell") {
        at(node.parent.parent);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** The wire itself: it frames the tell at the seal and reads it back at the open. */
const DEFINITION = path.join("data", "crypto", "v2", "deposit.ts");

/**
 * Reads of a `tell` that is NOT an opened deposit's, each with why. An entry is
 * the file and the expression, exactly: a second read in the same file is a
 * finding.
 */
const NOT_AN_OPENED_DEPOSIT: Readonly<Record<string, readonly string[]>> = {
  // The sealer hands the scheduler's decision (`SealHow.tell`) to `sealDeposit`.
  [path.join("infrastructure", "crypto", "DirectMessageCryptoAdapter.ts")]: ["how.tell"],
};

describe("the tell is a hint, never a fact", () => {
  it("the scan sees every way a tell can be read, and no way it is written", () => {
    // The scan must be able to fail: each form of a read is a finding.
    expect(tellReads("a.ts", "const t = openDeposit(d, m, k).tell;")).toHaveLength(1);
    expect(tellReads("a.ts", "if (opened?.tell === 1) notify();")).toHaveLength(1);
    expect(tellReads("a.ts", 'const t = opened["tell"];')).toHaveLength(1);
    expect(tellReads("a.ts", "const { kind, tell } = openDeposit(d, m, k);")).toHaveLength(1);
    expect(tellReads("a.ts", "const { tell: hint } = opened;")).toHaveLength(1);
    expect(tellReads("a.ts", "function f({ tell }: OpenedDeposit) {}")).toHaveLength(1);
    // And what is no read is none.
    expect(
      tellReads(
        "a.ts",
        `// opened.tell is a hint
         interface How { tell: number }
         const how: How = { tell: 1 };
         const tell = tellOfEvent(eventOf("message.new"), false);
         seal({ tell });`,
      ),
    ).toEqual([]);
  });

  it("nothing under src/ reads the tell of an opened deposit", () => {
    const SRC = path.join(__dirname, "..", "..", "src");
    const findings: string[] = [];
    const allowedSeen = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
        const rel = path.relative(SRC, full);
        if (rel === DEFINITION) continue;
        const allowed = NOT_AN_OPENED_DEPOSIT[rel] ?? [];
        for (const hit of tellReads(full, fs.readFileSync(full, "utf8"))) {
          const expression = hit.slice(hit.indexOf(": ") + 2);
          const key = `${rel}|${expression}`;
          if (allowed.includes(expression) && !allowedSeen.has(key)) {
            allowedSeen.add(key);
            continue;
          }
          findings.push(`${rel}:${hit}`);
        }
      }
    };
    walk(SRC);
    // MUTATION: the puller, an applier, the notifier or a screen reads
    // `opened.tell` — a sender's unbound byte decides what is stored or shown.
    expect(findings).toEqual([]);
    // The allowlist names only reads that exist: a stale entry is removed, not kept.
    expect([...allowedSeen].sort()).toEqual(
      Object.entries(NOT_AN_OPENED_DEPOSIT)
        .flatMap(([rel, expressions]) => expressions.map(e => `${rel}|${e}`))
        .sort(),
    );
  });

  it("the definition reads it where the wire says: framed at the seal, returned by the open", () => {
    const SRC = path.join(__dirname, "..", "..", "src");
    const file = path.join(SRC, DEFINITION);
    const reads = tellReads(file, fs.readFileSync(file, "utf8")).map(hit =>
      hit.slice(hit.indexOf(": ") + 2),
    );
    // MUTATION: the definition grows a reader of its own (a tell that changes
    // how a deposit is opened) — the hint became a fact inside the wire.
    expect(reads.sort()).toEqual(["input.tell", "input.tell"]);
  });
});
