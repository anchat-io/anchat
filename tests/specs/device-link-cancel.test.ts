/**
 * Leaving a link on either phone tells the other at once: both machines run
 * against one in-memory relay and one clock, as two phones would.
 *
 * What it must hold, each with the mutation that breaks it:
 *   - the new phone's cancel at its code takes slot 4 with its abort, and the
 *     existing phone ends at once with "The other phone cancelled.";
 *   - the existing phone's cancel (its Cancel, its header back) writes its abort,
 *     and the new phone ends at once with the same line;
 *   - only an abort that opens under slot 4's key ends a link that way;
 *   - a phone that goes away without a word still ends at the link's life.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import * as core from "@/data/crypto/core";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  decodeLinkChallenge,
  decodeLinkDone,
  decodeLinkQr,
  decodeLinkSlot4,
  drawLinkEphemeral,
  drawLinkRendezvous,
  encodeLinkAbort,
  encodeLinkHello,
  encodeLinkReveal,
  LINK_LIFE_MS,
  linkCode,
  linkCommit,
  linkRelayAuth,
  linkSlotKey,
  linkTranscriptHash,
  openLinkSlot,
  sealLinkSlot,
  type LinkHelloFields,
  type LinkQr,
} from "@/data/crypto/v2/deviceLink";
import { generateDeviceKeys } from "@/data/crypto/v2/deviceIdentity";
import {
  offerLink,
  type OfferLinkDeps,
  type OfferState,
} from "@/core/use-cases/deviceLink/offerLink";
import {
  acceptLink,
  type AcceptLinkDeps,
  type AcceptState,
} from "@/core/use-cases/deviceLink/acceptLink";
import { deviceLinkProblem, ERROR_CODES } from "@/shared/errorMessages";
import { relayDouble, until, virtualTimer, type RelayDouble } from "../helpers/linkRelayDouble";

beforeAll(() => runRngHealthCheck());

const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const CANCELLED = "The other phone cancelled. Start again.";

type Timer = ReturnType<typeof virtualTimer>;

function offerDeps(relay: RelayDouble, timer: Timer, calls: string[]): OfferLinkDeps {
  return {
    relay,
    timer,
    suite: CURRENT_SUITE.id,
    preconditions: async () => null,
    joinAdmission: async () => null,
    recheckBeforeGrant: async () => null,
    takeToken: async () => ({ e: 202611, t: "t", y: "y" }),
    stepUp: async () => {
      calls.push("stepUp");
      return true;
    },
    readPhrase: async () => {
      calls.push("readPhrase");
      return PHRASE;
    },
    ownChain: async () => ({
      userId: "11111111-1111-4111-8111-111111111111",
      accountPublicKey: new Uint8Array(32).fill(0x31),
      genesisHash: new Uint8Array(32).fill(0x21),
      headVersion: 4,
      headHash: new Uint8Array(32).fill(0x22),
    }),
    approve: async () => "linked",
    onApproving: () => undefined,
    log: () => undefined,
  };
}

function acceptDeps(relay: RelayDouble, timer: Timer, calls: string[]): AcceptLinkDeps {
  return {
    relay,
    timer,
    isOtherQr: () => false,
    drawDevice: () => ({ deviceId: "android-0011223344556677", keys: generateDeviceKeys() }),
    drawEphemeral: drawLinkEphemeral,
    device: { platform: "android", displayName: "Pixel 8" },
    phraseValid: () => true,
    accountPublicKeyOf: async () => new Uint8Array(32),
    accountHeldHere: async () => false,
    importAndSignIn: async () => {
      calls.push("import");
    },
    verifyChain: async () => "ok",
    requestJoin: async () => "requested",
    awaitJoined: async () => "joined",
    eraseImport: async () => undefined,
    log: () => undefined,
  };
}

/** Both phones, the existing one showing its QR and the new one having scanned it. */
async function twoPhones(over: Partial<OfferLinkDeps> = {}) {
  const relay = relayDouble();
  const timer = virtualTimer();
  const calls: string[] = [];
  const offerStates: OfferState[] = [];
  const acceptStates: AcceptState[] = [];
  const existing = offerLink({ ...offerDeps(relay, timer, calls), ...over }, s =>
    offerStates.push(s),
  );
  await until(() => offerStates.some(s => s.kind === "showing-qr"));
  const qr = offerStates.find(s => s.kind === "showing-qr") as Extract<
    OfferState,
    { kind: "showing-qr" }
  >;
  const fresh = acceptLink(qr.qrText, acceptDeps(relay, timer, calls), s => acceptStates.push(s));
  return { relay, timer, calls, existing, fresh, offerStates, acceptStates };
}

