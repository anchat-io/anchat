package expo.modules.anchatnotify

import android.content.Context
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

    // The log tag's key lives while some account's directory does ([LogTag]): made with a
    // directory, destroyed with the last one. One lock over these handlers, so a write and an
    // erase or a sweep never interleave.
    AsyncFunction("write") { accountId: String, json: String ->
      synchronized(DIRECTORY_LOCK) {
        NotificationDirectoryStore.write(context, accountId, json)
        // The tag is a diagnostic: a key that could not be made never fails the directory's
        // write. Said by name, the exception's class only.
        try {
          LogTag.ensureKey(context)
        } catch (e: Exception) {
          Log.w(LOG_TAG_TAG, "log_tag.key_not_made: ${e.javaClass.simpleName}")
        }
      }
    }

    AsyncFunction("erase") { accountId: String ->
      synchronized(DIRECTORY_LOCK) {
        // The last account's directory takes the log tag's key with it, key first. A failure of
        // the key's erase is thrown once the directory's erase has run. When it cannot be told
        // whether this is the last one, the key stays: the launch sweep takes it when none is left.
        val last = try {
          NotificationDirectoryStore.holdsOnly(context, accountId)
        } catch (e: Exception) {
          false
        }
        var keyFailure: Exception? = null
        if (last) {
          try {
            LogTag.erase(context)
          } catch (e: Exception) {
            keyFailure = e
          }
        }
        NotificationDirectoryStore.erase(context, accountId)
        keyFailure?.let { throw it }
      }
    }

    // The launch sweep: every directory but [keepAccountId]'s goes (null: all). None left: no
    // account is signed in, and a log tag key that an erase cut short goes now.
    AsyncFunction("eraseExcept") { keepAccountId: String? ->
      synchronized(DIRECTORY_LOCK) {
        NotificationDirectoryStore.eraseExcept(context, keepAccountId)
        if (!NotificationDirectoryStore.any(context)) LogTag.erase(context)
      }
    }

    // Whether the phone holds [accountId]'s directory: an erase that left it is still owed.
    AsyncFunction("holds") { accountId: String ->
      synchronized(DIRECTORY_LOCK) { NotificationDirectoryStore.holds(context, accountId) }
    }

    AsyncFunction("eraseAll") {
      synchronized(DIRECTORY_LOCK) {
        LogTag.erase(context)
        NotificationDirectoryStore.eraseAll(context)
        PushTagStore.erase(context)
      }
    }

    // The phone's push tag table: replaced whole; the wake dispatch maps a deposit's `t`.
    AsyncFunction("writePushTags") { json: String ->
      PushTagStore.write(context, json)
    }

    // "Show in notifications": the phone's one setting, read natively by the composers. The
    // value as stored (null: never stored); JavaScript parses it (`parseNotificationShown`).
    Function("getStoredNotificationShown") { NotificationShown.stored(context) }
    Function("setNotificationShown") { value: String -> NotificationShown.write(context, value) }

    // The tag this phone writes `id` as in its logs ([LogTag]): "#" and 10 hex, or a fixed word
    // when there is none. Synchronous: a log line asks once per id. Never makes a key.
    Function("logTag") { id: String -> LogTag.of(context, id) }

    // The key-value database the phone store replaced ([RetiredKeyValueStore]): deleted once.
    AsyncFunction("eraseRetiredKeyValueStore") { RetiredKeyValueStore.erase(context) }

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

    // A debug build proves the ring seal and the log tag on this phone at once ([DebugChecks],
    // the debug source set); a release build compiles an empty one.
    OnCreate { DebugChecks.atModuleStart() }
  }

  private fun b64(text: String): ByteArray = try {
    Base64.decode(text, Base64.NO_WRAP)
  } catch (e: IllegalArgumentException) {
    throw RingSeal.Failure.BadEnvelope("an argument is not base64")
  }

  // Internal, not private: the debug source set's checks ([DebugChecks]) log under these tags.
  internal companion object {
    const val RING_TAG = "AnchatRing"
    const val LOG_TAG_TAG = "AnchatLogTag"

    /** One lock for the directory handlers of every instance (a reload makes a new module). */
    val DIRECTORY_LOCK = Any()
  }
}
