/**
 * The generated MainActivity forwards onUserLeaveHint to React only when
 * a React delegate exists. The plugin runs FOR REAL on a prebuild-shaped
 * MainActivity.kt; the crash itself (the dev launcher's delegate has no
 * ReactDelegate and React's onUserLeaveHint dereferences it) is a device test.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "..", "..");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withPlugins } = require(require.resolve("expo/config-plugins", { paths: [ROOT] }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withUserLeaveHintGuard = require(join(ROOT, "plugins", "withUserLeaveHintGuard.js"));

const MAIN_ACTIVITY = `class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
  }

  /**
   * Returns the name of the main component registered from JavaScript.
   */
  override fun getMainComponentName(): String = "main"
}
`;

async function run(contents: string, language = "kt") {
  jest.spyOn(console, "log").mockImplementation(() => {});
  const composed = withPlugins({ name: "x", slug: "x", _internal: { projectRoot: ROOT } }, [
    withUserLeaveHintGuard,
  ]);
  const out = await composed.mods.android.mainActivity({
    ...composed,
    modRequest: { projectRoot: ROOT, platformProjectRoot: "/unused", platform: "android" },
    modResults: { path: "MainActivity.kt", language, contents },
  });
  return out.modResults.contents as string;
}

afterEach(() => jest.restoreAllMocks());

describe("MainActivity.onUserLeaveHint guard", () => {
  it("overrides onUserLeaveHint, forwards to super only with a React delegate, and says so by name", async () => {
    const src = await run(MAIN_ACTIVITY);
    expect(src).toMatch(/override fun onUserLeaveHint\(\) \{\s+if \(reactDelegate == null\) \{/);
    expect(src).toContain("android.util.Log.i(");
    expect(src).toContain("onUserLeaveHint not forwarded: no React delegate");
    expect(src).toMatch(/return\s+\}\s+super\.onUserLeaveHint\(\)/);
    expect(src).toContain("AnChat leave-hint guard");
    // Before getMainComponentName, after onCreate: the class still parses in order.
    expect(src.indexOf("override fun onUserLeaveHint")).toBeLessThan(
      src.indexOf("override fun getMainComponentName"),
    );
  });

  it("a second run leaves one override", async () => {
    const once = await run(MAIN_ACTIVITY);
    const twice = await run(once);
    expect(twice.match(/override fun onUserLeaveHint/g)).toHaveLength(1);
  });

  it("refuses a MainActivity it cannot anchor in", async () => {
    await expect(run("class MainActivity {}\n")).rejects.toThrow(/anchor/);
    await expect(run(MAIN_ACTIVITY, "java")).rejects.toThrow(/Kotlin/);
  });

  it("is registered in app.config.js", () => {
    expect(readFileSync(join(ROOT, "app.config.js"), "utf8")).toContain(
      '"./plugins/withUserLeaveHintGuard"',
    );
  });
});
