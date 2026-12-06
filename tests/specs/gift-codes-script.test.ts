/**
 * The gift codes' admin script (`pnpm gift:<env>`,
 * scripts/gift-codes.mjs) and what a code is (scripts/gift-code-lib.cjs).
 *
 * The admin-only function behind it (`subscription-gift-admin`) is held by its Go
 * tests. Here: the code is drawn from 80 random bits and spelled the one way the
 * phone and the server read it (tests/vectors/gift-code.json), the command lines
 * it accepts, and — the script run as a subprocess against a stub `orama` — that
 * the namespace is sent the HASH and never the code, that a dry run draws and
 * sends nothing, that it names the network and the namespace, and that it refuses
 * a target it is not pointed at.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_ADMIN_KEY } from "../helpers/fakeOramaKeys";

interface Lib {
  ALPHABET: string;
  codeFromBytes(b: Buffer): string;
  canonicalize(s: string): string | null;
  format(c: string): string;
  hashOf(c: string): string;
  hashFromArgument(s: string): string | null;
  argumentProblems(argv: string[]): string[];
  statusOf(row: Record<string, unknown>, now: number): string;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/gift-code-lib.cjs");
const ROOT = join(__dirname, "..", "..");
const VECTORS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "gift-code.json"), "utf8"),
) as {
  drawn: { bytes: string; canonical: string; shown: string; hash: string }[];
  typed: { input: string; canonical: string | null }[];
};

const TARGET = ["--network", "example-net", "--namespace", "example-ns"];

describe("a gift code", () => {
  it("is 80 bits spelled in 16 Crockford characters, and hashed as the server reads it", () => {
    for (const d of VECTORS.drawn) {
      const c = lib.codeFromBytes(Buffer.from(d.bytes, "hex"));
      // MUTATION: fewer bits per character, another alphabet, a hash of the grouped form.
      expect(c).toBe(d.canonical);
      expect(lib.format(c)).toBe(d.shown);
      expect(lib.hashOf(c)).toBe(d.hash);
      expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    }
  });

  it("is drawn from exactly ten bytes", () => {
    expect(() => lib.codeFromBytes(Buffer.alloc(9))).toThrow(/exactly 10 random bytes/);
    expect(() => lib.codeFromBytes(Buffer.alloc(11))).toThrow(/exactly 10 random bytes/);
  });

  it("is read from what a person types, case, separators and look-alikes aside", () => {
    for (const t of VECTORS.typed) expect(lib.canonicalize(t.input)).toBe(t.canonical);
  });

  it("takes a hash or a code wherever one of them is asked for", () => {
    const d = VECTORS.drawn[2];
    expect(lib.hashFromArgument(d.hash)).toBe(d.hash);
    expect(lib.hashFromArgument(d.shown.toLowerCase())).toBe(d.hash);
    expect(lib.hashFromArgument("not a code")).toBeNull();
    // A hash in capitals is not a hash: the server holds lower case.
    expect(lib.hashFromArgument(d.hash.toUpperCase())).toBeNull();
  });

  it("is told as the server treats it: revoked, then expired, then used up", () => {
    const row = { revoked_at: null, expires_at: 100, redeemed_count: 1, max_redemptions: 1 };
    expect(lib.statusOf({ ...row, revoked_at: 5 }, 200)).toBe("revoked");
    expect(lib.statusOf(row, 200)).toBe("expired");
    expect(lib.statusOf({ ...row, expires_at: 300 }, 200)).toBe("used up");
    expect(lib.statusOf({ ...row, expires_at: 300, max_redemptions: 2 }, 200)).toBe("live");
    // The moment of expiry is already expired (the redemption's `expires_at > now`).
    expect(lib.statusOf({ ...row, expires_at: 200, max_redemptions: 2 }, 200)).toBe("expired");
  });
});

describe("the arguments of the gift script", () => {
  const ok = (...a: string[]) => lib.argumentProblems([...TARGET, ...a]);

  it("accepts each command with what it takes", () => {
    expect(ok("create", "--tier", "VIP", "--period", "6mo")).toEqual([]);
    expect(
      ok(
        "create",
        "--tier",
        "PREMIUM",
        "--period",
        "1yr",
        "--uses",
        "5",
        "--expires-days",
        "30",
        "--note",
        "for Ann",
        "--dry-run",
      ),
    ).toEqual([]);
    expect(ok("list")).toEqual([]);
    expect(ok("revoke", VECTORS.drawn[0].hash, "--dry-run")).toEqual([]);
    expect(ok("revoke", VECTORS.drawn[2].shown)).toEqual([]);
    expect(ok("redemptions", VECTORS.drawn[2].hash)).toEqual([]);
  });

  it("refuses a create that does not say the tier and the period, or says them wrong", () => {
    expect(ok("create")).toEqual([
      "create needs --tier PREMIUM|VIP",
      "create needs --period 1mo|6mo|1yr",
    ]);
    expect(ok("create", "--tier", "GOLD", "--period", "2mo")).toEqual([
      "--tier is PREMIUM or VIP, not GOLD",
      "--period is 1mo, 6mo or 1yr, not 2mo",
    ]);
  });

  it("bounds the uses, the days and the note", () => {
    const base = ["create", "--tier", "VIP", "--period", "1mo"];
    expect(ok(...base, "--uses", "0")).toHaveLength(1);
    expect(ok(...base, "--uses", "10001")).toHaveLength(1);
    expect(ok(...base, "--uses", "1.5")).toHaveLength(1);
    expect(ok(...base, "--expires-days", "0")).toHaveLength(1);
    expect(ok(...base, "--expires-days", "1096")).toHaveLength(1);
    expect(ok(...base, "--note", "x".repeat(201))).toHaveLength(1);
    expect(
      ok(...base, "--uses", "10000", "--expires-days", "1095", "--note", "x".repeat(200)),
    ).toEqual([]);
  });

  it("refuses the flags of another command, a typo, a missing value and an unknown command", () => {
    expect(ok("list", "--tier", "VIP")).toEqual(["list takes no --tier"]);
    expect(ok("revoke", VECTORS.drawn[0].hash, "--uses", "2")).toEqual(["revoke takes no --uses"]);
    expect(ok("list", "--dry-run")).toEqual(["list changes nothing: --dry-run does not apply"]);
    expect(ok("create", "--tier")).toContain("--tier needs a value");
    expect(ok("list", "--dry-runn")).toEqual(["unknown argument --dry-runn"]);
    expect(ok("destroy")).toEqual(["unknown command destroy: create, list, revoke, redemptions"]);
    expect(lib.argumentProblems(TARGET)).toEqual([
      "name a command: create, list, revoke, redemptions",
    ]);
  });

  it("revoke and redemptions name one code or hash, and it is one", () => {
    expect(ok("revoke")).toEqual(["revoke needs the code or its hash"]);
    expect(ok("revoke", "nonsense")).toEqual([
      "revoke: the argument is neither a gift code nor a SHA-256 hash",
    ]);
    expect(ok("redemptions", VECTORS.drawn[0].hash, VECTORS.drawn[1].hash)).toEqual([
      "redemptions takes one code or hash, not 2",
    ]);
  });
});

// ---- the script as it runs, against a stub `orama` ---------------------------

const KEY = FAKE_ADMIN_KEY;
const NETWORK = '{"name":"example-net","gateway_url":"https://devnet.orama.test"}';

// The stub logs every `function invoke` (the data it was given) and answers the
// admin function from a table in STUB_ANSWERS, by action.
const STUB = `#!${process.execPath}
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a[0] === "network") { console.log(${JSON.stringify(NETWORK)}); process.exit(0); }
if (a[0] === "auth") {
  console.log("Authenticated with https://devnet.orama.test\\n  namespace:  example-ns\\n  role:       admin");
  process.exit(0);
}
if (a[0] === "function" && a[1] === "invoke" && a[2] === "subscription-gift-admin") {
  const data = JSON.parse(a[a.indexOf("--data") + 1]);
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(data) + "\\n");
  const answers = JSON.parse(process.env.STUB_ANSWERS);
  const answer = answers[data.action];
  const result = typeof answer === "function" ? answer(data) : answer;
  if (answer === undefined) { console.log("Output: " + JSON.stringify({ ok: false, error: { code: "CONFLICT", message: "code_exists" } })); process.exit(0); }
  const echoed = JSON.parse(JSON.stringify(result).replace('"@hash"', JSON.stringify(data.code_hash || "")));
  console.log("Output: " + JSON.stringify({ ok: true, result: echoed }));
  process.exit(0);
}
console.error("unexpected orama " + a.join(" ")); process.exit(1);
`;

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
  sent: Record<string, unknown>[];
}

function runScript(args: string[], answers: Record<string, unknown>): Outcome {
  const dir = mkdtempSync(join(tmpdir(), "gift-script-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "orama"), STUB);
    chmodSync(join(dir, "bin", "orama"), 0o755);
    writeFileSync(join(dir, "log"), "");
    const r = spawnSync(process.execPath, ["scripts/gift-codes.mjs", ...TARGET, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        ORAMA_TOKEN: KEY,
        ANCHAT_CONFIG_DIR: process.env.ANCHAT_CONFIG_DIR!,
        STUB_ANSWERS: JSON.stringify(answers),
        STUB_LOG: join(dir, "log"),
      },
      timeout: 60_000,
    });
    const sent = readFileSync(join(dir, "log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(l => JSON.parse(l) as Record<string, unknown>);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, sent };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const HELD = {
  code_hash: "@hash",
  tier: "VIP",
  period: "6mo",
  max_redemptions: 3,
  redeemed_count: 1,
  expires_at: Date.parse("2030-01-01T00:00:00Z"),
  revoked_at: null,
  note: "for Ann",
  created_at: 1,
};

describe("gift-codes.mjs, as it is run", () => {
  it("draws the code here, sends the namespace its hash alone, and shows it once", () => {
    const r = runScript(
      ["create", "--tier", "VIP", "--period", "6mo", "--uses", "3", "--note", "for Ann"],
      { create: { code: HELD } },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("example-net/example-ns");
    expect(r.sent).toHaveLength(1);
    const sent = r.sent[0];
    expect(sent).toMatchObject({
      action: "create",
      tier: "VIP",
      period: "6mo",
      max_redemptions: 3,
      note: "for Ann",
    });
    const shown = /^\s+([0-9A-Z]{4}(?:-[0-9A-Z]{4}){3})$/m.exec(r.stdout)?.[1];
    expect(shown).toBeDefined();
    const canonical = lib.canonicalize(shown!)!;
    // MUTATION: the code (or its grouped form) sent instead of, or beside, its hash.
    expect(sent.code_hash).toBe(createHash("sha256").update(canonical).digest("hex"));
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain(canonical);
    expect(wire).not.toContain(shown!);
    expect(Object.keys(sent).sort()).toEqual(
      ["action", "code_hash", "expires_at", "max_redemptions", "note", "period", "tier"].sort(),
    );
    // Seven days from now, at least: the default is 90.
    expect(Number(sent.expires_at)).toBeGreaterThan(Date.now() + 80 * 86400000);
    // Neither the key nor the code reaches the error stream.
    expect(r.stderr).not.toContain(KEY);
    expect(r.stderr).not.toContain(canonical);
  });

  it("draws a different code each time", () => {
    const a = runScript(["create", "--tier", "VIP", "--period", "1mo"], { create: { code: HELD } });
    const b = runScript(["create", "--tier", "VIP", "--period", "1mo"], { create: { code: HELD } });
    expect(a.sent[0].code_hash).not.toBe(b.sent[0].code_hash);
  });

  it("shows no code when the namespace refuses the row, and says which hash to look for", () => {
    const r = runScript(["create", "--tier", "VIP", "--period", "1mo"], {});
    expect(r.status).toBe(2);
    expect(r.stdout).not.toMatch(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/);
    expect(r.stderr).toContain("the code was not shown");
    expect(r.stderr).toContain(String(r.sent[0].code_hash));
  });

  it("a dry run draws nothing and sends nothing", () => {
    const r = runScript(["create", "--tier", "PREMIUM", "--period", "1yr", "--dry-run"], {});
    expect(r.status).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.stdout).toContain("dry run");
    expect(r.stdout).not.toMatch(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/);
  });

  it("revokes by the code a person was given, sending its hash", () => {
    const d = VECTORS.drawn[2];
    const r = runScript(["revoke", d.shown], {
      redemptions: { code: HELD, redemptions: [] },
      revoke: { code: { ...HELD, revoked_at: 5 }, revoked_now: true },
    });
    expect(r.status).toBe(0);
    expect(r.sent.map(s => [s.action, s.code_hash])).toEqual([
      ["redemptions", d.hash],
      ["revoke", d.hash],
    ]);
    expect(JSON.stringify(r.sent)).not.toContain(d.canonical);
    expect(r.stdout).toContain("revoked");
  });

  it("a revoke dry run reads and revokes nothing", () => {
    const r = runScript(["revoke", VECTORS.drawn[0].hash, "--dry-run"], {
      redemptions: { code: HELD, redemptions: [] },
    });
    expect(r.status).toBe(0);
    expect(r.sent.map(s => s.action)).toEqual(["redemptions"]);
  });

  it("lists every code by hash prefix with its status, and who redeemed one", () => {
    const list = runScript(["list"], { list: { codes: [HELD], now: 1 } });
    expect(list.status).toBe(0);
    expect(list.stdout).toContain("VIP");
    expect(list.stdout).toContain("1/3");
    expect(list.stdout).toContain("live");
    const who = runScript(["redemptions", VECTORS.drawn[0].hash], {
      redemptions: { code: HELD, redemptions: [{ user_id: "carol", redeemed_at: 1761213600000 }] },
    });
    expect(who.stdout).toContain("carol");
    expect(who.stdout).toContain("1 redemption(s)");
  });

  it("refuses a command line the lib refuses, before it asks the namespace anything", () => {
    const r = runScript(["create", "--tier", "VIP"], {});
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("create needs --period");
    expect(r.sent).toEqual([]);
  });

  it("refuses without the target on the command line", () => {
    const r = spawnSync(process.execPath, ["scripts/gift-codes.mjs", "list"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: process.env.PATH },
      timeout: 60_000,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("refusing");
  });
});
