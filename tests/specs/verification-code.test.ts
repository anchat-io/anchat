/**
 * The QR verification payload.
 *
 * The parse side is the interesting half: a camera reads whatever is in front
 * of it, so this code has to tell "someone else's QR" apart from "a tampered
 * AnChat code" apart from "a valid one". Conflating the first two is how a
 * security warning gets shown for pointing the phone at a bus timetable, and a
 * warning that cries wolf is not a warning.
 */
import { decodeVerificationCode, encodeVerificationCode } from "@/data/crypto/v2/verificationCode";
import { toBase64 } from "@/data/crypto/utils/encoding";

const USER = "11111111-1111-4111-8111-111111111111";
const SN = new Uint8Array(32).fill(0x7f);

describe("verification code", () => {
  it("round-trips", () => {
    const r = decodeVerificationCode(encodeVerificationCode(USER, SN));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.code.userId).toBe(USER);
    expect(r.code.snValue).toEqual(SN);
  });

  it("rejects a safety number of the wrong length", () => {
    expect(() => encodeVerificationCode(USER, new Uint8Array(31))).toThrow(/32 bytes/);
  });

  it("rejects a user id containing the separator", () => {
    expect(() => encodeVerificationCode("a:b", SN)).toThrow(/':'/);
  });

  it("reports a foreign QR as foreign, not as tampering", () => {
    for (const junk of ["https://example.com", "", "WIFI:S:cafe;;", "anchat-verify"]) {
      const r = decodeVerificationCode(junk);
      expect(r).toEqual({ ok: false, reason: "not-an-anchat-code" });
    }
  });

  it("names an unsupported version instead of calling it malformed", () => {
    const r = decodeVerificationCode(`anchat-verify:99:${USER}:${toBase64(SN)}`);
    expect(r).toEqual({ ok: false, reason: "unsupported-version", version: "99" });
  });

  it("rejects a truncated safety number", () => {
    const r = decodeVerificationCode(`anchat-verify:2:${USER}:${toBase64(new Uint8Array(16))}`);
    expect(r).toEqual({ ok: false, reason: "malformed" });
  });
});
