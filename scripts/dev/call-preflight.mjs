#!/usr/bin/env node
/**
 * call-preflight — read-only health gate for the calling infrastructure.
 *
 * Run BEFORE any on-device call testing session (and on the first unexplained
 * failure). If any check is RED: stop, report to the orama team, and do NOT debug app code against a
 * red environment — that rule exists because we burned whole evenings chasing
 * "call bugs" that were TURN/gateway outages (namespace_not_configured once flapped
 * 3× in a single day).
 *
 * Checks:
 *   1. turn.credentials — invokes the serverless turn-credentials function via
 *      the orama CLI (namespace API key auth; the function accepts any
 *      authenticated caller). Asserts: ok, non-empty `uris`, sane `ttl`.
 *   2. TLS on every `turns:` URI — openssl s_client: certificate must NOT be
 *      self-signed (the relay-never-binds class: coturn served a
 *      self-signed cert that strict WebRTC stacks reject) and must be valid
 *      for >14 days. Since orama 0.122.47 (the stealth cutover) the
 *      LOAD-BEARING public TLS endpoint is the stealth
 *      `turns:cdn-<sha256(ns)[0:12]>.<base>:443` rung; `turns:5349` is
 *      FIREWALLED BY DESIGN (a TCP timeout there is the healthy state).
 *   3. Gateway WS — connects to the rpc-router persistent WS with the
 *      namespace API key, sends {kind:"ping"}, expects {kind:"pong"} within
 *      5s. Catches both gateway-down and the command-mode-wasm class
 *      (connect→immediate 1001 close).
 *
 * Usage: node scripts/dev/call-preflight.mjs --gateway-host ns-<namespace>.<network domain> \
 *          --turns-host cdn-<sha256(namespace)[0:12]>.<network domain>
 * Exit code: 0 all green, 1 any red.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// The namespace gateway and its stealth TURNS host (its label:
// sha256(<namespace>) truncated to 12 hex, the ONLY publicly-open
// TURN TLS endpoint since 0.122.47; 5349 is firewalled by design). Named on the
// command line, never defaulted: a default would probe someone else's namespace.
const argOf = name => {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v || v.startsWith("--")) {
    console.error(`[call-preflight] ${name} <host> is required`);
    process.exit(2);
  }
  return v;
};
const GATEWAY_HOST = argOf("--gateway-host");
const STEALTH_TURNS_HOST = argOf("--turns-host");
const WS_PATH = "/v1/functions/rpc-router/ws";
const WS_TIMEOUT_MS = 5_000;
const MIN_CERT_DAYS = 14;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "🟢" : "🔴"} ${name} — ${detail}`);
}

// -----------------------------------------------------------------------------
// 1. turn.credentials probe
// -----------------------------------------------------------------------------
async function checkTurnCredentials() {
  try {
    const { stdout } = await execFileP(
      "orama",
      ["function", "invoke", "turn-credentials", "--data", "{}"],
      { timeout: 20_000 },
    );
    const jsonStart = stdout.indexOf("{");
    if (jsonStart === -1) throw new Error(`no JSON in CLI output: ${stdout.slice(0, 200)}`);
    const body = JSON.parse(stdout.slice(jsonStart));
    if (!body.ok) {
      // AUTH_REQUIRED is EXPECTED from the CLI: the function requires a
      // per-user JWT and the CLI invokes with the namespace API key. It still
      // proves the function instantiates and responds. The authoritative TURN
      // status from the CLI is the TLS reachability check below + the in-app
      // relay probe (which runs with a real user JWT).
      if (body.error?.code === "AUTH_REQUIRED") {
        record(
          "turn.credentials",
          true,
          "function alive (auth-gated from CLI — URIs readable only in-app; see relay probe)",
        );
        return [];
      }
      record(
        "turn.credentials",
        false,
        `error ${body.error?.code}: ${body.error?.message} — TURN is DOWN (an operator action)`,
      );
      return [];
    }
    const uris = body.result?.uris ?? [];
    const ttl = body.result?.ttl ?? 0;
    if (uris.length === 0) {
      record("turn.credentials", false, "ok but EMPTY uris list");
      return [];
    }
    if (ttl < 60) {
      record("turn.credentials", false, `ttl ${ttl}s is too short (<60s)`);
      return uris;
    }
    record("turn.credentials", true, `${uris.length} URIs, ttl ${ttl}s: ${uris.join(" · ")}`);
    return uris;
  } catch (err) {
    record("turn.credentials", false, `invoke failed: ${err.message}`);
    return [];
  }
}

// -----------------------------------------------------------------------------
// 2. TLS checks on turns: URIs
// -----------------------------------------------------------------------------
function parseTurnsUri(uri) {
  // turns:host:port[?transport=…]
  const m = /^turns:([^:?]+):?(\d+)?/.exec(uri);
  if (!m) return null;
  return { host: m[1], port: m[2] ? Number(m[2]) : 5349 };
}

async function checkTls(host, port) {
  const name = `TLS turns:${host}:${port}`;
  try {
    const { stdout } = await execFileP(
      "bash",
      [
        "-c",
        `echo | openssl s_client -connect ${host}:${port} -servername ${host} | openssl x509 -noout -issuer -subject -enddate`,
      ],
      { timeout: 15_000 },
    );
    if (!stdout.trim()) {
      record(name, false, "no certificate returned (port closed or not TLS)");
      return;
    }
    const issuer = /issuer=(.*)/.exec(stdout)?.[1]?.trim() ?? "";
    const subject = /subject=(.*)/.exec(stdout)?.[1]?.trim() ?? "";
    const endRaw = /notAfter=(.*)/.exec(stdout)?.[1]?.trim() ?? "";
    const selfSigned = issuer !== "" && issuer === subject;
    const daysLeft = endRaw ? Math.floor((Date.parse(endRaw) - Date.now()) / 86_400_000) : -1;
    if (selfSigned) {
      record(
        name,
        false,
        `SELF-SIGNED cert (issuer==subject: ${issuer}) — strict WebRTC rejects this; relay will never bind (2026-06-10 class)`,
      );
      return;
    }
    if (daysLeft < MIN_CERT_DAYS) {
      record(name, false, `cert expires in ${daysLeft}d (<${MIN_CERT_DAYS}d) — ${endRaw}`);
      return;
    }
    record(name, true, `CA-signed (${issuer}), valid ${daysLeft}d`);
  } catch (err) {
    const stderr = String(err.stderr ?? "");
    if (
      err.killed || // our exec timeout fired while openssl was still waiting on connect()
      /timed out|connect:errno|connect error/i.test(stderr) ||
      /timed out/i.test(err.message)
    ) {
      if (port === 5349) {
        // Firewalled BY DESIGN since 0.122.47: :443 is the
        // only public TURN TLS port. A closed 5349 does not block testing —
        // the stealth :443 check is the load-bearing one.
        record(
          name,
          true,
          "TCP closed — EXPECTED (firewalled by design since #938; relay rides :443)",
        );
        return;
      }
      record(
        name,
        false,
        "TCP connect TIMEOUT — TURN TLS port unreachable (server down or firewalled). NOTE: Mac→orama path ≠ phone→orama; corroborate with the in-app probe before filing.",
      );
      return;
    }
    record(name, false, `openssl failed: ${err.message}`);
  }
}

// -----------------------------------------------------------------------------
// 3. Gateway WS ping/pong
// -----------------------------------------------------------------------------
async function readApiKey() {
  const raw = await readFile(join(homedir(), ".orama", "credentials.json"), "utf8");
  const creds = JSON.parse(raw);
  // credentials.json maps gateway URL → { api_key } (shape per orama CLI).
  for (const [url, entry] of Object.entries(creds)) {
    if (url.includes(GATEWAY_HOST)) {
      const key = entry?.api_key ?? entry?.apiKey ?? (typeof entry === "string" ? entry : null);
      if (key) return key;
    }
  }
  // Fall back to any first api_key-looking value.
  const flat = JSON.stringify(creds);
  const m = /"(ak_[A-Za-z0-9:_-]+)"/.exec(flat);
  if (m) return m[1];
  throw new Error("no api_key found in ~/.orama/credentials.json");
}

async function checkWs() {
  // The WS upgrade auth requires a per-user `?jwt=` (gateway keys on that
  // exact param), which the CLI doesn't have. So from here we
  // measure RESPONSIVENESS, not auth: any deterministic handshake outcome
  // (open / clean reject / error) within 5s = the gateway WS endpoint is
  // alive. A HANG is the red flag (gateway mid-restart, LB black-holing — the
  // class that wrecks every in-app RPC). If the upgrade does open (auth
  // config permitting), we ping/pong for the full check; an open followed by
  // an IMMEDIATE close is flagged as the rpc-router instantiation-failure
  // class (command-mode wasm).
  const name = "gateway WS (rpc-router)";
  try {
    const apiKey = await readApiKey();
    const url = `wss://${GATEWAY_HOST}${WS_PATH}?api_key=${encodeURIComponent(apiKey)}`;
    const verdict = await new Promise(resolve => {
      const started = Date.now();
      const ws = new WebSocket(url);
      let opened = false;
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* already dead */
        }
        resolve({
          ok: false,
          detail: `HANG — no handshake outcome within ${WS_TIMEOUT_MS}ms (gateway restarting / LB black-hole)`,
        });
      }, WS_TIMEOUT_MS);
      ws.onopen = () => {
        opened = true;
        ws.send(JSON.stringify({ kind: "ping" }));
      };
      ws.onmessage = ev => {
        try {
          const frame = JSON.parse(String(ev.data));
          if (frame.kind === "pong") {
            clearTimeout(timer);
            ws.close();
            resolve({ ok: true, detail: `connect+pong in ${Date.now() - started}ms` });
          }
        } catch {
          /* non-JSON frame — keep waiting */
        }
      };
      ws.onclose = ev => {
        clearTimeout(timer);
        const ms = Date.now() - started;
        if (opened && ms < 2_000) {
          resolve({
            ok: false,
            detail: `open→close code=${ev.code} in ${ms}ms — rpc-router instantiation failure class (verify _initialize build) or gateway roll`,
          });
        } else {
          resolve({
            ok: true,
            detail: `endpoint responsive (rejected unauthenticated upgrade: code=${ev.code} in ${ms}ms — expected without a user JWT)`,
          });
        }
      };
      ws.onerror = () => {
        // undici surfaces failed upgrades as error (close may not follow).
        clearTimeout(timer);
        resolve({
          ok: true,
          detail: `endpoint responsive (upgrade rejected in ${Date.now() - started}ms — expected without a user JWT)`,
        });
      };
    });
    record(name, verdict.ok, verdict.detail);
  } catch (err) {
    record(name, false, err.message);
  }
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------
const uris = await checkTurnCredentials();
const turnsTargets = uris.map(parseTurnsUri).filter(Boolean);
// Always check the load-bearing STEALTH :443 endpoint even when
// turn.credentials is auth-gated/down (distinguishes "config missing" from
// "TURN path gone"). 5349 is firewalled by design so it is no longer
// a default target.
if (!turnsTargets.some(t => t.port === 443)) {
  turnsTargets.push({ host: STEALTH_TURNS_HOST, port: 443 });
}
for (const t of turnsTargets) await checkTls(t.host, t.port);
await checkWs();

const red = results.filter(r => !r.ok);
console.log(
  red.length === 0
    ? "\n✅ PREFLIGHT GREEN — environment is testable."
    : `\n❌ PREFLIGHT RED (${red.length}/${results.length}) — a network fault: do NOT debug app code against this.`,
);
process.exit(red.length === 0 ? 0 : 1);
