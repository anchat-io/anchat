/**
 * The Android release build leaves out what ties it to the repository it was built
 * from, so the published source rebuilds it byte for byte (docs/VERIFY_BUILD.md §8).
 *
 * AGP 8.3+ writes `META-INF/version-control-info.textproto` (the git commit of the
 * checkout) into every release APK and AAB. The public repository is a different
 * repository from the one we build in (open-sourced as one commit), so its commit
 * differs and the APK would differ by that file alone. `vcsInfo.include = false`
 * on the release build type turns it off (com.android.build.api.dsl.VcsInfo). The
 * source a release is built from is named by the release's signed REPRO-HASHES.txt.
 *
 *
 * The app's own native libraries (libappmodules.so and the libreact_codegen_*.so its CMake
 * builds) kept the build machine's paths (`__FILE__` of headers in the Gradle cache and of
 * node_modules sources): the user's home directory, and so the user's name, in every 106 APK
 * and AAB (release verification audit). `-ffile-prefix-map` rewrites the project root
 * to `.` and the home directory to `~` in what the compiler embeds, for C and C++ alike, in
 * the app module's CMake build (the libraries above; the prebuilt ones come built).
 * Appended to app/build.gradle as its own `android {}` block between markers
 * (Groovy merges it into the one extension), so a prebuild run twice writes it once.
 */
const { withAppBuildGradle } = require("expo/config-plugins");

const REPRO_GRADLE_BEGIN = "// ANCHAT-REPRODUCIBLE-BUILD-BEGIN";
const REPRO_GRADLE_END = "// ANCHAT-REPRODUCIBLE-BUILD-END";

function reproducibleBlock() {
  return [
    REPRO_GRADLE_BEGIN,
    "// plugins/withReproducibleBuild.js: no git commit in the release",
    "// APK/AAB (META-INF/version-control-info.textproto), so the public repository",
    "// rebuilds it byte for byte.",
    "android {",
    "    defaultConfig {",
    "        externalNativeBuild {",
    "            cmake {",
    "                // No build machine path in the app's native libraries.",
    "                // The home map first: debug info takes the last map that matches.",
    "                def anchatPrefixMaps = [\"-ffile-prefix-map=${System.getProperty('user.home')}=~\",",
    '                                        "-ffile-prefix-map=${rootDir.parentFile.absolutePath}=."]',
    "                cFlags(*anchatPrefixMaps)",
    "                cppFlags(*anchatPrefixMaps)",
    "            }",
    "        }",
    "    }",
    "    buildTypes {",
    "        release {",
    "            vcsInfo {",
    "                include = false",
    "            }",
    "        }",
    "    }",
    "}",
    REPRO_GRADLE_END,
  ].join("\n");
}

/** app/build.gradle with exactly one block: an earlier one is replaced. */
function appBuildGradleFor(contents) {
  const lines = contents.split("\n");
  const begin = lines.findIndex(line => line.trim() === REPRO_GRADLE_BEGIN);
  const end = lines.findIndex(line => line.trim() === REPRO_GRADLE_END);
  if (begin !== -1 && end === -1)
    throw new Error(
      `withReproducibleBuild: app/build.gradle has ${REPRO_GRADLE_BEGIN} but no end marker`,
    );
  const without =
    begin === -1
      ? contents
      : [...lines.slice(0, begin), ...lines.slice(end + 1)].join("\n").replace(/\n*$/, "\n");
  return `${without.replace(/\n*$/, "")}\n\n${reproducibleBlock()}\n`;
}

module.exports = function withReproducibleBuild(config) {
  return withAppBuildGradle(config, cfg => {
    if (cfg.modResults.language !== "groovy")
      throw new Error(
        `withReproducibleBuild: app/build.gradle is ${cfg.modResults.language}, the block is Groovy`,
      );
    cfg.modResults.contents = appBuildGradleFor(cfg.modResults.contents);
    return cfg;
  });
};
module.exports.appBuildGradleFor = appBuildGradleFor;
module.exports.REPRO_GRADLE_BEGIN = REPRO_GRADLE_BEGIN;
module.exports.REPRO_GRADLE_END = REPRO_GRADLE_END;