/** Both phones at the code: the new one shows it, the existing one asks for it. */
async function atTheCode(over: Partial<OfferLinkDeps> = {}) {
  const p = await twoPhones(over);
  await until(
    () =>
      p.acceptStates.some(s => s.kind === "show-code") &&
      p.offerStates.some(s => s.kind === "enter-code"),
  );
  const shown = p.acceptStates.find(s => s.kind === "show-code") as Extract<
    AcceptState,
    { kind: "show-code" }
  >;
  return { ...p, code: shown.code, rv: p.relay.onlyRendezvous() };
}

describe("Cancel on the new phone", () => {
  it("writes its abort in slot 4, and the existing phone ends at once with the line", async () => {
    // MUTATION: the new phone leaves without a word — the existing one waits out the link life.
    const p = await atTheCode();
    const cancelledAt = p.timer.nowMs();
    p.fresh.cancel();
    const end = await p.existing.done;
    expect(end).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: "link-cancelled",
    });
    expect(p.timer.nowMs() - cancelledAt).toBeLessThan(10_000);
    expect(p.offerStates[p.offerStates.length - 1]).toEqual(end);
    if (end.kind !== "failed") throw new Error("not failed");
    const told = deviceLinkProblem(end.reason, end.peerReason, "existing");
    expect(told.message).toBe(CANCELLED);
    expect(told.code).toBe("LNK-040");
    expect(ERROR_CODES["LNK-040"]).toBeDefined();
    // The phrase was never read: nothing can follow D's abort in slot 4.
    expect(p.calls).not.toContain("readPhrase");
    await p.fresh.done;
  });

  it("after the code was typed, the grant's write finds D's abort and ends by its name", async () => {
    // MUTATION: the slot-4 conflict left as link-slot-taken, the alarm for a second writer.
    let release: ((ok: boolean) => void) | null = null;
    const p = await atTheCode({
      stepUp: () => new Promise<boolean>(r => (release = r)),
    });
    p.existing.submitCode(p.code);
    await until(() => release !== null);
    // D cancels while A's owner passes the step-up.
    p.fresh.cancel();
    await p.fresh.done;
    release!(true);
    const end = await p.existing.done;
    expect(end).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: "link-cancelled",
    });
    // Slot 4 holds D's abort: no grant was written.
    const slot4 = openLinkSlot(
      linkSlotKey(qrOf(p.offerStates, p.timer), 4),
      p.relay.slot(p.rv, 4)!,
    )!;
    expect(decodeLinkSlot4(slot4)).toEqual({ kind: "abort", reason: "link-cancelled" });
  });

  it("when the existing phone's answer got there first, DONE in slot 5 says it", async () => {
    // MUTATION: a cancel that finds slot 4 taken says nothing more.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const accepted: AcceptState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const qr = qrOf(states, timer);
    const fresh = acceptLink(qr.text, acceptDeps(relay, timer, []), s => accepted.push(s));
    await until(() => accepted.some(s => s.kind === "show-code"));
    // D has not read slot 4 yet when its owner cancels.
    const get = relay.get.bind(relay);
    relay.get = async input => (input.afterSlot === 3 ? [] : get(input));
    existing.cancel();
    await existing.done;
    fresh.cancel();
    await fresh.done;
    const rv = relay.onlyRendezvous();
    expect(decodeLinkDone(openLinkSlot(linkSlotKey(qr, 5), relay.slot(rv, 5)!)!)).toBe(
      "link-cancelled",
    );
  });
});

