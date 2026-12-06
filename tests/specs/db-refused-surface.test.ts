/**
 * A database that refused to open is said by name, never a spinner.
 *
 * A refused open (`DbKeyError`: `db.key_lost`, `db.key_wrong`,
 * `db.plaintext_refused`, `db.cipher_missing`, `db.key_refused`) never makes the
 * account's infra ready, and the session gate drew the encryption spinner for
 * every "not ready": up for ever, the refusal only in the console. The gate's
 * choice is `authGateSurface` (pure); what the screen says and offers per code is
 * `databaseRefusal` (errorMessages.ts). Held here:
 *
 *   1. every code of `DbKeyFailure` (read from dbKey.ts, so a new one fails here)
 *      reaches the refused surface, not the spinner — with the infra awaited and
 *      during onboarding, where it is not;
 *   2. what does NOT refuse stays the spinner (no error); another build failure is
 *      its own surface (below);
 *      a logout or a Forget started from the screen draws its own overlay;
 *   3. each code has its own support code, registered, and the one action true
 *      for it: the account's file → remove the account; the build → update;
 *   4. AuthProvider renders through the surface and draws the screen for it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { authGateSurface, gateArrivalView, type AuthGateFacts } from "@/providers/authGateSurface";
import { DbKeyError, type DbKeyFailure } from "@/infrastructure/db/dbKey";
import { databaseRefusal, ERROR_CODES } from "@/shared/errorMessages";
import { linkArrivalView } from "@/shared/arrivalView";

const ROOT = join(__dirname, "..", "..");

/** The codes of the `DbKeyFailure` union, as dbKey.ts declares them. */
function declaredCodes(): DbKeyFailure[] {
  const source = readFileSync(join(ROOT, "src/infrastructure/db/dbKey.ts"), "utf8");
  const decl = /export type DbKeyFailure\s*=([^;]+);/.exec(source);
  if (!decl) throw new Error("DbKeyFailure not found in dbKey.ts");
  return [...decl[1].matchAll(/"([^"]+)"/g)].map(m => m[1] as DbKeyFailure);
}

const CODES = declaredCodes();

const facts = (over: Partial<AuthGateFacts> = {}): AuthGateFacts => ({
  isLoggingOut: false,
  loggingOutSilent: false,
  userId: "u1",
  isRestoring: false,
  isEncryptionReady: true,
  gateOnInfra: true,
  infraError: null,
  arrival: null,
  online: true,
  ...over,
});

describe("every refusal reaches its screen, not the spinner", () => {
  it("knows the nine codes dbKey.ts declares", () => {
    expect([...CODES].sort()).toEqual(
      [
        // At-rest layout 2 (atRestLayout.ts).
        "atrest.history_key_lost",
        "atrest.history_key_wrong",
        "atrest.layout_unsupported",
        "db.cipher_missing",
        "db.key_lost",
        "db.key_refused",
        "db.key_wrong",
        // The baseline squash (retiredChain.ts).
        "db.layout_behind_baseline",
        "db.plaintext_refused",
      ].sort(),
    );
  });

  it.each(CODES)("%s, with the app waiting for the infra", code => {
    // MUTATION: the refusal checked after the spinner — every code is "loading".
    expect(authGateSurface(facts({ infraError: new DbKeyError(code, "refused") }))).toEqual({
      kind: "database_refused",
      code,
    });
  });

  it.each(CODES)("%s, during onboarding (the render does not wait for the infra)", code => {
    expect(
      authGateSurface(facts({ gateOnInfra: false, infraError: new DbKeyError(code, "refused") })),
    ).toEqual({ kind: "database_refused", code });
  });

  it("is the screen even while the session is still being restored", () => {
    expect(
      authGateSurface(
        facts({ isRestoring: true, infraError: new DbKeyError("db.key_lost", "refused") }),
      ).kind,
    ).toBe("database_refused");
  });
});

describe("what is not a refusal keeps its own surface", () => {
  it("an infra not ready yet is the spinner", () => {
    expect(authGateSurface(facts()).kind).toBe("loading");
  });

  it("a ready account is the app", () => {
    expect(authGateSurface(facts({ gateOnInfra: false })).kind).toBe("app");
  });

  it("the Forget the screen starts draws the sign-out overlay, a duress one the blank", () => {
    const refused = new DbKeyError("db.key_wrong", "refused");
    expect(authGateSurface(facts({ isLoggingOut: true, infraError: refused })).kind).toBe(
      "logging_out",
    );
    expect(
      authGateSurface(facts({ isLoggingOut: true, loggingOutSilent: true, infraError: refused }))
        .kind,
    ).toBe("silent_teardown");
  });

  it("with nobody signed in a stale refusal draws nothing of its own", () => {
    expect(
      authGateSurface(
        facts({
          userId: undefined,
          gateOnInfra: false,
          infraError: new DbKeyError("db.key_lost", "x"),
        }),
      ).kind,
    ).toBe("app");
  });
});

