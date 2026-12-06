package expo.modules.anchatfcm

/**
 * Process-local bridge from [AnchatFcmService] to the app's JavaScript for a
 * token FCM replaced while the app runs. The listener is non-null exactly while
 * a JS listener of `onNewToken` exists (AnchatFcmModule), the invariant the other
 * buses of the push path keep.
 *
 * A token replaced while no JavaScript runs is not lost: nothing is stored here,
 * and the registration asks FCM for the current token at every start
 * (src/channels/play/push.ts).
 */
object FcmTokenBus {
  @Volatile
  var listener: ((token: String) -> Unit)? = null

  /** True when a live JS listener was handed the token. */
  fun dispatch(token: String): Boolean {
    val l = listener ?: return false
    l(token)
    return true
  }
}
