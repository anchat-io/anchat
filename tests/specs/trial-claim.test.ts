/**
 * The trial claim: the server decides everything; the app asks
 * once, attests a session the server says is not attested, asks once more,
 * and tells each answer apart.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { claimTrial } from "@/core/use-cases/subscription/claimTrial";
import { RpcError } from "@/infrastructure/sync/types";

const MARK = "a".repeat(64);

function deps(opts: { had?: boolean; answers: Array<unknown | RpcError> }) {
  const answers = [...opts.answers];
  const invoke = jest.fn(async () => {
    const next = answers.shift();
    if (next instanceof RpcError) throw next;
    return next;
  });
  const attest = jest.fn(async () => true);
  const deviceMark = jest.fn(async () => MARK);
  return {
    invoke,
    attest,
    deviceMark,
    deps: {
      db: { get: jest.fn(async () => (opts.had ? { n: 1 } : null)) } as never,
      rpc: { invoke } as never,
      attest,
      deviceMark,
    },
  };
}

const refused = (code: string) =>
  new RpcError({ code: code as never, message: code, retryable: false });

it("a grant answers the offer the server held", async () => {
  const t = deps({ answers: [{ subscription: { tier: "PREMIUM" }, days: 7 }] });
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({
    outcome: "granted",
    tier: "PREMIUM",
    days: 7,
  });
  // MUTATION: the mark not sent — a namespace that gives one trial per device
  // refuses every claim, or (if it did not read it) gives one to every account.
  expect(t.invoke).toHaveBeenCalledWith(
    "subscription.trial-claim",
    { device_mark: MARK },
    expect.anything(),
  );
});

it("an account with a subscription on this device asks nothing", async () => {
  const t = deps({ had: true, answers: [] });
  // MUTATION: no local check — every boot of every subscriber asks the server.
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({ outcome: "held" });
  expect(t.invoke).not.toHaveBeenCalled();
});

it("an unattested session is attested, then asked once more", async () => {
  const t = deps({
    answers: [refused("TRIAL_NEEDS_ATTESTATION"), { subscription: { tier: "VIP" }, days: 30 }],
  });
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toMatchObject({ outcome: "granted" });
  // MUTATION: claimed again before the attestation is the socket's — the
  // server refuses the second ask too.
  expect(t.attest).toHaveBeenCalledTimes(1);
  expect(t.attest.mock.invocationCallOrder[0]).toBeLessThan(t.invoke.mock.invocationCallOrder[1]);
});

it("an attestation that could not be made is said, and nothing asked again", async () => {
  const t = deps({ answers: [refused("TRIAL_NEEDS_ATTESTATION")] });
  t.attest.mockResolvedValueOnce(false);
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({ outcome: "not_attested" });
  expect(t.invoke).toHaveBeenCalledTimes(1);
});

it("refused again after the socket took an attested token is a bug, not an outcome", async () => {
  const t = deps({
    answers: [refused("TRIAL_NEEDS_ATTESTATION"), refused("TRIAL_NEEDS_ATTESTATION")],
  });
  // MUTATION: read as "not attested" — the socket's refresh losing the
  // attestation hides behind a quiet outcome. MUTATION: no bound — the app
  // attests and asks in a loop.
  await expect(claimTrial({ userId: "u" }, t.deps)).rejects.toThrow(/after the socket took/);
  expect(t.invoke).toHaveBeenCalledTimes(2);
});

it("a grant without its days is an error, never zero days", async () => {
  const t = deps({ answers: [{ subscription: { tier: "PREMIUM" } }] });
  await expect(claimTrial({ userId: "u" }, t.deps)).rejects.toThrow(/tier or days/);
});

it("an offer switched off and an account not offered are told apart", async () => {
  for (const code of ["TRIAL_OFF", "TRIAL_NOT_OFFERED"]) {
    const t = deps({ answers: [refused(code)] });
    await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({
      outcome: "not_offered",
      code,
    });
  }
});

it("an attestation the policy does not admit is said with its verdict, and not attested again", async () => {
  const t = deps({
    answers: [
      new RpcError({
        code: "TRIAL_NOT_ADMITTED" as never,
        message: "not admitted",
        retryable: false,
        details: { verdict: "attestation_invalid", reason: "signing_cert" },
      }),
    ],
  });
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({
    outcome: "not_admitted",
    verdict: "attestation_invalid",
    reason: "signing_cert",
  });
  // MUTATION: read as "attest" — a new key and a second claim, refused the same.
  expect(t.attest).not.toHaveBeenCalled();
  expect(t.invoke).toHaveBeenCalledTimes(1);

  const bare = deps({ answers: [refused("TRIAL_NOT_ADMITTED")] });
  // MUTATION: a refusal without its verdict taken as one — the log cannot say why.
  await expect(claimTrial({ userId: "u" }, bare.deps)).rejects.toThrow(/verdict and reason/);
});

it("a trial already granted is held, not granted again", async () => {
  const t = deps({ answers: [{ subscription: { tier: "PREMIUM" }, deduped: true }] });
  // MUTATION: deduped read as a grant — "Premium is yours" on every device.
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({ outcome: "held" });
});

it("any other failure is thrown, never read as no trial", async () => {
  const t = deps({ answers: [refused("STORAGE_ERROR")] });
  await expect(claimTrial({ userId: "u" }, t.deps)).rejects.toBeInstanceOf(RpcError);
});

it("a phone that was given a trial already is told apart from an account that was", async () => {
  const t = deps({ answers: [refused("TRIAL_DEVICE_USED")] });
  // MUTATION: read as not_offered — the account is told it had a subscription,
  // or nothing is said and its owner never learns why no trial came.
  await expect(claimTrial({ userId: "u" }, t.deps)).resolves.toEqual({ outcome: "device_used" });
  // MUTATION: attested again — a new key does not make the phone a new one.
  expect(t.attest).not.toHaveBeenCalled();
  expect(t.invoke).toHaveBeenCalledTimes(1);
});

it("a phone that cannot say which it is claims nothing", async () => {
  const t = deps({ answers: [] });
  t.deviceMark.mockRejectedValueOnce(new Error("Android gave this app no device id"));
  // MUTATION: the claim sent without a mark — the server refuses it, or on a
  // namespace that is not limited per device grants one nobody can place.
  await expect(claimTrial({ userId: "u" }, t.deps)).rejects.toThrow(/no device id/);
  expect(t.invoke).not.toHaveBeenCalled();
});

it("the same mark is sent when the claim is asked again after attesting", async () => {
  const t = deps({
    answers: [refused("TRIAL_NEEDS_ATTESTATION"), { subscription: { tier: "PREMIUM" }, days: 7 }],
  });
  await claimTrial({ userId: "u" }, t.deps);
  // MUTATION: the mark made per ask — two Keychain values for one phone.
  expect(t.deviceMark).toHaveBeenCalledTimes(1);
  expect(t.invoke.mock.calls.map(c => (c as unknown[])[1])).toEqual([
    { device_mark: MARK },
    { device_mark: MARK },
  ]);
});
