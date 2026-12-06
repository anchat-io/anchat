package expo.modules.anchatfcm

import com.google.firebase.messaging.FirebaseMessaging
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * AnchatFcm — what the Google Play build's JavaScript needs of FCM
 * (src/channels/play/fcm.ts): the token this device registers with the gateway
 * (provider `fcm`), the event when FCM replaces it, and its deletion when the
 * device stops receiving. Receiving itself needs no JavaScript: [AnchatFcmService].
 *
 * Only the Play build links this module: it lives under modules-play/, which
 * autolinking searches only when plugins/withPushChannel.js writes it into
 * settings.gradle for the Play channel (default deny). Firebase is configured by the google-services Gradle
 * plugin from google-services.json (plugins/withPushChannel.js); a build without
 * it has no default FirebaseApp, and every call here says so by rejecting.
 */
class AnchatFcmModule : Module() {

  override fun definition() = ModuleDefinition {
    Name("AnchatFcm")

    Events(EVENT_NEW_TOKEN)

    // Non-null exactly while a JS listener exists (FcmTokenBus).
    OnStartObserving(EVENT_NEW_TOKEN) {
      FcmTokenBus.listener = { token ->
        this@AnchatFcmModule.sendEvent(EVENT_NEW_TOKEN, mapOf("token" to token))
      }
    }
    OnStopObserving(EVENT_NEW_TOKEN) {
      FcmTokenBus.listener = null
    }

    // The current registration token; FCM mints one when there is none.
    AsyncFunction("getToken") { promise: Promise ->
      val messaging = messagingOrReject(promise) ?: return@AsyncFunction
      messaging.token.addOnCompleteListener { task ->
        if (!task.isSuccessful) {
          val cause = task.exception
          promise.reject(CODE_TOKEN, "FCM gave no token: ${cause?.message ?: "unknown"}", cause)
          return@addOnCompleteListener
        }
        val token = task.result
        if (token.isNullOrEmpty()) {
          promise.reject(CODE_TOKEN, "FCM gave an empty token", null)
          return@addOnCompleteListener
        }
        promise.resolve(token)
      }
    }

    // The device stops receiving (logout, the device leaves push): FCM forgets
    // the token, so a message still addressed to it is not delivered. The next
    // getToken mints a new one.
    AsyncFunction("deleteToken") { promise: Promise ->
      val messaging = messagingOrReject(promise) ?: return@AsyncFunction
      messaging.deleteToken().addOnCompleteListener { task ->
        if (!task.isSuccessful) {
          val cause = task.exception
          promise.reject(CODE_DELETE, "FCM did not delete the token: ${cause?.message ?: "unknown"}", cause)
          return@addOnCompleteListener
        }
        promise.resolve(null)
      }
    }
  }

  private fun messagingOrReject(promise: Promise): FirebaseMessaging? =
    try {
      FirebaseMessaging.getInstance()
    } catch (e: IllegalStateException) {
      promise.reject(
        CODE_NOT_CONFIGURED,
        "Firebase is not configured in this build (no google-services.json was applied at prebuild): ${e.message}",
        e,
      )
      null
    }

  private companion object {
    const val EVENT_NEW_TOKEN = "onNewToken"
    const val CODE_TOKEN = "E_FCM_TOKEN"
    const val CODE_DELETE = "E_FCM_DELETE_TOKEN"
    const val CODE_NOT_CONFIGURED = "E_FCM_NOT_CONFIGURED"
  }
}
