package expo.modules.anchatntfy

import android.app.Activity
import android.os.Bundle

/**
 * The share target: the only activity with the ACTION_SEND /
 * ACTION_SEND_MULTIPLE intent filters (plugins/withShareTrampoline.js).
 *
 * A filter on MainActivity let the system start it inside the SHARER's task, and
 * a share made while the app was running started a second MainActivity: two React
 * roots, two sync engines on one database. This activity has
 * no UI. It hands the share to MainActivity in the app's own task with the
 * single-instance flags ([AppLaunch.forwardedShare]): the running instance gets
 * `onNewIntent`, a cold start gets a fresh one, and expo-share-intent reads the
 * share from either (its lifecycle listener at launch, its `OnNewIntent` after).
 *
 * Theme.NoDisplay (manifest) requires finish() before onResume: done in onCreate.
 */
class ShareReceiveActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    try {
      startActivity(AppLaunch.forwardedShare(this, intent))
    } finally {
      finish()
    }
  }
}
