/**
 * The CI states the Node heap of its memory-hungry steps, never leaves it to the machine or
 * to a script's own default. Node sizes its default heap from the memory it sees, so the same
 * commit can pass on a 16 GB runner and die on a 6 GiB one at ~1.1 GB ("JavaScript heap out
 * of memory", exit 134). tsc peaks at ~1.6 GB on this repo and a
 * channel export at ~2.6 GB, whose script defaults to 8 GiB, more than the runner holds. Each
 * step asks for 3 GB.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CI = readFileSync(join(__dirname, "../../.github/workflows/ci.yml"), "utf8");

/** The text of one step: from its `- name:` line to the next step or job. */
function step(name: string): string {
  const start = CI.indexOf(`- name: ${name}\n`);
  expect(start).toBeGreaterThan(-1);
  const rest = CI.slice(start + 1);
  const end = rest.search(/\n\s+- name: |\n {2}[a-z-]+:\n/);
  return end === -1 ? rest : rest.slice(0, end);
}

describe("CI Node heap", () => {
  it.each([
    "TypeScript (app)",
    "TypeScript (tests)",
    "Channel check (payments and push per channel)",
  ])("%s states its heap", name => {
    // MUTATION: the env removed, and the step's heap is the runner's default again.
    expect(step(name)).toMatch(/\n\s+NODE_OPTIONS: --max-old-space-size=3072\n/);
  });

  it("the channel export states its worker count", () => {
    // MUTATION: the count removed, and every Metro worker takes the step's heap on as many
    // cores as the runner shows.
    expect(step("Channel check (payments and push per channel)")).toMatch(
      /\n\s+CHANNEL_CHECK_MAX_WORKERS: "2"\n/,
    );
    const script = readFileSync(join(__dirname, "../../scripts/channel-check.mjs"), "utf8");
    expect(script).toContain('["--max-workers", process.env.CHANNEL_CHECK_MAX_WORKERS]');
  });
});
