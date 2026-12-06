// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — see plugins/withAndroidLaunchMode.js.
const { withPodfile, CodeGenerator } = require("expo/config-plugins");

/**
 * Expo config plugin: every pod is built for at least the app's own iOS
 * deployment target.
 *
 * WHY: CocoaPods gives each pod target the deployment target its podspec
 * names, and a few of our dependencies still name one below iOS 15 (RNSVG,
 * SDWebImage, RNCAsyncStorage). Xcode 27 (iOS 27.2 SDK) refuses to build a
 * target below 15, so `pod install` and prebuild succeed and the build then
 * fails. Raising the pods rather than patching the three podspecs keeps it
 * true for the next pod that names a low target.
 *
 * The floor is the one the Podfile's own `platform :ios` line declares, which
 * is `ios.deploymentTarget` from expo-build-properties (app.config.js): read
 * from the installer at pod-install time, never a second number here. Only a
 * target BELOW it is raised, and only where the pod's configuration sets a
 * value (an unset one inherits the project's, which CocoaPods already derives
 * from `platform`).
 *
 * Lives as a config plugin because ios/ is prebuild-managed (gitignored). The
 * step is inserted after `react_native_post_install(...)` inside the app
 * target's existing `post_install`, between generated-content markers, so a
 * second prebuild replaces it instead of adding another. If the Expo template's
 * shape ever changes, the anchor is not found and prebuild fails loudly.
 */
const TAG = "anchat-pods-deployment-target";

// The last argument of the template's react_native_post_install call; the `)`
// that closes it is the next line, so the step goes two lines below this one.
const ANCHOR = /:ccache_enabled => ccache_enabled\?\(podfile_properties\),/;

const STEP = `    # Xcode 27 refuses a pod target below iOS 15, and some podspecs
    # still name a lower one. Raise them to the app's own target (the Podfile's
    # \`platform\`, from expo-build-properties). plugins/withPodsDeploymentTarget.js
    app_target = installer.aggregate_targets.map { |t| Pod::Version.new(t.platform.deployment_target) }.max
    installer.pods_project.targets.each do |pod_target|
      pod_target.build_configurations.each do |build_config|
        current = build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        next if current.nil? || Pod::Version.new(current) >= app_target
        build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = app_target.to_s
      end
    end`;

module.exports = function withPodsDeploymentTarget(config) {
  return withPodfile(config, cfg => {
    cfg.modResults.contents = CodeGenerator.mergeContents({
      tag: TAG,
      src: cfg.modResults.contents,
      newSrc: STEP,
      anchor: ANCHOR,
      offset: 2,
      comment: "#",
    }).contents;
    return cfg;
  });
};
