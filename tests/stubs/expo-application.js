/**
 * expo-application, as a build of this repository reports itself: the native
 * module cannot load under Node. The values are app.config.js's — version
 * 0.1.0, BUILD_NUMBER 1 — so a spec judging the build sees the one the
 * binary would carry. A spec that needs another build mocks this module.
 */
module.exports = {
  __esModule: true,
  nativeApplicationVersion: "0.1.0",
  nativeBuildVersion: "1",
  applicationId: "com.example.anchat.dev",
};
