package expo.modules.anchatntfy

import android.content.Context
import android.content.Intent

/**
 * Single source of truth for bringing the app's ONE MainActivity to the front
 * from a notification or trampoline activity.
 *
 * The flags `NEW_TASK | CLEAR_TOP | SINGLE_TOP`, combined with MainActivity's
 * `launchMode=singleTop`, deliver `onNewIntent` to the LIVE MainActivity instance
 * (clearing anything above it) instead of spawning a SECOND MainActivity in a
 * separate task. A second instance means two React roots → the "multiple
 * NavigationContainers" error → the JS tree re-bootstraps (createLocalFirstInfra
 * + re-auth) mid-call/session and breaks the in-flight call. This is a
 * single-Activity expo-router app, so CLEAR_TOP never discards real navigation
 * (the React Navigation stack lives inside MainActivity).
 *
 * EVERY site that launches the app from a notification MUST go through here so the
 * flag set cannot drift (a missing CLEAR_TOP at any one site reintroduces the
 * duplicate-root bug). launchMode stays `singleTop` (expo-image-picker requires
 * it — see plugins/withAndroidLaunchMode.js); this is purely the runtime flags.
 */
object AppLaunch {
  /**
   * The launcher intent for MainActivity with the single-instance reuse flags.
   * Returns null only if the package has no launcher activity (never, in practice).
   */
  fun mainActivityIntent(ctx: Context): Intent? =
    ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)?.apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_CLEAR_TOP or
          Intent.FLAG_ACTIVITY_SINGLE_TOP,
      )
    }

  /**
   * [mainActivityIntent] for an incoming call's surface, carrying the launch's [nonce] (minted by
   * [CallLaunch.begin]) so MainActivity is granted the keyguard before it resumes
   * ([KeyguardCallGrant]). Only the call trampoline asks for it. No nonce (a launch that began
   * nothing): the plain intent, which grants nothing.
   */
  fun callSurfaceIntent(ctx: Context, nonce: String?): Intent? =
    mainActivityIntent(ctx)?.apply {
      if (nonce != null) putExtra(KeyguardCallGrant.EXTRA_NONCE, nonce)
    }

  /**
   * [shared] (an ACTION_SEND / ACTION_SEND_MULTIPLE another app made) as an
   * intent for MainActivity in the app's own task: action, type, extras and
   * ClipData are copied, the target is the launcher activity, the flags are the
   * single-instance ones, and FLAG_GRANT_READ_URI_PERMISSION carries the sender's
   * content:// grants over to MainActivity. Throws if the package has no launcher
   * activity: the app cannot exist without one, so this is a broken build, said.
   */
  fun forwardedShare(ctx: Context, shared: Intent): Intent {
    val launch = checkNotNull(mainActivityIntent(ctx)) {
      "${ctx.packageName} has no launcher activity to forward a share to"
    }
    return Intent(shared).apply {
      component = launch.component
      // REPLACED, never added to: the copy carries the sharer's own launch flags,
      // and a chooser sends MULTIPLE_TASK | NEW_DOCUMENT (Gallery:
      // flg=0x3c880001), which made the system start MainActivity in a NEW task of
      // ours — a second instance again. Only the reuse flags and the read grant.
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or
        Intent.FLAG_ACTIVITY_CLEAR_TOP or
        Intent.FLAG_ACTIVITY_SINGLE_TOP or
        Intent.FLAG_GRANT_READ_URI_PERMISSION
    }
  }
}
