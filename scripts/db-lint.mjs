#!/usr/bin/env node
/**
 * db-lint — schema-vs-repo drift detector
 *
 * Loads the LOCAL schema (db/migrations/*.sql targeting `local` — the one
 * the repositories run against on a device) into an in-memory SQLite, then:
 *   1. Extracts SQL string literals from src/data/repositories/*.ts
 *   2. Runs prepare() against the schema — any "no such column" /
 *      "no such table" is a hard failure
 *   3. Parses TS row interfaces and cross-checks every field exists as a
 *      column in the corresponding table
 *
 * Exit code 0 = clean, 1 = drift detected.
 *
 * Run: `pnpm db:lint`. Wire to CI + husky pre-commit (on changes to
 * db/migrations/** or src/data/repositories/**).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");
const MIGRATIONS_DIR = join(REPO_ROOT, "db", "migrations");
const META_DIR = join(MIGRATIONS_DIR, "_meta");
const REPOS_DIR = join(REPO_ROOT, "src", "data", "repositories");

// -----------------------------------------------------------------------------
// Row-interface → table-name mapping. Most are snake_case+plural of the
// PascalCase interface (minus "Row" suffix), but a few don't follow the
// rule — list those explicitly.
// -----------------------------------------------------------------------------
const INTERFACE_TO_TABLE = {
  // Conversations + participants
  ConversationRow: "conversations",
  SystemNoticeRow: "system_notices",
  AccountSuspensionRow: "account_suspension",
  ParticipantRow: "conversation_participants",
  RoomRow: "group_rooms",
  // Private groups on the delivery plane (0213)
  GroupLinkV4Row: "group_links_v4",
  GroupLinkWaitingRow: "group_links_waiting",
  // The newest tier certificate held per account (0213)
  TierCertRow: "tier_certs",

  // Spaces (0088)
  SpaceRow: "spaces",
  SpaceParticipantRow: "space_participants",
  SpaceMuteRow: "space_mutes",

  // Group calls (0195)
  GroupCallPartyRow: "group_call_parties",
  SpaceVideoMuteRow: "space_video_mutes",

  // Messages
  MessageRow: "messages",
  // What the device holds of each conversation, as ranges (0176).
  MessageRangeRow: "message_ranges",
  ReceiptRow: "message_receipts",
  ReactionRow: "message_reactions",
  AttachmentRow: "message_attachments",

  // A group's ban list (0188)
  GroupBanRow: "group_bans",

  // Mute / Pin
  //
  // TWO repositories declare an interface called `PinRow`, for two different
  // tables: pinning a CONVERSATION in the chat list (conversation_pins, 0001)
  // and pinning a MESSAGE inside a chat (message_pins, 0022). The
  // interface name alone therefore cannot key this map — a `File.ts:Interface`
  // entry takes precedence over the bare name for exactly that case.
  MuteRow: "conversation_mutes",
  PinRow: "conversation_pins",
  "MessagePinRepository.ts:PinRow": "message_pins",

  // Blocks (migration 0098): each kind's instances, and their ends.
  UserBlockRow: "user_blocks",
  GroupBlockRow: "group_blocks",
  CallBlockRow: "call_blocks",
  BlockTombstoneRow: "block_tombstones",

  // Appearance
  ConversationBackgroundRow: "conversation_backgrounds",
  ConversationPrivacyExceptionRow: "conversation_privacy_exceptions",
  ConversationFolderRow: "conversation_folders",
  ConversationFolderItemRow: "conversation_folder_items",

  // Users + identity
  UserRow: "users",
  UserSettingsRow: "user_settings",
  WalletRow: "wallets",
  UserDeviceRow: "user_devices",

  // Protocol. Local-only: the private halves of the prekeys
  // whose public halves live server-side in migration 0029.
  DevicePrekeySecretRow: "device_prekey_secrets",
  RatchetSessionRow: "ratchet_sessions",
  SenderKeyRow: "sender_keys",
  ArchiveKeyRow: "archive_keys",
  ArchiveKeyBindingRow: "archive_key_binding",
  PeerAccountIdentityRow: "peer_account_identities",
  PeerRosterRow: "peer_rosters",
  GroupStateLinkRow: "group_state_links",
  PeerVerificationRow: "peer_verifications",
  OwnRosterSeenRow: "own_roster_seen",
  OwnDeviceAdmissionRow: "own_device_admission",
  AccountJoinRequestRow: "account_join_requests",
  AccountRecoveryStateRow: "account_recovery_state",
  OwnDeviceCredentialRow: "own_device_credential",
  OwnDeviceListedRow: "own_device_listed",
  SenderKeyRecipientRow: "sender_key_recipients",
  // Retry records (0117)
  GroupMessageKeyRow: "group_message_keys",
  // The one-shot keys an author handed for messages behind its chain (local 0298).
  OneShotKeyRow: "group_message_one_shot_keys",
  // A projection of `messages`: the columns reopening a stored row writes back.
  UnopenedMessageRow: "messages",

  // Subscriptions + calls
  SubscriptionRow: "subscriptions",
  // The development build's test tier (migration 0311)
  TierOverrideRow: "tier_overrides",
  CallHistoryRow: "call_history",

  // The delivery plane and the account records (local migration 0207)
  AccountRecordRow: "account_records_local",
  DepositJobRow: "deposit_jobs",
  DepositWaitingRow: "deposits_waiting",
  MailboxStateRow: "mailbox_state",
  // A ring the headless pull kept for the app (local migration 0252)
  HeldCallRingRow: "call_rings_held",
};

// -----------------------------------------------------------------------------
// Migration loading + DB setup
// -----------------------------------------------------------------------------
const FILE_VERSION_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/i;

function splitStatements(sql) {
  // Naive SQL splitter — sufficient for the migration files (no procedures,
  // no string literals containing semicolons in this codebase). After
  // splitting, strip leading comment lines and surrounding whitespace, then
  // skip blocks that contain no executable SQL.
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map(s => {
      const stripped = s
        .split("\n")
        .filter(line => !/^\s*--/.test(line))
        .join("\n")
        .trim();
      return stripped;
    })
    .filter(s => s.length > 0);
}

const TARGET_RE = /--\s*@target:\s*([^\n\r]+)/i;

// Same rule as db-codegen: no directive means both.
function targetsOf(sql) {
  const match = TARGET_RE.exec(sql);
  if (!match) return new Set(["server", "local"]);
  return new Set(
    match[1]
      .split(",")
      .map(t => t.trim().toLowerCase())
      .filter(Boolean),
  );
}

// The repositories run on the DEVICE, against the schema the local runner
// builds — so that is the schema they are checked against: only migrations
// that target `local`. Applying every file into one database checked them
// against a union no runner ever builds, and broke outright the first time a
// device was given a column the server already had (0070, `join_seq`).
function loadAndApplyMigrations(db) {
  // Apply schema_migrations meta first (the runner expects this table).
  const metaSql = readFileSync(join(META_DIR, "schema_migrations.sql"), "utf8");
  for (const stmt of splitStatements(metaSql)) {
    db.exec(stmt);
  }

  const files = readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith(".sql"))
    .sort();

  for (const filename of files) {
    const match = FILE_VERSION_RE.exec(filename);
    if (!match) {
      throw new Error(`Migration filename does not match NNNN_name.sql: ${filename}`);
    }
    const sql = readFileSync(join(MIGRATIONS_DIR, filename), "utf8");
    if (!targetsOf(sql).has("local")) continue;
    for (const stmt of splitStatements(sql)) {
      try {
        db.exec(stmt);
      } catch (err) {
        throw new Error(`Migration ${filename} failed on stmt:\n${stmt}\n\n${err.message}`);
      }
    }
  }
}

function listTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map(r => r.name);
}

function tableColumns(db, table) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map(c => c.name);
}

// -----------------------------------------------------------------------------
// Repo file parsing
// -----------------------------------------------------------------------------
function listRepoFiles() {
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith(".ts")) files.push(full);
    }
  }
  walk(REPOS_DIR);
  return files;
}

/**
 * Extract SQL string literals from a TS file. We look for backtick template
 * literals whose body, after a leading newline + whitespace, starts with
 * INSERT / UPDATE / SELECT / DELETE / CREATE.
 *
 * Template interpolations `${...}` are replaced with `?` so the resulting
 * string can be PREPARE-ed. This will produce a few false positives where
 * the interpolation is a column/table name, but most SQL in repos uses
 * `${}` only for parameter substitution.
 */
