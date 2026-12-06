/**
 * The device's relations are built when the device is admitted,
 * after the screens can already be mounted. An effect that read
 * `infra.relations` at mount threw RelationsNotWiredError and the app opened to
 * an error screen (`usePresenceOfVisibleChats`). An effect
 * that starts work on the relations waits for them; a user's tap (accept, block,
 * compose) still reads them directly and fails loudly, as event handlers do.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const EFFECTS = [
  ["src/presentation/hooks/usePresenceOfVisibleChats.ts", "watchListRows"],
  ["src/presentation/hooks/useChatPresence.ts", "watchOpenChat"],
] as const;

describe("an effect that starts work on the relations waits for them", () => {
  it.each(EFFECTS)("%s", (file, call) => {
    const src = read(file);
    const wait = src.indexOf("whenRelationsWired()");
    const use = src.indexOf(`relations.presence.${call}(`);
    // MUTATION: the call made at mount, before the wait — RelationsNotWiredError
    // out of the effect, and the app opens to an error screen.
    expect(wait).toBeGreaterThan(-1);
    expect(use).toBeGreaterThan(wait);
    expect(src).toMatch(/if \(!wired \|\| disposed\) return;/);
  });

  it("the infra says when they are built", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    expect(root).toMatch(/whenRelationsWired: \(\) => Promise<boolean>;/);
    expect(root).toMatch(
      /get relations\(\): RelationsRuntime \{\s*return relationsOf\(\);\s*\},\s*whenRelationsWired,/,
    );
  });
});
