/**
 * deploy-run — the deploy of AnChat's functions to a namespace, with every
 * contact with the world handed in:
 * scripts/deploy-all-functions.mjs is the wiring, this is what it does, so the
 * order, the waves and the exit codes are tested without a namespace
 * (tests/specs/deploy-run.test.ts).
 *
 * io = {
 *   build(dir, args)              → runs `tinygo <args>` in `dir`, rejects on failure
 *   session()                     → a session of the namespace at the network gateway
 *   read(url, token)              → the parsed JSON of a GET
 *   call(method, url, token, body) → the parsed JSON of any other request
 *   upload(url, token, form)      → the parsed JSON of a multipart deploy
 *   appliedMigrations()           → every migration the target's database
 *                                   recorded (migrate status `applied_all`)
 * }
 *
 * The target is checked once, before this runs (orama-target requireTarget),
 * and never again: nothing here asks the CLI where to go. The network gateway
 * was fixed at that check and every request carries a session the gateway
 * issued for the named namespace (gateway-read sessionOf refuses another), so
 * another session's `orama network use` cannot redirect the run.
 *
 * Exit 2: refused before anything was sent (arguments, manifests, a yaml, the
 * namespace unreadable). Exit 1: a function failed (built, sent or its
 * triggers), each named. 0: the namespace runs every build.
 */

const { createHash } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const lib = require("./deploy-guard-lib.cjs");
const { Refusal, parseArgs, prepare } = require("./deploy-plan.cjs");
const fdl = require("./function-deploy-lib.cjs");
const triggersLib = require("./triggers-lib.cjs");
const { schemaRefusal } = require("./schema-floor.cjs");

/** Builds at a time: TinyGo is one core per build. */
const BUILD_POOL = 4;
/** Deploys at a time: each one waits on the gateway pinning its WASM. */
const DEPLOY_POOL = 4;
/** A session lives 15 minutes at the gateway; a write must not start on one
 *  about to lapse, so past 12 the next write trades the key again — 3 minutes
 *  is more than a deploy's deadline plus its trigger restore. */
const RETRADE_AFTER_MS = 12 * 60_000;
/** How much of a failure is kept for the summary. */
const KEPT_LINES = 4;

const lastLines = e =>
  String(e.stderr || e.stdout || e.message || "")
    .trim()
    .split("\n")
    .slice(-KEPT_LINES)
    .join("\n");

/** Run `fn` over `items`, at most `size` at a time. */
async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (queue.length > 0) await fn(queue.shift());
    }),
  );
}

