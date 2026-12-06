/**
 * trial-lib — the judgement behind scripts/trial.mjs: which
 * command lines it accepts. Pure, so it is held by a spec
 * (tests/specs/trial-script.test.ts) without a gateway.
 */

// Every flag the script knows; anything else is a typo, never ignored.
const VALUED = ["--network", "--namespace", "--tier", "--days", "--per-device"];
const BARE = ["--off", "--dry-run", "--forget-devices"];
// The flags that change the offer. `--forget-devices` is a different decision
// (every phone that was given a trial can be given one again) and is not asked
// beside one of them.
const OFFER_FLAGS = ["--off", "--tier", "--days", "--per-device"];

/** Why this command line is refused, one sentence each; empty when it is not. */
function argumentProblems(argv) {
  const problems = [];
  for (let i = 0; i < argv.length; i++) {
    if (BARE.includes(argv[i])) continue;
    if (!VALUED.includes(argv[i])) {
      problems.push(`unknown argument ${argv[i]}`);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      problems.push(`${argv[i]} needs a value`);
      continue;
    }
    i++;
  }
  if (argv.includes("--forget-devices")) {
    for (const flag of OFFER_FLAGS) {
      if (argv.includes(flag)) problems.push(`--forget-devices is asked alone, not with ${flag}`);
    }
  }
  return problems;
}

module.exports = { argumentProblems };