/**
 * Blank out whole-line `//` comments and block comments, keeping every newline
 * so reported line numbers stay accurate.
 *
 * Without this the SQL scanner reads backticks out of PROSE. A comment in
 * a repository explaining why a query needs a JOIN contained the
 * words `SELECT *` in backticks, and that was being extracted and PREPARE-ed
 * as if it were a statement — reported forever as "no tables specified". The
 * linter had found its own documentation.
 *
 * Only comments occupying an entire line are stripped, never a trailing `//`,
 * so a `//` inside a string literal (a URL, a path) cannot be mistaken for the
 * start of a comment and truncate real SQL.
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "))
    .replace(/^([ \t]*)\/\/[^\n]*/gm, (m, indent) => indent + " ".repeat(m.length - indent.length));
}

function extractSqlStatements(rawSource) {
  const source = stripComments(rawSource);
  const stmts = [];
  // Match backtick template literals.
  const re = /`([\s\S]*?)`/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const body = m[1];
    if (!/^[\s\r\n]*(INSERT|UPDATE|SELECT|DELETE)\b/i.test(body)) continue;
    const sql = body.replace(/\$\{[^}]*\}/g, "?");
    const offset = m.index;
    // Compute 1-based line number of the backtick.
    const line = source.slice(0, offset).split("\n").length;
    stmts.push({ sql: sql.trim(), line });
  }
  return stmts;
}