describe("an arrival keeps its screen while the gate waits", () => {
  it.each(["receiving", "importing", "finishing", "words", "words-account"] as const)(
    "%s: the arrival screen, not the spinner",
    arrival => {
      // MUTATION: the arrival ignored — the bare spinner over "Adding this phone" for a second.
      const surface = authGateSurface(facts({ arrival }));
      expect(surface.kind).toBe("arriving");
    },
  );

  it("draws the view the link step draws, title and online included", () => {
    const surface = authGateSurface(facts({ arrival: "finishing", online: false }));
    if (surface.kind !== "arriving") throw new Error(`expected arriving, got ${surface.kind}`);
    expect(surface.view.title).toBe("Adding this phone");
    expect(surface.view).toEqual(linkArrivalView("finishing", false));
  });

  it("covers every wait: the restore and the encryption too", () => {
    expect(authGateSurface(facts({ arrival: "importing", isRestoring: true })).kind).toBe(
      "arriving",
    );
    expect(authGateSurface(facts({ arrival: "words", isEncryptionReady: false })).kind).toBe(
      "arriving",
    );
  });

  it("a joined link has nothing of its own to draw here: the spinner", () => {
    expect(authGateSurface(facts({ arrival: "joined" })).kind).toBe("loading");
  });

  it("a refusal comes first", () => {
    // MUTATION: the arrival checked before the refusal — a refused database behind "Adding…".
    expect(
      authGateSurface(
        facts({ arrival: "finishing", infraError: new DbKeyError("db.key_lost", "refused") }),
      ).kind,
    ).toBe("database_refused");
  });

  it("a logout comes first; a ready account is the app", () => {
    expect(authGateSurface(facts({ arrival: "finishing", isLoggingOut: true })).kind).toBe(
      "logging_out",
    );
    expect(authGateSurface(facts({ arrival: "finishing", gateOnInfra: false })).kind).toBe("app");
  });
});

describe("each code says its own thing and offers the one true action", () => {
  it("has a support code of its own, registered", () => {
    const supports = CODES.map(code => databaseRefusal(code).friendly.code);
    expect(new Set(supports).size).toBe(CODES.length);
    for (const support of supports) expect(ERROR_CODES[support]).toBeDefined();
  });

  it("the account's file: remove the account; the build: update the app", () => {
    // MUTATION: cipher_missing offered the removal — it would erase a file a
    // correct build opens.
    expect(databaseRefusal("db.key_lost").action).toBe("remove_account");
    expect(databaseRefusal("db.key_wrong").action).toBe("remove_account");
    expect(databaseRefusal("db.plaintext_refused").action).toBe("remove_account");
    expect(databaseRefusal("db.cipher_missing").action).toBe("update_app");
    expect(databaseRefusal("db.key_refused").action).toBe("update_app");
    // Layout 1 and the history key's loss are about the account's files here: removed and added.
    expect(databaseRefusal("atrest.layout_unsupported").action).toBe("remove_account");
    expect(databaseRefusal("atrest.history_key_lost").action).toBe("remove_account");
    expect(databaseRefusal("atrest.history_key_wrong").action).toBe("remove_account");
  });

  it("never names a key, a path or an internal code to the person", () => {
    for (const code of CODES) {
      const message = databaseRefusal(code).friendly.message;
      expect(message).not.toMatch(/db\.|sqlcipher|pragma|wrap key|\/|DbKeyError/i);
    }
  });
});

