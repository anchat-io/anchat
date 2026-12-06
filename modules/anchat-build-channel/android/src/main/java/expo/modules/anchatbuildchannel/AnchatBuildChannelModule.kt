package expo.modules.anchatbuildchannel

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The distribution channel this build was prebuilt for: the manifest meta-data
 * `io.anchat.channel` that plugins/withChannel.js writes. The JS side compares it
 * with the channel of the bundle Metro serves and refuses to run on a mismatch
 * (src/infrastructure/buildChannel). Null when the entry is absent: a project
 * prebuilt before channels existed, which the JS side refuses by name too.
 */
class AnchatBuildChannelModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AnchatBuildChannel")

    Function("channel") {
      val pm = context.packageManager
      val info =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          pm.getApplicationInfo(
            context.packageName,
            PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
          )
        } else {
          @Suppress("DEPRECATION")
          pm.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
        }
      info.metaData?.getString(META_KEY)
    }
  }

  private companion object {
    const val META_KEY = "io.anchat.channel"
  }
}
