// The app's entry point (package.json "main").
//
// The headless tasks are registered BEFORE the router's entry, which registers
// the root component: a task the native side starts with no activity (the ntfy
// service's wake for a low one-time prekey pool) finds its name already
// in AppRegistry the moment the bundle has loaded. Everything else is
// `expo-router/entry`, unchanged.
//
// The native crypto core loads before everything else: a build
// without it, or with a stale one, stops here with the reason, and a headless
// task never reaches a key with the core missing.
import "./src/data/crypto/core/boot";
// The phone store starts opening now, on native threads, while the rest of the bundle evaluates:
// the session's restore and a headless task's first read find it open or opening.
import "./src/infrastructure/phoneStore/warm";
import "./src/headless/registerHeadlessTasks";
// iOS: the silent-push task (badge.sync, the quiet deposit, prekeys_low), defined
// before the root for the same reason: iOS may launch the app for the push alone.
import "./src/headless/registerBackgroundNotificationTask";
import "expo-router/entry";
