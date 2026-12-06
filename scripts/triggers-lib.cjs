/**
 * triggers-lib — writing a namespace's triggers from `serverless/triggers.json`,
 * for the two scripts that do it: scripts/triggers-apply.mjs (the whole
 * namespace, or `--only` some) and scripts/deploy-run.cjs (a function's own
 * triggers, right after it deploys).
 *
 * Why a function's triggers are restored beside its deploy and not in a pass
 * after all of them: a redeploy has been seen to leave the function without its
 * cron (every function redeployed, `fanout-sweep`'s per-minute
 * cron gone for thirty minutes until a separate pass ran), and with the pass
 * last, a run that died between the two left the namespace in that state with
 * nothing in its output to say so. Done beside the deploy, a function is without
 * its triggers for the length of its own deploy and no longer.
 *
 * Over the gateway's own routes (core trigger_handler.go), with one session, not
 * the CLI: every CLI process traded the admin key, and the gateway allows a
 * handful of trades a minute. The logic takes an async `io`
 * ({ list, add, remove }), so it is held by tests/specs/triggers-restore.test.ts
 * with a stub; `gatewayTriggers` is the io the scripts pass.
 */

const lib = require("./deploy-guard-lib.cjs");

/**
 * The body of `POST /v1/functions/{name}/triggers` for the trigger `key`
 * (`cron:<schedule>` / `pubsub:<topic>`): the gateway refuses one naming both,
 * and the schedule and the topic go whole (a topic holds ":", a schedule spaces).
 */
function addBody({ name, key }) {
  const at = key.indexOf(":");
  const [kind, what] = [key.slice(0, at), key.slice(at + 1)];
  if (at < 0 || (kind !== "cron" && kind !== "pubsub") || what === "") {
    throw new Error(`${name}: "${key}" is not cron:<schedule> or pubsub:<topic>`);
  }
  return kind === "cron" ? { cron_expression: what } : { topic: what };
}

/**
 * The io over a gateway: `bearer()` is the session to use NOW (a long run renews
 * it before it lapses), `read` / `call` gateway-read's. A listing that does not
 * parse throws: never read as "no triggers".
 */
function gatewayTriggers({ gateway, bearer, read, call }) {
  const route = name => `${gateway}/v1/functions/${encodeURIComponent(name)}/triggers`;
  return {
    list: async name => lib.parseTriggerRows(await read(route(name), await bearer())),
    add: async (name, body) => call("POST", route(name), await bearer(), body),
    remove: async (name, id) =>
      call("DELETE", `${route(name)}/${encodeURIComponent(id)}`, await bearer()),
  };
}

/**
 * Carry out a plan ({ add, remove } from deploy-guard-lib planTriggers). Deletes
 * first, so a replaced disabled trigger is gone before its twin is added. A
 * failed write throws an Error naming the step and what the gateway said —
 * never the end of a clean run.
 */
async function applyPlan({ add, remove }, io) {
  const step = async (what, write) => {
    try {
      await write();
    } catch (err) {
      throw new Error(`failed at ${what}: ${err.message}`);
    }
  };
  for (const r of remove) await step(`delete ${r.name} ${r.key}`, () => io.remove(r.name, r.id));
  for (const a of add) {
    const body = addBody(a);
    await step(`add ${a.name} ${a.key}`, () => io.add(a.name, body));
  }
}

/**
 * Hold `name`'s triggers to the manifest: read what it has, change what
 * differs, read again, and throw unless the second read is the manifest's. The
 * second read is the point of the call: an add the gateway accepted and the
 * namespace does not show is the same loss as the one this exists for.
 *
 * Returns { added, removed } (the plan's keys), both empty when nothing differed.
 */
async function restoreFunctionTriggers({ name, manifest, io }) {
  const plan = live =>
    lib.planTriggers({
      manifest: { [name]: manifest[name] ?? [] },
      deployed: [name],
      triggers: { [name]: live },
    });
  const first = plan(await io.list(name));
  if (first.add.length === 0 && first.remove.length === 0) return { added: [], removed: [] };
  await applyPlan(first, io);
  const left = lib.judgeTriggers(name, await io.list(name), manifest[name] ?? []);
  if (left.length > 0) {
    throw new Error(`still differs after the restore:\n    ${left.join("\n    ")}`);
  }
  return { added: first.add.map(a => a.key), removed: first.remove.map(r => r.key) };
}

module.exports = { addBody, gatewayTriggers, applyPlan, restoreFunctionTriggers };
