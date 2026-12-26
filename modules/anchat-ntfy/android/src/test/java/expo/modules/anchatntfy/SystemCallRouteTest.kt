package expo.modules.anchatntfy

import android.telecom.CallEndpoint.TYPE_BLUETOOTH
import android.telecom.CallEndpoint.TYPE_EARPIECE
import android.telecom.CallEndpoint.TYPE_SPEAKER
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The route policy of a call the system's call stack owns, run as the system would drive it:
 * the endpoints it reports, in either order, the requests it refuses, a headset that goes away.
 */
class SystemCallRouteTest {
  private var clock = 0L
  private val requests = mutableListOf<Int>()
  private val reports = mutableListOf<Int>()

  private fun route(speaker: Boolean = false) =
    SystemCallRoute(speaker, { clock }, { requests.add(it) }, { reports.add(it) })

  @Test
  fun `the system's own endpoint before the list is neither adopted nor shown`() {
    val r = route(speaker = false)
    r.settle()
    // The voice call lands on the loudspeaker before the system has said what it has.
    r.onEndpoint(TYPE_SPEAKER)
    assertEquals(emptyList<Int>(), reports)
    r.onAvailable(listOf(TYPE_EARPIECE, TYPE_SPEAKER))
    assertEquals(listOf(TYPE_EARPIECE), requests)
    r.onEndpoint(TYPE_EARPIECE)
    assertEquals(listOf(TYPE_EARPIECE), reports)
  }

  @Test
  fun `the list first, then a flip to the loudspeaker inside the window, is put back unseen`() {
    val r = route(speaker = false)
    r.settle()
    r.onAvailable(listOf(TYPE_EARPIECE, TYPE_SPEAKER))
    assertEquals(listOf(TYPE_EARPIECE), requests)
    r.onEndpoint(TYPE_SPEAKER)
    assertEquals(emptyList<Int>(), reports)
    r.onEndpoint(TYPE_EARPIECE)
    assertEquals(listOf(TYPE_EARPIECE), reports)
    // Outside the window a change nobody asked for is the user's: it is wanted and shown.
    clock += SystemCallRoute.SETTLE_WINDOW_MS + 1
    r.onEndpoint(TYPE_SPEAKER)
    assertEquals(listOf(TYPE_EARPIECE, TYPE_SPEAKER), reports)
  }

  @Test
  fun `a refused request shows the real route again, even one shown before`() {
    val r = route(speaker = false)
    r.settle()
    r.onAvailable(listOf(TYPE_EARPIECE, TYPE_SPEAKER))
    r.onEndpoint(TYPE_EARPIECE)
    assertEquals(listOf(TYPE_EARPIECE), reports)
    clock += SystemCallRoute.SETTLE_WINDOW_MS + 1
    r.want(true)
    assertEquals(TYPE_SPEAKER, requests.last())
    r.onRefused(TYPE_SPEAKER)
    // The app's button flipped on the press: it is told again where the sound is.
    assertEquals(listOf(TYPE_EARPIECE, TYPE_EARPIECE), reports)
    // A press that asks for what the call already has is answered with it too.
    r.want(false)
    assertEquals(listOf(TYPE_EARPIECE, TYPE_EARPIECE, TYPE_EARPIECE), reports)
  }

  @Test
  fun `a headset that goes away leaves the call on the earpiece, not the loudspeaker`() {
    val r = route(speaker = false)
    r.settle()
    r.onAvailable(listOf(TYPE_BLUETOOTH, TYPE_EARPIECE, TYPE_SPEAKER))
    assertEquals(listOf(TYPE_BLUETOOTH), requests)
    r.onEndpoint(TYPE_BLUETOOTH)
    clock += SystemCallRoute.SETTLE_WINDOW_MS + 1
    r.onAvailable(listOf(TYPE_EARPIECE, TYPE_SPEAKER))
    r.onEndpoint(TYPE_SPEAKER)
    assertEquals(TYPE_EARPIECE, requests.last())
    assertEquals(listOf(TYPE_BLUETOOTH), reports)
    r.onEndpoint(TYPE_EARPIECE)
    assertEquals(listOf(TYPE_BLUETOOTH, TYPE_EARPIECE), reports)
  }

  @Test
  fun `a video call wants the loudspeaker`() {
    val r = route(speaker = true)
    r.settle()
    r.onAvailable(listOf(TYPE_EARPIECE, TYPE_SPEAKER))
    assertEquals(listOf(TYPE_SPEAKER), requests)
  }
}