/**
 * Extract `export interface XxxRow { ... }` blocks and return field names.
 * Comment lines (starting with //) and field modifiers (?, readonly) are
 * stripped. Field types are ignored — we only care about names for
 * cross-checking.
 */
function extractRowInterfaces(source) {
  const interfaces = [];
  const re = /export\s+interface\s+(\w+Row|GroupKey|GroupKeyShare)\s*\{([\s\S]*?)\n\}/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const name = m[1];
    const body = m[2];
    const fields = [];
    for (const rawLine of body.split("\n")) {
      const line = rawLine.replace(/\/\/.*$/, "").trim();
      if (!line) continue;
      // Field line shape: `field_name?: type;` or `readonly field_name: type;`
      const fieldMatch = /^(?:readonly\s+)?([a-z_][a-z0-9_]*)\??\s*:/i.exec(line);
      if (fieldMatch) fields.push(fieldMatch[1]);
    }
    interfaces.push({ name, fields });
  }
  return interfaces;
}

// -----------------------------------------------------------------------------
// Linting
// -----------------------------------------------------------------------------
function lintFile(db, filePath, tableSet) {
  const rel = filePath.slice(REPO_ROOT.length + 1);
  const source = readFileSync(filePath, "utf8");
  const findings = [];

  // SQL prepare check. Skip statements where `?` appears in column-list
  // position (dynamic SET / column list built from JS) — those can't be
  // PREPARE-ed without expansion and produce false-positive syntax errors.
  const stmts = extractSqlStatements(source);
  for (const { sql, line } of stmts) {
    if (
      /\bSET\s+\?/i.test(sql) ||
      /\(\s*[a-z_]\w*\s*,\s*\?\s*,/i.test(sql) ||
      /,\s*\?\s*\)/.test(sql)
    ) {
      continue; // dynamic SQL — out of scope for static lint
    }
    try {
      db.prepare(sql);
    } catch (err) {
      findings.push({
        kind: "sql",
        file: rel,
        line,
        message: err.message,
        sample: sql.replace(/\s+/g, " ").slice(0, 120),
      });
    }
  }

  // Interface field check
  const interfaces = extractRowInterfaces(source);
  const basename = rel.split("/").pop();
  for (const { name, fields } of interfaces) {
    // File-qualified entry first — see the PinRow note in INTERFACE_TO_TABLE.
    const table = INTERFACE_TO_TABLE[`${basename}:${name}`] ?? INTERFACE_TO_TABLE[name];
    if (!table) {
      findings.push({
        kind: "mapping",
        file: rel,
        message: `interface ${name} has no entry in INTERFACE_TO_TABLE — add a mapping in scripts/db-lint.mjs`,
      });
      continue;
    }
    if (!tableSet.has(table)) {
      findings.push({
        kind: "mapping",
        file: rel,
        message: `interface ${name} maps to table "${table}" which does not exist in canonical schema`,
      });
      continue;
    }
    const cols = new Set(tableColumns(db, table));
    for (const field of fields) {
      if (!cols.has(field)) {
        findings.push({
          kind: "interface",
          file: rel,
          message: `${name}.${field} → no such column in table ${table}`,
        });
      }
    }
  }

  return findings;
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------
function main() {
  const db = new DatabaseSync(":memory:");
  loadAndApplyMigrations(db);

  const tables = listTables(db);
  const tableSet = new Set(tables);

  const repoFiles = listRepoFiles();

  const allFindings = [];
  for (const file of repoFiles) {
    allFindings.push(...lintFile(db, file, tableSet));
  }

  if (allFindings.length === 0) {
    console.log(
      `[db-lint] OK — checked ${repoFiles.length} repo file(s) against ${tables.length} table(s). No drift.`,
    );
    process.exit(0);
  }

  // Group findings by file
  const byFile = new Map();
  for (const f of allFindings) {
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }

  console.log(`[db-lint] ${allFindings.length} drift finding(s) across ${byFile.size} file(s):\n`);
  for (const [file, findings] of byFile) {
    console.log(`  ${file}`);
    for (const f of findings) {
      const loc = f.line ? `:${f.line}` : "";
      if (f.kind === "sql") {
        console.log(`    [SQL]   ${loc} ${f.message}`);
        if (f.sample) console.log(`            stmt: ${f.sample}`);
      } else if (f.kind === "interface") {
        console.log(`    [TYPE]  ${f.message}`);
      } else if (f.kind === "mapping") {
        console.log(`    [MAP]   ${f.message}`);
      }
    }
    console.log("");
  }

  console.log(`[db-lint] FAIL — ${allFindings.length} drift finding(s).`);
  process.exit(1);
}

main();
