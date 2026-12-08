/**
 * An account acts only once it is LIVE — its signup finished on this device.
 *
 * During onboarding (`pending_encryption`) the infra is up for the signup
 * steps' own writes, but the account is unfinished: the server refuses it. A
 * hook that started on the infra alone fetched TURN for the onboarding
 * account, got `ACCOUNT_UNFINISHED`, and the activation hook read that refusal
 * as "finalize now" — the account was marked finished before its recovery
 * words were confirmed.
 *
 * The lifecycle half (going live once, on `authenticated`) is held by
 * infra-lifecycle.test.ts. This file holds the wiring: every hook that acts for
 * the account is fed the live gate, never the infra gate, and the sync engine
 * starts in one place only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the account-live gate", () => {
  const authProvider = read("src/providers/AuthProvider.tsx");

  it.each(["useCryptoV2Bootstrap", "useAccountActivation"])(
    "%s starts on the live account — it is what makes the device a member",
    hook => {
      const call = authProvider.match(new RegExp(`${hook}\\(\\{[^)]*\\}\\)`))?.[0];
      expect(call).toBeDefined();
      // MUTATION: `ready: infraReady` — the hook runs during onboarding.
      expect(call).toContain("ready: accountLive");
    },
  );

  it("useNftTierReconciliation starts on a device that serves its account, its arrival ended", () => {
    const call = authProvider.match(/useNftTierReconciliation\(\{[^)]*\}\)/)?.[0];
    expect(call).toContain("ready: nftChecksReady");
    // MUTATION: `accountLive` in place of `deviceServing` — it runs behind the recovery-words
    // cover, on a device its account has not listed yet.
    expect(authProvider).toContain(
      "const nftChecksReady = servesWithNoRestoreOpen(deviceServing, deviceStanding);",
    );
  });

  it.each([
    "useDeviceRegistration",
    "useDeviceAccountTierSync",
    "useDeviceAccountAvatarSync",
    "useStorageAutoCleanup",
    "useBackgroundWarm",
  ])("%s starts on a device that serves its account", hook => {
    const call = authProvider.match(new RegExp(`${hook}\\(\\{[^)]*\\}\\)`))?.[0];
    expect(call).toBeDefined();
    // MUTATION: `ready: accountLive` — it runs behind the recovery-words cover,
    // on a device its account has not listed yet.
    expect(call).toContain("ready: deviceServing");
  });

  it("serving is live AND a member AND bound, in one place", () => {
    const hook = read("src/providers/useDeviceServing.ts");
    // MUTATION: live alone — a device on its way in counts as serving. Without
    // the binding — a new phone's push, presence, TURN and trial go out a
    // round trip before its session is bound, and are refused.
    expect(hook).toContain('return live && standing?.kind === "member" && sessionBound;');
  });

  it("presence starts on a serving device", () => {
    expect(authProvider).toMatch(/usePresenceManager\(\{[^)]*enabled: deviceServing/);
  });

  it("the CallManager starts on a serving device", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    // MUTATION: an init keyed on the userId alone — TURN for an onboarding account.
    expect(overlay).toContain("if (!userId || !deviceServing || !initGate.begin(userId)) return;");
  });

  it("the tier-lapse reset starts on a serving device", () => {
    const bootstrap = read("src/providers/BootstrapProvider.tsx");
    expect(bootstrap).toContain("useTierLapseReset(serving ? userId : null);");
  });

  it("the shared users list loads on a serving device, and never during signup", () => {
    // MUTATION: the default auto-load — every discoverable user fetched and
    // stored while the username step ran.
    expect(read("src/contexts/UsersContext.tsx")).toContain("useUsers({ autoLoad: serving })");
    expect(read("src/features/auth/components/UsernameForm.tsx")).toContain(
      "useUsers({ autoLoad: false })",
    );
  });

  it("the sync engine starts in goLive and nowhere else", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    // Calls, not mentions in comments.
    const starts = root.match(/^[ \t]*[^/\s].*\bsyncEngine\.start\(\)/gm) ?? [];
    // MUTATION: starting it with the stack again.
    expect(starts).toHaveLength(1);
    const goLiveAt = root.indexOf("const goLive = ");
    const startAt = root.indexOf(starts[0] ?? "");
    expect(goLiveAt).toBeGreaterThan(0);
    // Inside goLive's body: after its definition, before the line that says
    // the account went live.
    const liveAt = root.indexOf('logger.info("infra.live"');
    expect(startAt).toBeGreaterThan(goLiveAt);
    expect(startAt).toBeLessThan(liveAt);
  });
});
