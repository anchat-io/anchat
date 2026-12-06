/**
 * Names every test that passed only on a retry (JEST_RETRY_TIMES, tests/setup.ts), so a
 * flake is counted, not hidden in a green run. Jest 29's own summary says nothing about
 * retries. CI adds it with `--reporters=default --reporters=./helpers/retryReporter.cjs`.
 *
 * For each test that took more than one run: a `::warning` annotation (the file and the
 * test's full name), then a count line `retried tests: N` in the log, and the same list
 * in the job summary when the runner gives one ($GITHUB_STEP_SUMMARY). It changes no
 * result: a test that fails on its retry fails the run as before.
 */
const { appendFileSync } = require("node:fs");
const { relative } = require("node:path");

class RetryReporter {
  constructor(globalConfig) {
    this.rootDir = globalConfig.rootDir;
    this.retried = [];
  }

  onTestResult(_test, result) {
    for (const t of result.testResults) {
      if ((t.invocations ?? 1) > 1) {
        this.retried.push({
          file: relative(this.rootDir, result.testFilePath),
          name: t.fullName,
          runs: t.invocations,
          status: t.status,
        });
      }
    }
  }

  onRunComplete() {
    for (const r of this.retried) {
      process.stdout.write(`::warning file=tests/${r.file}::retried (${r.runs} runs, ${r.status}): ${r.name}\n`);
    }
    process.stdout.write(`retried tests: ${this.retried.length}\n`);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (!summary) return;
    const lines = [`### Jest: ${this.retried.length} retried test(s)`, ""];
    for (const r of this.retried) lines.push(`- \`tests/${r.file}\`: ${r.name} (${r.runs} runs, ${r.status})`);
    try {
      appendFileSync(summary, `${lines.join("\n")}\n`);
    } catch {
      // A summary the runner cannot take is no reason to fail the tests; the log has the list.
    }
  }
}

module.exports = RetryReporter;