describe("AuthProvider renders through the surface", () => {
  const source = readFileSync(join(ROOT, "src/providers/AuthProvider.tsx"), "utf8");

  it("asks authGateSurface and draws DatabaseRefusedScreen for a refusal", () => {
    expect(source).toMatch(/authGateSurface\(\{/);
    expect(source).toMatch(
      /case "database_refused":\s*cover = <DatabaseRefusedScreen code=\{surface\.code\} \/>;/,
    );
  });

  it("draws the spinner only for the loading surface, bounded by SETTLE_SLOW_MS", () => {
    // MUTATION: the old `if (isRestoring || !isEncryptionReady || gateOnInfra)` back.
    expect(source).not.toMatch(/if \(isRestoring \|\| !isEncryptionReady \|\| gateOnInfra\)/);
    expect(source).not.toContain('<LoadingOverlay visible type="encryption" />');
    expect(source).toMatch(
      /case "loading":[\s\S]{0,200}?cover = <GateLoadingScreen signedIn=\{!!userId\} \/>;/,
    );
    const screens = readFileSync(join(ROOT, "src/providers/AuthGateWaitScreens.tsx"), "utf8");
    const loading = screens.slice(screens.indexOf("export function GateLoadingScreen"));
    // MUTATION (never slow): a stack build that hangs leaves the bare spinner, nothing to press.
    expect(loading).toContain("const slow = useSlowAfter(true, SETTLE_SLOW_MS);");
    expect(loading).toContain("<LeaveAccount exit={exit} />");
    expect(loading.match(/<LoadingOverlay visible type="encryption" \/>/g)).toHaveLength(1);
  });

  it("draws the arrival screen for the arriving surface, fed the held arrival", () => {
    expect(source).toMatch(
      /case "arriving":[\s\S]{0,200}?cover = <GateArrivalScreen view=\{surface\.view\} \/>;/,
    );
    expect(source).toMatch(/arrival: linkArrival\?\.kind \?\? null,/);
  });

  it("draws the failed build's screen for infra_failed", () => {
    expect(source).toMatch(
      /case "infra_failed":[\s\S]{0,200}?cover = <InfraFailedScreen error=\{surface\.error\} \/>;/,
    );
  });

  it("the gate's arrival screen is bounded by SETTLE_SLOW_MS and offers the way off", () => {
    const screens = readFileSync(join(ROOT, "src/providers/AuthGateWaitScreens.tsx"), "utf8");
    // MUTATION: no timer — a build that hangs leaves "Adding this phone" with nothing to press.
    expect(screens).toContain("const slow = useSlowAfter(true, SETTLE_SLOW_MS);");
    expect(screens).toContain(
      "<ArrivalScreen view={gateArrivalView(view, slow)} actions={null} exit={exit} />",
    );
    const arrival = readFileSync(
      join(ROOT, "src/features/deviceAdmission/components/ArrivalScreen.tsx"),
      "utf8",
    );
    // The exit is drawn for a slow footer when there are no actions.
    expect(arrival).toMatch(
      /exit && footer\.kind === "slow" \? \(\s*<SlowFooter exit=\{exit\} \/>/,
    );
  });
});

describe("a build that failed otherwise, or hangs, is never a cover for ever", () => {
  const failed = new Error("migration 0201 failed");

  it("is its own surface while the gate waits for the infra, not the spinner", () => {
    // MUTATION: no infra_failed — the spinner for ever, the error only in the console.
    expect(authGateSurface(facts({ infraError: failed }))).toEqual({
      kind: "infra_failed",
      error: failed,
    });
  });

  it.each(["receiving", "importing", "finishing", "words", "words-account", "joined"] as const)(
    "comes before the arrival screen (%s)",
    arrival => {
      // MUTATION: the arrival checked first — "Adding this phone" over a failed build for ever.
      expect(authGateSurface(facts({ arrival, infraError: failed })).kind).toBe("infra_failed");
    },
  );

  it("a refusal and a logout still come first", () => {
    const refused = new DbKeyError("db.key_lost", "refused");
    expect(authGateSurface(facts({ arrival: "finishing", infraError: refused })).kind).toBe(
      "database_refused",
    );
    expect(authGateSurface(facts({ isLoggingOut: true, infraError: failed })).kind).toBe(
      "logging_out",
    );
  });

  it("a failure to go live comes with a ready stack: the app, retried by the lifecycle", () => {
    expect(authGateSurface(facts({ gateOnInfra: false, infraError: failed })).kind).toBe("app");
  });

  it("with nobody signed in a stale failure draws nothing of its own", () => {
    expect(
      authGateSurface(facts({ userId: undefined, gateOnInfra: false, infraError: failed })).kind,
    ).toBe("app");
  });

  it("past SETTLE_SLOW_MS the gate's arrival screen offers the way off (slow footer)", () => {
    const view = linkArrivalView("finishing", true)!;
    expect(view.footer).toEqual({ kind: "none" });
    expect(gateArrivalView(view, false)).toBe(view);
    // MUTATION: never slow — a hang leaves the screen with no way off.
    expect(gateArrivalView(view, true)).toEqual({ ...view, footer: { kind: "slow" } });
  });
});
