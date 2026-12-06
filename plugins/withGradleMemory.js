/**
 * The Gradle daemon's memory for the Android build.
 *
 * `expo prebuild` writes `org.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m` into
 * android/gradle.properties. A release build runs Android lint (`lintVitalAnalyzeRelease`)
 * over every native module, and with that heap the lint of react-native-keyboard-controller
 * died with an OutOfMemoryError while loading classes (metaspace): the release APK
 * did not build. With `-Xmx8g -XX:MaxMetaspaceSize=3g` the same build passed (5m35s). A
 * debug build does not run that lint, which is why only release builds met it.
 *
 * The figures are what was measured to pass, not a guess: raise them only with a measurement.
 * Native directories are regenerated on every prebuild, so the value lives here.
 */
const { withGradleProperties } = require("expo/config-plugins");

const JVM_ARGS_KEY = "org.gradle.jvmargs";
const JVM_ARGS =
  "-Xmx8g -XX:MaxMetaspaceSize=3g -XX:+HeapDumpOnOutOfMemoryError -Dfile.encoding=UTF-8";

/** gradle.properties (expo's item list) with the build's JVM arguments set once. Pure. */
function gradleMemoryFor(items) {
  const without = items.filter(item => !(item.type === "property" && item.key === JVM_ARGS_KEY));
  return [...without, { type: "property", key: JVM_ARGS_KEY, value: JVM_ARGS }];
}

module.exports = function withGradleMemory(config) {
  return withGradleProperties(config, cfg => {
    cfg.modResults = gradleMemoryFor(cfg.modResults);
    return cfg;
  });
};
module.exports.gradleMemoryFor = gradleMemoryFor;
module.exports.JVM_ARGS = JVM_ARGS;
