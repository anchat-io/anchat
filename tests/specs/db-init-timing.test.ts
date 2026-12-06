/**
 * A fresh account's local database took 9.5 s to initialize on the Seeker,
 * 7.4 s on the Pixel, 0.5 s on the iPhone. Instrumentation only: one `db.init_timing` line per
 * init — the open and key, the PRAGMAs, the connection claim, the migrations (in all, and the 5
 * slowest with their statement counts), the read connection's open.
 */
import { logger } from "@/infrastructure/logger";
import { initTimingFields, INIT_TIMING_SLOWEST } from "@/infrastructure/db/initTiming";
import { makeLocalDb } from "../helpers/localDb";
import { LOCAL_MIGRATIONS } from "../../db/migrations/_generated/local";

describe("db.init_timing", () => {
  it("summarises the migrations: in all, and the five slowest with their statements", () => {
    const migrations = Array.from({ length: 8 }, (_, i) => ({
      version: 100 + i,
      statements: i + 1,
      ms: [5, 90, 1, 40, 70, 3, 60, 20][i],
    }));
    const f = initTimingFields({
      totalMs: 400,
      handleCached: false,
      openKeyMs: 12,
      pragmasMs: 7,
      claimMs: 2,
      migrations,
      readOpenMs: 9,
    });
    expect(f).toMatchObject({
      total_ms: 400,
      handle_cached: false,
      open_key_ms: 12,
      pragmas_ms: 7,
      claim_ms: 2,
      migrations_run: 8,
      migrations_ms: 289,
      migration_statements: 36,
      read_open_ms: 9,
    });
    expect(f.slowest).toEqual([
      { version: 101, ms: 90, statements: 2 },
      { version: 104, ms: 70, statements: 5 },
      { version: 106, ms: 60, statements: 7 },
      { version: 103, ms: 40, statements: 4 },
      { version: 107, ms: 20, statements: 8 },
    ]);
    expect((f.slowest as unknown[]).length).toBe(INIT_TIMING_SLOWEST);
  });

  it("a phase that did not run is null, never zero", () => {
    const f = initTimingFields({
      totalMs: 3,
      handleCached: true,
      openKeyMs: null,
      pragmasMs: null,
      claimMs: null,
      migrations: [],
      readOpenMs: null,
    });
    expect(f).toMatchObject({ open_key_ms: null, pragmas_ms: null, read_open_ms: null });
  });

  it("an init emits the line, with every migration it applied", async () => {
    const info = jest.spyOn(logger, "info");
    const f = await makeLocalDb();
    const line = info.mock.calls.find(c => c[0] === "db.init_timing");
    // MUTATION: not emitted — the 9.5 s stays a mystery.
    expect(line).toBeDefined();
    const fields = line![1] as Record<string, unknown>;
    // Every local migration, on a fresh database (since the baseline squash: the baseline alone).
    expect(fields.migrations_run).toBe(LOCAL_MIGRATIONS.length);
    expect(typeof fields.migrations_ms).toBe("number");
    expect(typeof fields.open_key_ms).toBe("number");
    expect(typeof fields.pragmas_ms).toBe("number");
    expect(typeof fields.claim_ms).toBe("number");
    expect((fields.slowest as unknown[]).length).toBe(
      Math.min(LOCAL_MIGRATIONS.length, INIT_TIMING_SLOWEST),
    );
    await f.close?.();
    info.mockRestore();
  });
});
