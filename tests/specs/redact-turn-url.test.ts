/**
 * TURN URL redaction.
 *
 * The property under test is a privacy one: no output may contain the host.
 * A redactor that quietly returns its input on a shape it does not recognise
 * leaks exactly the thing it exists to remove, and looks like it worked — so
 * the malformed cases matter more here than the happy path.
 */
import { redactTurnUrl, redactTurnUrls } from "@/shared/redactTurnUrl";
import { scrubFields } from "@/infrastructure/logger";

const HOST = "relay.example.net";

describe("redactTurnUrl", () => {
  it("keeps the rung and drops the host", () => {
    // Scheme, port and transport are what say WHICH rung failed — 401 on the
    // UDP rung and 401 on the stealth :443 rung are different diagnoses.
    expect(redactTurnUrl(`turns:${HOST}:443?transport=tcp`)).toBe("turns:…:443?transport=tcp");
    expect(redactTurnUrl(`turn:${HOST}:3478`)).toBe("turn:…:3478");
    expect(redactTurnUrl(`stun:${HOST}:3478`)).toBe("stun:…:3478");
  });

  it("never emits the host, whatever the shape", () => {
    const inputs = [
      `turns:${HOST}:443?transport=tcp`,
      `turn:${HOST}`, // no port
      `turn:${HOST}:3478?transport=udp&foo=bar`,
      `TURNS:${HOST}:5349`,
      HOST, // no scheme at all
      `:${HOST}:443`, // empty scheme
      `turn:${HOST}:`, // trailing colon
    ];
    for (const input of inputs) {
      expect(redactTurnUrl(input)).not.toContain(HOST);
    }
  });

  it("degrades to a marker rather than passing anything through", () => {
    // A string with no scheme separator cannot be split into host and rung, so
    // there is nothing safe to keep. Returning the input would leak it.
    expect(redactTurnUrl(HOST)).toBe("turn:…");
    expect(redactTurnUrl("")).toBe("");
    expect(redactTurnUrl(undefined)).toBe("");
    expect(redactTurnUrl(null)).toBe("");
    expect(redactTurnUrl(42)).toBe("");
  });

  it("redacts every entry of a rung list", () => {
    const out = redactTurnUrls([`turn:${HOST}:3478`, `turns:${HOST}:443?transport=tcp`]);
    expect(out).toEqual(["turn:…:3478", "turns:…:443?transport=tcp"]);
    expect(out.join(" ")).not.toContain(HOST);
  });
});

/**
 * The logger's scrub list, for the one field that motivated it.
 *
 * Redacting at the call site is where it is done; this is what makes it hold
 * for a call site that has not been written yet.
 */
describe("logger scrubbing of TURN secrets", () => {
  it("redacts `credential`, not only `credentials`", () => {
    // RTCConfiguration names it in the SINGULAR. The plural entry that was
    // already in the list does not match it, so a config object routed through
    // the logger would have carried a live TURN secret.
    const out = scrubFields({ username: "1787649833:other-ns", credential: "z2eR21regRnj" });
    expect(JSON.stringify(out)).not.toContain("z2eR21regRnj");
  });

  it("redacts the turn-specific spellings too", () => {
    const out = scrubFields({ turnCredential: "secret-a", turn_credential: "secret-b" });
    const s = JSON.stringify(out);
    expect(s).not.toContain("secret-a");
    expect(s).not.toContain("secret-b");
  });
});