/** Build `name` (or take the build there with --no-build) and check it. */
async function plan(ctx, name) {
  const dir = join(ctx.serverless, name);
  const wasm = join(dir, "function.wasm");
  const config = ctx.configs[name];
  if (!ctx.args.noBuild) await ctx.io.build(dir, fdl.tinygoArgs(config));
  else if (!existsSync(wasm)) throw new Error("--no-build set but function.wasm is missing");
  const bytes = readFileSync(wasm);
  const bad = fdl.wasmProblem(bytes) ?? (config.wsPersistent ? fdl.reactorProblem(bytes) : null);
  if (bad) throw new Error(bad);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The session to use now: traded on first use, and again once it is
 *  RETRADE_AFTER_MS old. One trade at a time: concurrent callers share it. A
 *  refusal (a 401 included) is an error, never a reason to trade again. */
function sessionKeeper(io, now) {
  let current = null;
  return () => {
    if (current === null || now() - current.at >= RETRADE_AFTER_MS) {
      current = { at: now(), token: io.session() };
    }
    return current.token;
  };
}

/** Why each built function is sent (null: it runs this build already), from ONE
 *  read of every version row the namespace holds. */
async function reasons(ctx) {
  const answer = await ctx.io.read(`${ctx.gateway}/v1/functions?all=true`, await ctx.bearer());
  const { deployed } = lib.parseFunctionRows(answer, ctx.namespace);
  for (const [name, p] of ctx.planned) {
    if (p.error) continue;
    p.reason = ctx.args.all
      ? "--all"
      : lib.deployReason({
          sha256: p.sha256,
          config: ctx.repo[name],
          deployed: deployed[name] ?? null,
        });
  }
}

/** Hold `name`'s triggers to the manifest now (only a function the manifest
 *  lists; deleting an unlisted one is triggers-apply's). One that cannot be
 *  held is a failure of the run, never a line to skim past. */
async function restore(ctx, name, lines) {
  if (!(name in ctx.manifest)) return;
  try {
    const { added, removed } = await triggersLib.restoreFunctionTriggers({
      name,
      manifest: ctx.manifest,
      io: ctx.triggerIo,
    });
    if (added.length + removed.length === 0) {
      lines.push("    triggers: as triggers.json says");
      return;
    }
    lines.push(
      `    triggers: restored — ${[...added.map(k => `+${k}`), ...removed.map(k => `-${k}`)].join(", ")}`,
    );
    ctx.restored.push(name);
  } catch (e) {
    lines.push("    triggers: ✗ NOT RESTORED");
    ctx.results.failed.push({ name, msg: `triggers: ${lastLines(e)}` });
  }
}

/** Send `name`'s build; the answer must name it, or the deploy failed. */
async function send(ctx, name, built) {
  const answer = await ctx.io.upload(`${ctx.gateway}/v1/functions`, await ctx.bearer(), {
    fields: fdl.formFields(ctx.configs[name]),
    file: { field: "wasm", name: "function.wasm", bytes: built.bytes },
  });
  const problem = fdl.answerProblem(answer, name, built.sha256);
  if (problem) throw new Error(problem);
}

/** One function: sent when it changed, its triggers held after; one block of lines. */
async function deployOne(ctx, name) {
  const p = ctx.planned.get(name);
  const lines = [`[${name}] ${ctx.configs[name].wsPersistent ? "(c-shared) " : ""}`];
  if (p.error) {
    lines[0] += "✗ BUILD FAILED";
    ctx.results.failed.push({ name, msg: p.error });
  } else if (p.reason === null) {
    lines[0] += "= runs this build already";
    ctx.results.unchanged.push(name);
    await restore(ctx, name, lines);
  } else {
    let sent = false;
    try {
      await send(ctx, name, p);
      lines[0] += `${p.reason} — deployed ✓`;
      ctx.results.ok.push(name);
      sent = true;
    } catch (e) {
      lines[0] += `${p.reason} — ✗ FAILED`;
      ctx.results.failed.push({ name, msg: lastLines(e) });
    }
    // A deploy that failed is not followed by a restore — whether it landed is
    // not known (a 504 is a flake of the deploy path); the re-run finds it
    // running this build and holds its triggers then.
    if (sent) await restore(ctx, name, lines);
  }
  ctx.say(lines.join("\n"));
}

/** The summary, and the exit code. */
function summary(ctx) {
  const { results, say, names, target } = ctx;
  say("\n───────────────────────────────────────────");
  say(
    `Deployed: ${results.ok.length}, already running this build: ${results.unchanged.length}, of ${names.length}`,
  );
  if (results.failed.length > 0) {
    say(`FAILED:      ${results.failed.length}`);
    for (const f of results.failed) say(`\n  ✗ ${f.name}\n    ${f.msg.replace(/\n/g, "\n    ")}`);
    say("\nRe-run the failed set with: --only " + results.failed.map(f => f.name).join(","));
    return 1;
  }
  const held = Object.keys(ctx.manifest).filter(n => names.includes(n)).length;
  say(
    `The namespace runs every build, and the triggers of the ${held} function(s) in triggers.json are held` +
      (ctx.restored.length > 0 ? ` (restored for ${ctx.restored.join(", ")})` : "") +
      `. Next: deploy-guard --network ${target.network} --namespace ${target.namespace} --builds` +
      " (and triggers-apply, for a trigger nobody listed).",
  );
  return 0;
}

/** Build every function, BUILD_POOL at a time; a failure is kept, not thrown. */
async function buildAll(ctx) {
  ctx.say(
    `${ctx.args.noBuild ? "Checking the builds of" : "Building"} ${ctx.names.length} (${BUILD_POOL} at a time)…`,
  );
  await pool(ctx.names, BUILD_POOL, async name => {
    try {
      ctx.planned.set(name, await plan(ctx, name));
    } catch (e) {
      ctx.planned.set(name, { error: lastLines(e) });
    }
  });
}

/** The context of one run: what was prepared, the io, the session, the results. */
function contextOf({ prepared, args, target, root, io, say, now }) {
  const ctx = { ...prepared, args, target, io, say, now, namespace: target.namespace };
  Object.assign(ctx, {
    serverless: join(root, "serverless"),
    gateway: target.networkGateway,
    bearer: sessionKeeper(io, now),
    planned: new Map(),
    restored: [],
    results: { ok: [], unchanged: [], failed: [] },
  });
  ctx.triggerIo = triggersLib.gatewayTriggers({
    gateway: ctx.gateway,
    bearer: ctx.bearer,
    read: io.read,
    call: io.call,
  });
  return ctx;
}

/** Build, read what runs once, deploy in two waves; the exit code. */
async function deployAll(ctx, deployPool) {
  if (ctx.args.dryRun) {
    ctx.say("DRY RUN — no build/deploy will be executed.\n");
    for (const name of lib.deployOrder(ctx.names, ctx.configs)) ctx.say(`[${name}] skip (dry-run)`);
    ctx.results.ok.push(...ctx.names);
    return summary(ctx);
  }
  await buildAll(ctx);
  // Traded after the builds, so the session's 15 minutes go to the deploys.
  if ([...ctx.planned.values()].some(p => !p.error)) {
    try {
      await reasons(ctx);
    } catch (err) {
      throw new Refusal(`ERROR: could not read what ${ctx.namespace} runs: ${err.message}`);
    }
  }
  // The parents settle before any handler is sent: Orama refuses a deploy whose
  // parent (the router) is not yet a function of the namespace.
  for (const wave of fdl.deployWaves(ctx.names, ctx.configs)) {
    await pool(wave, deployPool, name => deployOne(ctx, name));
  }
  return summary(ctx);
}

/** Refuses (a Refusal, exit 2) while the target's database is short of a
 *  server migration of this tree that is not held for after the functions. A
 *  status that could not be read is refused too: a deploy never goes out on a
 *  schema nobody saw. */
async function holdToSchema({ root, args, target, io, say }) {
  let applied;
  try {
    applied = await io.appliedMigrations();
  } catch (err) {
    throw new Refusal(
      `ERROR: could not read the migrations ${target.namespace} has applied: ${err.message}`,
    );
  }
  const refusal = schemaRefusal({ root, applied, hold: args.hold });
  if (refusal) throw new Refusal(`ERROR: ${refusal} — refusing`);
  say(
    `Schema:      every server migration applied${args.hold.length ? ` but the held ${args.hold.map(n => String(n).padStart(4, "0")).join(", ")}` : ""}`,
  );
}

/**
 * The run: `target` is the checked target ({ network, namespace,
 * networkGateway }); `say` and `warn` are stdout and stderr; `now` the clock.
 */
async function runDeploy({ args, target, root, io, say, warn, now, deployPool = DEPLOY_POOL }) {
  const start = now();
  try {
    const prepared = prepare({ root, args, target, say });
    // The functions name this tree's schema: none goes out onto a database that
    // has not applied it (schema-floor.cjs). Asked before anything is built, a
    // dry run included, so its plan says the deploy would be refused. Never for
    // migrate itself: it is how the database gets there.
    if (!args.migrate) await holdToSchema({ root, args, target, io, say });
    const ctx = contextOf({ prepared, args, target, root, io, say, now });
    say(`Target:      ${target.network}/${target.namespace}`);
    say(`Functions:   ${prepared.names.length}${args.only ? " (filtered by --only)" : ""}`);
    const reactor = prepared.names.filter(n => prepared.configs[n].wsPersistent);
    say(`reactor mode, checked: ${reactor.join(", ") || "none"}`);
    const exit = await deployAll(ctx, deployPool);
    say(`Wall time:   ${((now() - start) / 1000).toFixed(1)} s`);
    return exit;
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    warn(err.message);
    return 2;
  }
}

module.exports = { parseArgs, runDeploy, Refusal, BUILD_POOL, DEPLOY_POOL, RETRADE_AFTER_MS };
