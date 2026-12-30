package expo.modules.anchatnotify

import android.util.Log

/**
 * What a debug build proves on the phone at module start, in the debug source set: the ring seal
 * ([RingSealSelfTest], javax.crypto opens and re-seals the vectors' case 0) and the log tag
 * ([LogTagSelfTest]). A release build's [DebugChecks] is empty.
 */
internal object DebugChecks {
  fun atModuleStart() {
    when (val outcome = RingSealSelfTest.run()) {
      is RingSealSelfTest.Outcome.Passed -> Log.i(AnchatNotifyModule.RING_TAG, "ring.selftest_ok")
      is RingSealSelfTest.Outcome.Failed ->
        Log.e(AnchatNotifyModule.RING_TAG, "ring.selftest_failed step=${outcome.step}")
    }
    if (LogTagSelfTest.run()) {
      Log.i(AnchatNotifyModule.LOG_TAG_TAG, "log_tag.selftest_ok")
    } else {
      Log.e(AnchatNotifyModule.LOG_TAG_TAG, "log_tag.selftest_failed")
    }
  }
}
