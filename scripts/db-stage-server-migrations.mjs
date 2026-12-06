#!/usr/bin/env node
/**
 * Copy `db/migrations/` into `serverless/migrate/migrations/` so the Go
 * compiler can `//go:embed` it. This must run before
 * the migrate build (`node scripts/db-migrate.mjs build`, in `pnpm db:build:server`).
 *
 * The destination is .gitignored — it's a build artifact, not source.
 */

import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const SRC = join(REPO_ROOT, "db", "migrations");
const DEST = join(REPO_ROOT, "serverless", "migrate", "migrations");

rmSync(DEST, { recursive: true, force: true });
mkdirSync(DEST, { recursive: true });
cpSync(SRC, DEST, { recursive: true });

console.log(`[db-stage] copied ${SRC} → ${DEST}`);
