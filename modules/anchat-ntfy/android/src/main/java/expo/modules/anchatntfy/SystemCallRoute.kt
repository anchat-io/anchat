package expo.modules.anchatntfy

import android.telecom.CallEndpoint

/**
 * Where a system-owned call's audio should go, and what to do when the system moves it.
 *
 * Pure policy: it takes the endpoint types the system reports and says which one to ask for
 * ([request]) and which settled route to show ([report]). [CallTelecom] turns a type into the
 * system's endpoint object and runs every call to it on its own thread.
 *
 * `wanted` is the loudspeaker or "private": the best endpoint that is not the loudspeaker
 * (Bluetooth, then a wired headset, then the earpiece) — what today's audio does when the
 * speaker is turned off.
 *
 * Right after the call is added, and again when it becomes active, some systems move a voice
 * call to the loudspeaker on their own (they read the call as a video call for a moment). Inside
 * that settle window an endpoint we did not ask for and do not want is put back at once, a few
 * times at most, and never shown, so the speaker button does not flicker. Outside it, a change we
 * did not ask for is the user's or the system's (a car's screen, a headset plugged in): it
 * becomes what is wanted. One exception: a headset that goes away while a private route is
 * wanted and leaves the call on the loudspeaker is moved to the best private endpoint, as
 * today's audio does.
 */
internal class SystemCallRoute(
  speaker: Boolean,
  private val now: () -> Long,
  private val request: (type: Int) -> Unit,
  private val report: (type: Int) -> Unit,
) {
  private var wantSpeaker = speaker
  private var available: List<Int> = emptyList()
  private var current: Int? = null
  private var asked: Int? = null
  private var settleUntil = 0L
  private var corrections = 0
  private var reported: Int? = null

  /** The call was added, or became active: the settle window opens and the wanted route is asked for. */
  fun settle() {
    settleUntil = now() + SETTLE_WINDOW_MS
    corrections = 0
    apply()
  }

  /** The user's choice from the app's speaker button. */
  fun want(speaker: Boolean) {
    wantSpeaker = speaker
    // Nothing to ask: the button is told the route the call has, even if it was told so before
    // (the app flipped its button on the press).
    if (!apply() && asked == null) current?.let { show(it, force = true) }
  }

  fun onAvailable(types: List<Int>) {
    val first = available.isEmpty()
    available = types
    if (first) apply()
  }

  fun onEndpoint(type: Int) {
    val previous = current
    current = type
    if (asked == type) {
      asked = null
      show(type)
      return
    }
    if (available.isEmpty() && !fitsWanted(type) && now() < settleUntil) {
      // The endpoints are not known yet: nothing can be asked for, and this one is the system's
      // own pick, not a choice. It is neither adopted nor shown; their list applies the wanted one.
      return
    }
    if (!fitsWanted(type) && now() < settleUntil && corrections < MAX_CORRECTIONS) {
      corrections++
      if (apply()) return
    }
    if (!wantSpeaker && type == CallEndpoint.TYPE_SPEAKER && previous != null &&
      previous != CallEndpoint.TYPE_SPEAKER && previous !in available
    ) {
      // The private endpoint the call was on went away and the system chose the loudspeaker.
      if (apply()) return
    }
    if (asked == null) {
      wantSpeaker = type == CallEndpoint.TYPE_SPEAKER
      show(type)
    }
  }

  /** A request the system refused: the route the call really has is shown. */
  fun onRefused(type: Int) {
    if (asked == type) asked = null
    // Shown even when it was shown before: the app's button flipped on the press.
    current?.let { show(it, force = true) }
  }

  /** Whether a request went out. */
  private fun apply(): Boolean {
    val target = target() ?: return false
    if (target == current || target == asked) return false
    asked = target
    request(target)
    return true
  }

  private fun target(): Int? =
    if (wantSpeaker && CallEndpoint.TYPE_SPEAKER in available) {
      CallEndpoint.TYPE_SPEAKER
    } else {
      PRIVATE_ORDER.firstOrNull { it in available }
    }

  private fun fitsWanted(type: Int): Boolean = wantSpeaker == (type == CallEndpoint.TYPE_SPEAKER)

  private fun show(type: Int, force: Boolean = false) {
    if (!force && reported == type) return
    reported = type
    report(type)
  }

  companion object {
    const val SETTLE_WINDOW_MS = 2_000L
    const val MAX_CORRECTIONS = 3
    private val PRIVATE_ORDER = listOf(
      CallEndpoint.TYPE_BLUETOOTH,
      CallEndpoint.TYPE_WIRED_HEADSET,
      CallEndpoint.TYPE_EARPIECE,
    )

    /** The route the app's speaker button shows for an endpoint type. */
    fun routeName(type: Int): String = when (type) {
      CallEndpoint.TYPE_SPEAKER -> "speaker"
      CallEndpoint.TYPE_EARPIECE -> "earpiece"
      else -> "external"
    }
  }
}
