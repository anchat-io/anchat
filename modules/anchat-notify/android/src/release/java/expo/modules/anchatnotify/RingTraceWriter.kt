package expo.modules.anchatnotify

import android.content.Context

/**
 * The ring trace's writer in a release build: none. The debug source set holds the real one
 * ([RingTrace]); a release build keeps no file of the times of its rings.
 */
internal object RingTraceWriter {
  @Suppress("UNUSED_PARAMETER")
  fun append(ctx: Context, outcome: String, reason: String?) = Unit
}
