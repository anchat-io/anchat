/**
 * Where a local database's initialization spends its time (instrumentation only; on real
 * phones a fresh account's init took 9.5 s on the Seeker, 7.4 s on the Pixel, 0.5 s on the
 * iPhone). One line, `db.init_timing`, from `LocalDb.initialize`:
 *
 *   - `open_key_ms`: the connection opened and keyed (`openKeyed`); null on a handle the
 *     account already had open (`handle_cached: true`), whose open ran before;
 *   - `pragmas_ms`: busy_timeout, the WAL switch and the connection PRAGMAs;
 *   - `claim_ms`: the takeover (the orphan-transaction check and the context mark);
 *   - `migrations_ms` / `migrations_run` / `migration_statements`: every migration applied now;
 *   - `slowest`: the 5 slowest, each `{ version, ms, statements }`;
 *   - `read_open_ms`: the read connection's open (null when there is none);
 *   - `total_ms`: the whole `initialize`.
 *
 * Absent is never zero: a phase that did not run here is null, not 0.
 */

export interface MigrationTiming {
  version: number;
  statements: number;
  ms: number;
}

export interface InitTimingInput {
  totalMs: number;
  handleCached: boolean;
  openKeyMs: number | null;
  pragmasMs: number | null;
  claimMs: number | null;
  migrations: readonly MigrationTiming[];
  readOpenMs: number | null;
}

export const INIT_TIMING_SLOWEST = 5;

export function initTimingFields(t: InitTimingInput): Record<string, unknown> {
  const slowest = [...t.migrations]
    .sort((a, b) => b.ms - a.ms || a.version - b.version)
    .slice(0, INIT_TIMING_SLOWEST)
    .map(m => ({ version: m.version, ms: m.ms, statements: m.statements }));
  return {
    total_ms: t.totalMs,
    handle_cached: t.handleCached,
    open_key_ms: t.openKeyMs,
    pragmas_ms: t.pragmasMs,
    claim_ms: t.claimMs,
    migrations_run: t.migrations.length,
    migrations_ms: t.migrations.reduce((n, m) => n + m.ms, 0),
    migration_statements: t.migrations.reduce((n, m) => n + m.statements, 0),
    slowest,
    read_open_ms: t.readOpenMs,
  };
}
