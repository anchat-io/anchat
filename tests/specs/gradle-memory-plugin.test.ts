/**
 * plugins/withGradleMemory.js: the release build's Android lint ran out
 * of memory with prebuild's default Gradle heap; the plugin sets the measured JVM arguments
 * once, replacing prebuild's, and is registered in app.config.js.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require("../../plugins/withGradleMemory");

const ROOT = join(__dirname, "..", "..");
const PREBUILD = [
  { type: "comment", value: "Project-wide Gradle settings." },
  { type: "property", key: "org.gradle.jvmargs", value: "-Xmx2048m -XX:MaxMetaspaceSize=512m" },
  { type: "property", key: "android.useAndroidX", value: "true" },
];

describe("withGradleMemory", () => {
  it("replaces prebuild's JVM arguments with the measured ones", () => {
    const out = plugin.gradleMemoryFor(PREBUILD);
    const args = out.filter(
      (i: { type: string; key?: string }) =>
        i.type === "property" && i.key === "org.gradle.jvmargs",
    );
    // MUTATION: appended beside prebuild's line — Gradle reads the first, the 2 GB one.
    expect(args).toHaveLength(1);
    expect(args[0].value).toBe(plugin.JVM_ARGS);
    expect(plugin.JVM_ARGS).toContain("-Xmx8g");
    expect(plugin.JVM_ARGS).toContain("-XX:MaxMetaspaceSize=3g");
    // Everything else prebuild wrote is kept.
    expect(out).toContainEqual({ type: "property", key: "android.useAndroidX", value: "true" });
  });

  it("is the same however often prebuild runs", () => {
    const once = plugin.gradleMemoryFor(PREBUILD);
    expect(plugin.gradleMemoryFor(once)).toEqual(once);
  });

  it("is registered in app.config.js", () => {
    // MUTATION: the plugin unregistered — the next release build dies in lint again.
    expect(readFileSync(join(ROOT, "app.config.js"), "utf8")).toContain(
      '"./plugins/withGradleMemory"',
    );
  });
});
