/**
 * Every release has its erase (serverless/oramahost/erasures.go).
 *
 * A file released — an attachment row recorded `unpinned_at`, a claim recorded
 * `released_min` — is the user's no longer, and is erased from the storage
 * network only because the commit that released it queued it. A writer that
 * releases and does not queue leaves the file stored for good while the person
 * believes it gone. This reads the server's code: each file that writes a
 * release also queues; and storage-erase is started both by the kick and by its
 * own cron.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SERVERLESS = join(ROOT, "serverless");

function goFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules" && name !== "migrate") out.push(...goFiles(p));
    } else if (name.endsWith(".go") && !name.endsWith("_test.go")) out.push(p);
  }
  return out;
}

// A statement that records a release.
const RELEASES = [
  /UPDATE file_claims SET released_min/,
  /UPDATE message_attachments\s+SET[^`]*unpinned_at\s*=/,
];
const QUEUES = /Queue(Erasures|MarkedRows|ReleasedClaims|Cleared|ClearedClaims)Op\(/;

describe("a release queues its erase", () => {
  const writers = goFiles(SERVERLESS).filter(f => RELEASES.some(r => r.test(readFileSync(f, "utf8"))));

  it("finds the writers it checks", () => {
    // MUTATION: the patterns drifting from the code — a check of nothing.
    expect(writers.length).toBeGreaterThanOrEqual(5);
  });

  it.each(goFiles(SERVERLESS).filter(f => RELEASES.some(r => r.test(readFileSync(f, "utf8")))))(
    "%s queues what it releases",
    file => {
      // MUTATION: a writer of a release with no queue beside it.
      expect(readFileSync(file, "utf8")).toMatch(QUEUES);
    },
  );
});

describe("storage-erase is started by the kick and by its cron", () => {
  it("has both triggers", () => {
    const triggers = JSON.parse(readFileSync(join(SERVERLESS, "triggers.json"), "utf8")) as Record<
      string,
      string[]
    >;
    // MUTATION: the kick's topic gone — every release waits for the minute;
    // the cron gone — a lost kick or a killed lane leaves files for good.
    expect(triggers["storage-erase"]).toEqual(
      expect.arrayContaining(["pubsub:storage:erase", "cron:* * * * *"]),
    );
  });
});

describe("only storage-erase imports the bulk delete", () => {
  // A host import is resolved when a module is loaded: a function that imports
  // one a gateway lacks fails every run. Only storage-erase is deployed when
  // every gateway has it, so no other function may reach it.
  it("no function but storage-erase calls DeleteStoredFiles", () => {
    const callers = goFiles(SERVERLESS)
      .filter(f => !f.includes(join("serverless", "oramahost")))
      .filter(f => /\bDeleteStoredFiles\(/.test(readFileSync(f, "utf8")))
      .map(f => f.slice(SERVERLESS.length + 1));
    // MUTATION: another function made to call it — deployed before the gateway
    // has the export, every one of its runs fails.
    expect(callers).toEqual([]);
    const lane = readFileSync(join(SERVERLESS, "oramahost", "erasures.go"), "utf8");
    expect(lane).toMatch(/\bDeleteStoredFiles\(/);
    // The import is linked through the lane: only storage-erase runs one.
    // MUTATION: another function made to run a lane.
    const lanes = goFiles(SERVERLESS)
      .filter(f => !f.includes(join("serverless", "oramahost")))
      .filter(f => /\bRunEraseLane\(/.test(readFileSync(f, "utf8")))
      .map(f => f.slice(SERVERLESS.length + 1));
    expect(lanes).toEqual([join("storage-erase", "function.go")]);
  });

  it("a lane runs as long as storage-erase's own timeout", () => {
    const yaml = readFileSync(join(SERVERLESS, "storage-erase", "function.yaml"), "utf8");
    const timeout = Number(/^timeout:\s*(\d+)\s*$/m.exec(yaml)?.[1]);
    const lane = readFileSync(join(SERVERLESS, "oramahost", "erasures.go"), "utf8");
    const cap = /const EraseRunCapMs = (\d+) \* 1000/.exec(lane)?.[1];
    // MUTATION: the timeout changed alone — a lease shorter than a call that
    // blocks to the run's end, or one that holds a slot past it.
    expect(timeout).toBeGreaterThan(0);
    expect(Number(cap)).toBe(timeout);
  });
});
