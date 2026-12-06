/**
 * orama-cli — the one way a script runs the Orama CLI.
 *
 * Every CLI call exchanges the admin key in ORAMA_TOKEN for a session on the
 * gateway, and the gateway allows a handful of exchanges a minute: past them it
 * answers "too many authentication attempts — wait a minute and try again". A
 * deploy makes hundreds of calls (a recheck of the target and a deploy for
 * each function), so a script meets that answer as a matter of course. It is
 * the gateway saying when to come back, as a Retry-After does: the call is
 * made again after the minute it asks for, a bounded number of times, and
 * said each time. Every other failure is thrown as it came, at once.
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const LIMITED = /too many authentication attempts/i;
const WAIT_MS = 61_000;
const ATTEMPTS = 10;

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const execFileAsync = promisify(execFile);

const limited = err =>
  LIMITED.test(`${err?.stderr ?? ""}${err?.stdout ?? ""}${err?.message ?? ""}`);

const said = (args, attempt) =>
  console.error(
    `[orama] the gateway asks to wait a minute (orama ${args.slice(0, 3).join(" ")}, attempt ${attempt}/${ATTEMPTS}) — waiting`,
  );

/**
 * `orama <args>`, synchronously; stdout as a string. `input` goes to stdin;
 * `echo` writes stdout through once the call succeeds. stderr is captured, and
 * written through when the call fails for good.
 */
export function oramaSync(args, { cwd, input, echo = false, maxBuffer } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const out = execFileSync("orama", args, {
        cwd,
        encoding: "utf8",
        input,
        maxBuffer,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      if (echo) process.stdout.write(out);
      return out;
    } catch (err) {
      if (!limited(err) || attempt >= ATTEMPTS) {
        if (err?.stderr) process.stderr.write(String(err.stderr));
        throw err;
      }
      said(args, attempt);
      sleepSync(WAIT_MS);
    }
  }
}

/** `orama <args>`, asynchronously; stdout as a string. Same rule as oramaSync. */
export async function oramaAsync(args, { cwd, maxBuffer } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { stdout } = await execFileAsync("orama", args, { cwd, maxBuffer, encoding: "utf8" });
      return stdout;
    } catch (err) {
      if (!limited(err) || attempt >= ATTEMPTS) throw err;
      said(args, attempt);
      await new Promise(r => setTimeout(r, WAIT_MS));
    }
  }
}
