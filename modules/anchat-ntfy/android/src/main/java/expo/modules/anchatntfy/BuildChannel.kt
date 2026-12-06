package expo.modules.anchatntfy

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/**
 * The distribution channel this build was prebuilt for: the manifest meta-data
 * `io.anchat.channel` that plugins/withChannel.js writes (`play` or `direct` on
 * Android). Push follows it: the APK (`direct`)
 * holds its own ntfy subscription, the Google Play build is woken by FCM and
 * must never run one: a second transport would deliver every wake twice, and the
 * `specialUse` foreground service and the battery exemption it needs are not the
 * Play build's to declare.
 *
 * Read from the manifest, the fact the build was made with, never probed at run
 * time ("is FCM there?"). An entry that is absent or unknown is neither channel:
 * the callers refuse by name rather than guess one.
 */
object BuildChannel {
  private const val META_KEY = "io.anchat.channel"
  const val DIRECT = "direct"

  @Volatile private var cached: String? = null

  /** The channel written in the manifest, or "" when there is none. */
  fun of(ctx: Context): String {
    cached?.let { return it }
    val pm = ctx.packageManager
    val info =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getApplicationInfo(
          ctx.packageName,
          PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
        )
      } else {
        @Suppress("DEPRECATION")
        pm.getApplicationInfo(ctx.packageName, PackageManager.GET_META_DATA)
      }
    val channel = info.metaData?.getString(META_KEY) ?: ""
    cached = channel
    return channel
  }

  /** Whether this build's push transport is the ntfy subscription (the APK alone). */
  fun holdsNtfySubscription(ctx: Context): Boolean = of(ctx) == DIRECT
}
