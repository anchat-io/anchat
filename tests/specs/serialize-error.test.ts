/**
 * serializeError — every log of a thrown value goes through it.
 *
 * `[SDKError: [object Object]]` sat in the device logs for weeks and nobody
 * could say what had failed. Two faults compounded: the SDK builds its Error
 * with `body?.error` as the message, and our gateway answers with the canonical
 * envelope where `error` is an OBJECT — so `new Error(obj)` stringified it away.
 * Then serializeError kept `name/message/stack` and DISCARDED the very fields
 * (`code`, `httpStatus`, `details`) that still held the answer.
 *
 * RULE FOR THIS FILE: every assertion traces to that shipped bug or to an
 * invariant stated in the source.
 */
import { serializeError } from "@/infrastructure/logger";

/** Mirrors @orama-network/orama's SDKError: an Error subclass carrying the response. */
class FakeSdkError extends Error {
  name = "SDKError";
  constructor(
    message: unknown,
    public httpStatus: number,
    public code: string,
    public details: unknown,
  ) {
    // The SDK does exactly this — an object argument is stringified here and
    // its contents are unrecoverable from `.message` afterwards.
    super(message as string);
  }
}

describe("serializeError", () => {
  it("recovers a real message when the Error's own message is [object Object]", () => {
    const body = { error: { code: "NOT_FOUND", message: "cid not owned by caller" } };
    const err = new FakeSdkError(body.error, 404, "HTTP_404", body);

    // Precondition: this is genuinely the broken shape, not a strawman.
    expect(err.message).toBe("[object Object]");

    const out = serializeError(err);

    expect(out.message).toBe("NOT_FOUND: cid not owned by caller");
  });

  it("keeps the diagnostic fields instead of dropping them", () => {
    const body = { error: { code: "TIER_GATE", message: "quota exceeded" } };
    const out = serializeError(new FakeSdkError(body.error, 402, "HTTP_402", body));

    // Without these the log says a status-less, code-less "something failed",
    // which is what made this undiagnosable from logs alone.
    expect(out.code).toBe("HTTP_402");
    expect(out.httpStatus).toBe(402);
    expect(out.details).toBeDefined();
  });

  it("never invents a message over a real one", () => {
    const err = new FakeSdkError("connection reset", 502, "HTTP_502", {
      error: { message: "something else entirely" },
    });

    // A usable message wins. Preferring `details` would rewrite errors that
    // were already reporting themselves correctly.
    expect(serializeError(err).message).toBe("connection reset");
  });

  it("scrubs the response body — details is NOT scrubbed by the caller", () => {
    // Logger.write scrubs `fields` only; `err` goes to the sinks as returned.
    // A raw server body can carry secrets, so the scrub has to happen here.
    const out = serializeError(
      new FakeSdkError("boom", 500, "HTTP_500", { token: "super-secret", cid: "Qm123" }),
    );

    expect(JSON.stringify(out.details)).not.toContain("super-secret");
    expect(JSON.stringify(out.details)).toContain("Qm123");
  });

  it("still handles a plain Error and a non-Error throw", () => {
    const plain = serializeError(new Error("ordinary failure"));
    expect(plain.name).toBe("Error");
    expect(plain.message).toBe("ordinary failure");
    expect(plain.code).toBeUndefined();

    expect(serializeError("just a string").message).toBe("just a string");
    expect(serializeError({ a: 1 }).name).toBe("NonError");
  });
});
