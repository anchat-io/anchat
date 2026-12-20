package expo.modules.anchatntfy

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * The link target: the only activity with the VIEW intent filters of the app's
 * scheme and of its https link host (plugins/withLinkTrampoline.js).
 *
 * A filter on MainActivity let an app that opens a link without FLAG_ACTIVITY_NEW_TASK
 * (a camera reading a QR code) start MainActivity inside ITS task: a second
 * MainActivity, two React roots, two sync engines on one database, and a link the
 * router could not place. This activity has no UI. It puts the link in
 * [PendingLink] (memory only) and brings the one MainActivity forward in the app's own
 * task with the plain launcher intent ([AppLaunch.mainActivityIntent]): nothing of the
 * caller's intent is copied, no data, no extras, no flags, no URI grants, so a link
 * never becomes MainActivity's own intent and cannot be delivered again.
 *
 * Theme.NoDisplay (manifest) requires finish() before onResume: done in onCreate.
 */
class LinkReceiveActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    try {
      val link = if (intent?.action == Intent.ACTION_VIEW) intent?.dataString else null
      if (link != null && link.length <= MAX_LINK_CHARS) PendingLink.offer(link)
      AppLaunch.mainActivityIntent(this)?.let { startActivity(it) }
      if (link != null) PendingLink.announce()
    } finally {
      finish()
    }
  }

  private companion object {
    // Longer than any link the app makes (a friend code is the longest, well under this).
    const val MAX_LINK_CHARS = 4096
  }
}
