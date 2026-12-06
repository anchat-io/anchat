package expo.modules.anchatprivatekeyboard

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle

/**
 * A copied message, marked sensitive.
 *
 * The extra is ClipDescription.EXTRA_IS_SENSITIVE (API 33+), written by its
 * value so the same code runs on every API level: Android 13+ keeps a sensitive
 * clip out of the clipboard preview and asks keyboards not to keep it in their
 * history; an older Android ignores an extra it does not know.
 *
 * Android has no expiry for a clip: a copied message stays until something else
 * is copied; the recovery words are taken back by the JS side after 60 s
 * (src/shared/secretClipboard.ts).
 */
internal object SensitiveClipboard {
  private const val EXTRA_IS_SENSITIVE = "android.content.extra.IS_SENSITIVE"

  /** Must run on the main thread (ClipboardManager). */
  fun setSensitiveString(context: Context, text: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      ?: throw IllegalStateException("ClipboardManager is not available")
    val clip = ClipData.newPlainText("", text)
    clip.description.extras = PersistableBundle().apply {
      putBoolean(EXTRA_IS_SENSITIVE, true)
    }
    clipboard.setPrimaryClip(clip)
  }
}