describe("Cancel on the existing phone", () => {
  it("at the code entry writes link-cancelled, and the new phone ends at once with the line", async () => {
    // MUTATION: the owner's leaving written as link-peer-aborted — the new phone says "stopped".
    const p = await atTheCode();
    const cancelledAt = p.timer.nowMs();
    p.existing.cancel();
    const end = await p.fresh.done;
    expect(end).toEqual({
      kind: "failed",
      reason: "link-peer-aborted",
      peerReason: "link-cancelled",
    });
    expect(p.timer.nowMs() - cancelledAt).toBeLessThan(10_000);
    if (end.kind !== "failed") throw new Error("not failed");
    expect(deviceLinkProblem(end.reason, end.peerReason, "new").message).toBe(CANCELLED);
    expect(p.calls).not.toContain("import");
    await p.existing.done;
  });

  it("while the QR shows, after the challenge: the abort follows the reveal", async () => {
    // MUTATION: a cancel before slot 3 writes nothing — the new phone shows its code to nobody.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => relay.slot(rv, 2) !== null);
    existing.cancel();
    // The new phone's reveal arrives after the owner left.
    relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
    await existing.done;
    expect(states.some(s => s.kind === "enter-code")).toBe(false);
    expect(decodeLinkSlot4(phone.open(4, relay.slot(rv, 4)!)!)).toEqual({
      kind: "abort",
      reason: "link-cancelled",
    });
  });

  it("the header back leaves through the same cancel as the Cancel button", () => {
    // MUTATION: the header back calls router.back() alone, the abort left to the unmount.
    const src = fs.readFileSync(
      path.join(__dirname, "../../src/features/deviceLink/screens/LinkDeviceScreen.tsx"),
      "utf8",
    );
    expect(src).toMatch(/<InnerGlassHeader[^>]*onBackPress=\{cancel\}/);
    expect(src).toMatch(
      /const cancel = useCallback\(\(\) => \{\s*if \(open\) leaveLinkOffer\(\);\s*router\.back\(\);/,
    );
    // The QR and the code entry each carry the Cancel button.
    const cancels = src.match(/onPress=\{cancel\}[^]*?>Cancel</g) ?? [];
    expect(cancels.length).toBe(2);
  });
});

describe("The new phone's code has a way out", () => {
  it("show-code draws a Cancel that leaves the link, then goes back", () => {
    // MUTATION: the code drawn alone — no way out until the link's life ends.
    const src = fs.readFileSync(
      path.join(__dirname, "../../src/features/deviceLink/components/LinkAcceptStep.tsx"),
      "utf8",
    );
    const showCode = src.slice(src.indexOf('state.kind === "show-code"'));
    const branch = showCode.slice(0, showCode.indexOf("} else if"));
    expect(branch).toMatch(/onPress=\{cancel\}[^]*?>Cancel</);
    expect(src).toMatch(
      /const cancel = useCallback\(\(\) => \{\s*leaveLinkAccept\(\);\s*onBack\(\);/,
    );
  });
});

describe("Only the linked peer's abort ends a link as cancelled", () => {
  it("a foreign abort in slot 4 does not end the existing phone's code entry", async () => {
    // MUTATION: any blob in slot 4 read as D's cancel, unopened.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => relay.slot(rv, 2) !== null);
    const nonceA = decodeLinkChallenge(phone.open(2, relay.slot(rv, 2)!)!);
    relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
    await until(() => states.some(s => s.kind === "enter-code"));

    // Without the QR's secret a put is refused outright.
    const stranger = drawLinkRendezvous(timer.nowMs());
    await expect(
      relay.put({
        rvId: phone.qr.rvId,
        auth: linkRelayAuth({ rvId: phone.qr.rvId, linkSecret: stranger.linkSecret }),
        slot: 4,
        blob: sealLinkSlot(linkSlotKey(phone.qr, 4), encodeLinkAbort("link-cancelled")),
      }),
    ).rejects.toMatchObject({ reason: "link-rendezvous-gone" });

    // An abort sealed under another key (another link's, another slot's) lands, and opens nowhere.
    const foreignKey = linkSlotKey({ rvId: phone.qr.rvId, linkSecret: stranger.linkSecret }, 4);
    relay.inject(rv, 4, sealLinkSlot(foreignKey, encodeLinkAbort("link-cancelled")));
    for (let i = 0; i < 20; i++) {
      timer.advance(1_000);
      await new Promise(r => setImmediate(r));
    }
    expect(states.some(s => s.kind === "failed")).toBe(false);

    // The code still decides; the grant's write then names the second writer.
    const t = linkTranscriptHash(phone.qr.body, phone.hello, nonceA, phone.nonceD);
    existing.submitCode(linkCode(t));
    expect(await existing.done).toMatchObject({
      kind: "failed",
      reason: "link-slot-taken",
      peerReason: null,
    });
  });

  it("a foreign abort in slot 4 is not the other phone's cancel on the new phone", async () => {
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const accepted: AcceptState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const fresh = acceptLink(qrOf(states, timer).text, acceptDeps(relay, timer, []), s =>
      accepted.push(s),
    );
    await until(() => accepted.some(s => s.kind === "show-code"));
    const qr = qrOf(states, timer);
    const other = drawLinkRendezvous(timer.nowMs());
    relay.inject(
      relay.onlyRendezvous(),
      4,
      sealLinkSlot(
        linkSlotKey({ rvId: qr.rvId, linkSecret: other.linkSecret }, 4),
        encodeLinkAbort("link-cancelled"),
      ),
    );
    const end = await fresh.done;
    expect(end).toMatchObject({ kind: "failed", reason: "link-grant-malformed" });
    if (end.kind !== "failed") throw new Error("not failed");
    expect(end.peerReason).toBeNull();
    expect(deviceLinkProblem(end.reason, end.peerReason, "new").message).not.toBe(CANCELLED);
    existing.cancel();
    await existing.done;
  });
});

describe("A phone that goes away without a word", () => {
  it("leaves the existing phone's code entry to end at the link's life", async () => {
    // MUTATION: the slot-4 watch ends the code entry on its own clock, or never lets it end.
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const phone = handPlayedPhone(qrOf(states, timer));
    const rv = relay.onlyRendezvous();
    relay.inject(rv, 1, phone.blob(1, phone.hello));
    await until(() => relay.slot(rv, 2) !== null);
    relay.inject(rv, 3, phone.blob(3, encodeLinkReveal(phone.nonceD)));
    await until(() => states.some(s => s.kind === "enter-code"));
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    expect(states.some(s => s.kind === "failed")).toBe(false);
    timer.advance(LINK_LIFE_MS);
    expect(await existing.done).toEqual({
      kind: "failed",
      reason: "link-expired",
      peerReason: null,
    });
  });

  it("leaves the new phone's code to end at the link's life", async () => {
    const relay = relayDouble();
    const timer = virtualTimer();
    const states: OfferState[] = [];
    const accepted: AcceptState[] = [];
    // The existing phone answers up to the code, then is gone: it writes nothing more.
    const existing = offerLink(offerDeps(relay, timer, []), s => states.push(s));
    await until(() => states.some(s => s.kind === "showing-qr"));
    const startedAt = timer.nowMs();
    const fresh = acceptLink(qrOf(states, timer).text, acceptDeps(relay, timer, []), s =>
      accepted.push(s),
    );
    await until(() => accepted.some(s => s.kind === "show-code"));
    // Its relay is cut off: no write of its reaches the rendezvous.
    relay.put = async () => {
      throw new Error("cut off");
    };
    existing.cancel();
    expect(await fresh.done).toEqual({
      kind: "failed",
      reason: "link-expired",
      peerReason: null,
    });
    expect(timer.nowMs() - startedAt).toBeGreaterThanOrEqual(LINK_LIFE_MS - 1_000);
    await existing.done;
  });
});

describe("the cancelled line", () => {
  it("is LNK-040 on both phones, and only for the peer's cancel", () => {
    for (const side of ["existing", "new"] as const) {
      const told = deviceLinkProblem("link-peer-aborted", "link-cancelled", side);
      expect(told).toEqual({ message: CANCELLED, code: "LNK-040" });
      expect(deviceLinkProblem("link-peer-aborted", null, side).code).toBe("LNK-018");
    }
  });
});

function qrOf(states: OfferState[], timer: Timer): LinkQr & { text: string } {
  const shown = states.find(s => s.kind === "showing-qr") as Extract<
    OfferState,
    { kind: "showing-qr" }
  >;
  const qr = decodeLinkQr(shown.qrText, Math.floor(timer.nowMs() / 60_000), () => false);
  return { ...qr, text: shown.qrText };
}

/** The new phone, played by hand: its HELLO and its reveal. */
function handPlayedPhone(qr: LinkQr) {
  const eph = drawLinkEphemeral();
  const fields: LinkHelloFields = {
    suite: qr.suite,
    deviceId: "android-aabbccddeeff00112233445566778899",
    ed25519Pub: core.ed25519KeyPairFromSeed(new Uint8Array(32).fill(0x41)).publicKey,
    x25519Pub: core.x25519PublicKey(new Uint8Array(32).fill(0x42)),
    mlkemPub: core.mlkem768PublicKeyFromSeed(new Uint8Array(64).fill(0x43)),
    ephX25519Pub: eph.x25519Pub,
    ephMlkemPub: eph.mlkemPub,
    platform: "android",
    displayName: "Pixel 8",
  };
  const nonceD = new Uint8Array(32).fill(0x44);
  const hello = encodeLinkHello(fields, linkCommit(qr.body, fields, nonceD));
  return {
    qr,
    nonceD,
    hello,
    blob: (slot: 1 | 3, body: Uint8Array) => sealLinkSlot(linkSlotKey(qr, slot), body),
    open: (slot: 2 | 4, blob: Uint8Array) => openLinkSlot(linkSlotKey(qr, slot), blob),
  };
}
