/**
 * plugins/withReproducibleBuild.js: the release APK/AAB carries
 * no git commit (AGP vcsInfo), written once however many times prebuild runs, and
 * the plugin is registered in app.config.js.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require("../../plugins/withReproducibleBuild");

const ROOT = join(__dirname, "..", "..");
const GRADLE = 'android {\n    namespace "com.example.anchat"\n}\n';

describe("withReproducibleBuild", () => {
  it("turns vcsInfo off for the release build type", () => {
    const out = plugin.appBuildGradleFor(GRADLE);
    expect(out.startsWith(GRADLE)).toBe(true);
    expect(out).toMatch(/\n\s+buildTypes \{\n\s+release \{\n\s+vcsInfo \{\n\s+include = false\n/);
  });

  it("maps the project root and the home directory out of the app's native libraries", () => {
    const out = plugin.appBuildGradleFor(GRADLE);
    // MUTATION: no prefix map — libappmodules.so and the codegen libraries carry the build
    // machine's home directory, and its user name (every 106 APK and AAB).
    expect(out).toContain('"-ffile-prefix-map=${rootDir.parentFile.absolutePath}=."');
    expect(out).toContain(`"-ffile-prefix-map=\${System.getProperty('user.home')}=~"`);
    // MUTATION: the root map before the home map — debug info takes the last match, and the
    // root is inside the home, so the home path (the user's name) stays in the libraries.
    expect(out.indexOf("user.home")).toBeLessThan(out.indexOf("rootDir.parentFile"));
    expect(out).toMatch(/cFlags\(\*anchatPrefixMaps\)\s*cppFlags\(\*anchatPrefixMaps\)/);
  });

  it("writes the block once, however often prebuild runs", () => {
    const once = plugin.appBuildGradleFor(GRADLE);
    expect(plugin.appBuildGradleFor(once)).toBe(once);
    expect(once.split(plugin.REPRO_GRADLE_BEGIN)).toHaveLength(2);
  });

  it("refuses a half block", () => {
    expect(() => plugin.appBuildGradleFor(`${GRADLE}${plugin.REPRO_GRADLE_BEGIN}\n`)).toThrow(
      /no end marker/,
    );
  });

  it("is registered in app.config.js", () => {
    expect(readFileSync(join(ROOT, "app.config.js"), "utf8")).toContain(
      '"./plugins/withReproducibleBuild"',
    );
  });
});
