/**
 * The waiting deposits' retry pass judges each row through this account's relations (the
 * sender's roster, the opener), and those are built only once this device's identity exists.
 * A pass asked for before then (the timer, a key landing, the pipeline's wake) has nothing to
 * judge with: it does nothing, instead of failing every row with "SenderRosters is not wired"
 * and sending it to its backoff. The serving run's own pass, after the build, is the first.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) =>
  readFileSync(join(__dirname, "..", "..", rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("the waiting deposits' retry waits for the relations", () => {
  it("a pass before the relations are built does nothing", () => {
    const wiring = read("src/infrastructure/delivery/wireDelivery.ts");
    // MUTATION: the check dropped — every waiting row fails "not wired" at launch.
    expect(wiring).toMatch(
      /const retryWaiting = tracked\(async \(\): Promise<void> => \{\s*if \(!input\.relationsBuilt\(\)\) return;\s*await input\.told\.before\(\);/,
    );
  });

  it("the composition root says the relations are built only once they are", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    // MUTATION: `() => true` — the check passes before the build.
    expect(root).toMatch(
      /wireDelivery\(\{[\s\S]*?told: openedTeller,\s*relationsBuilt: \(\) => accountRelations !== null,/,
    );
  });

  it("the serving run, after the build, runs a pass", () => {
    const wiring = read("src/infrastructure/delivery/wireDelivery.ts");
    expect(wiring).toMatch(
      /await puller\.pull\("register"\);\s*\} finally \{\s*input\.firstPullEnded\?\.\(\);\s*\}\s*await retryWaiting\(\);/,
    );
    const root = read("src/infrastructure/CompositionRoot.ts");
    expect(root).toMatch(
      /await buildRelations\(\);[\s\S]{0,600}?await serveInOrder\(\{\s*records: accountRecords,\s*delivery,/,
    );
  });
});
