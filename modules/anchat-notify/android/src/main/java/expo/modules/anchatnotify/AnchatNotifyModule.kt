package expo.modules.anchatnotify

import android.content.Context
import android.content.pm.ApplicationInfo
import android.util.Base64
import android.util.Log
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * AnchatNotify — the JS side of the notification directory. JS
 * writes the account's names; the push composers read them natively through
 * [NotificationDirectoryStore], so there is no `read` here: the names never
 * travel back into JS.
 */
class AnchatNotifyModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AnchatNotify")

    AsyncFunction("write") { accountId: String, json: String ->
      NotificationDirectoryStore.write(context, accountId, json)
    }

    AsyncFunction("erase") { accountId: String ->
      NotificationDirectoryStore.erase(context, accountId)
    }

    AsyncFunction("eraseAll") {
      NotificationDirectoryStore.eraseAll(context)
      PushTagStore.erase(context)
    }

    // The newest position of the account's own feed this phone told a
    // notification of (null: none recorded), and its advance (never back). Erased with the
    // account's directory.
    AsyncFunction("feedToldThrough") { accountId: String ->
      NotificationDirectoryStore.feedToldThrough(context, accountId)
    }
    AsyncFunction("advanceFeedToldThrough") { accountId: String, seq: Long ->
      NotificationDirectoryStore.advanceFeedToldThrough(context, accountId, seq)
    }

    // The phone's push tag table: replaced whole; the wake dispatch maps a deposit's `t`.
    AsyncFunction("writePushTags") { json: String ->
      PushTagStore.write(context, json)
    }

    // "Show in notifications": the phone's one setting, read natively by the composers. The
    // value as stored (null: never stored); JavaScript parses it (`parseNotificationShown`).
    Function("getStoredNotificationShown") { NotificationShown.stored(context) }
    Function("setNotificationShown") { value: String -> NotificationShown.write(context, value) }

    AsyncFunction("listAccounts") {
      NotificationDirectoryStore.listAccounts(context)
    }

    // What the last ring pushes came to ([RingTrace]): taken, the trace is emptied.
    AsyncFunction("takeRingOutcomes") {
      RingTrace.take(context)
    }

    // The ring seal's AEAD: the app seals and opens `r` with the same javax.crypto code the
    // wake dispatch opens it with ([RingSeal]). Standard base64 in and out.
    AsyncFunction("ringAeadSeal") { key: String, nonce: String, aad: String, plain: String ->
      Base64.encodeToString(
        RingSeal.aeadSeal(b64(key), b64(nonce), b64(aad), b64(plain)),
        Base64.NO_WRAP,
      )
    }

    AsyncFunction("ringAeadOpen") { key: String, nonce: String, aad: String, sealed: String ->
      RingSeal.aeadOpen(b64(key), b64(nonce), b64(aad), b64(sealed))
        ?.let { Base64.encodeToString(it, Base64.NO_WRAP) }
    }

    // A debuggable build proves the ring seal on this phone at once:
    // javax.crypto opens and re-seals the vectors' case 0. A release build does not run it.
    OnCreate {
      val info = appContext.reactContext?.applicationInfo
      if (info != null && (info.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
        when (val outcome = RingSealSelfTest.run()) {
          is RingSealSelfTest.Outcome.Passed -> Log.i(RING_TAG, "ring.selftest_ok")
          is RingSealSelfTest.Outcome.Failed -> Log.e(RING_TAG, "ring.selftest_failed step=${outcome.step}")
        }
        // And the log tag: this phone's HMAC gives the vectors' case 0.
        if (LogTag.selfTest()) Log.i(LOG_TAG_TAG, "log_tag.selftest_ok") else Log.e(LOG_TAG_TAG, "log_tag.selftest_failed")
      }
    }
  }

  private fun b64(text: String): ByteArray = try {
    Base64.decode(text, Base64.NO_WRAP)
  } catch (e: IllegalArgumentException) {
    throw RingSeal.Failure.BadEnvelope("an argument is not base64")
  }

  private companion object {
    const val RING_TAG = "AnchatRing"
    const val LOG_TAG_TAG = "AnchatLogTag"

    /** One lock for the directory handlers of every instance (a reload makes a new module). */
    val DIRECTORY_LOCK = Any()
  }
}
