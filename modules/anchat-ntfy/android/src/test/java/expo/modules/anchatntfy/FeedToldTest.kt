package expo.modules.anchatntfy

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * The told feed position's record: its text, forward only, another account's replaced, and the
 * one plain file an earlier build left taken in (and removed only once sealed).
 */
class FeedToldTest {
  private val a = "11111111-1111-4111-8111-111111111111"
  private val b = "22222222-2222-4222-8222-222222222222"

  @Test
  fun `the record names its account inside and reads back`() {
    val text = FeedTold.record(a, 42)
    assertEquals("""{"v":1,"account":"$a","seq":42}""", text)
    assertEquals(a to 42L, FeedTold.parse(text))
    assertEquals(42L, FeedTold.toldIn(text, a))
    assertNull(FeedTold.toldIn(text, b))
    assertNull(FeedTold.parse("""{"v":2,"account":"$a","seq":42}"""))
    assertNull(FeedTold.parse("""{"v":1,"account":"$a","seq":0}"""))
    assertNull(FeedTold.parse(null))
  }

  @Test
  fun `an advance moves forward only`() {
    val at40 = FeedTold.record(a, 40)
    assertEquals(FeedTold.record(a, 41), FeedTold.advancedIn(at40, a, 41))
    // MUTATION: no forward-only check — an older position moves the record back.
    assertNull(FeedTold.advancedIn(at40, a, 12))
    assertNull(FeedTold.advancedIn(at40, a, 40))
    assertEquals(FeedTold.record(a, 1), FeedTold.advancedIn(null, a, 1))
  }

  @Test
  fun `another account's record, or one that is no record, is replaced`() {
    val ofB = FeedTold.record(b, 900)
    assertEquals(FeedTold.record(a, 3), FeedTold.advancedIn(ofB, a, 3))
    assertEquals(FeedTold.record(a, 3), FeedTold.advancedIn("garbage", a, 3))
  }

  @Test
  fun `the one plain file an earlier build left is taken in, and removed once sealed`() {
    val dir = Files.createTempDirectory("feed-told").toFile()
    val old = File(dir, "$a.feed").apply { writeText("57") }
    val adopted = FeedTold.adopt(listOf(a to old), ::readOrNull, { 1234L }, { it.delete() })
    assertNotNull(adopted)
    assertEquals(FeedTold.record(a, 57), adopted!!.text)
    assertEquals(1234L, adopted.writtenAtMs)
    // MUTATION: removed before it is sealed — a failed seal loses the position.
    adopted.settled(false)
    assertTrue(old.exists())
    adopted.settled(true)
    assertFalse(old.exists())
  }

  @Test
  fun `two plain files are not guessed between, and a file that holds no position goes`() {
    val dir = Files.createTempDirectory("feed-told").toFile()
    val one = File(dir, "$a.feed").apply { writeText("5") }
    val two = File(dir, "$b.feed").apply { writeText("9") }
    assertNull(FeedTold.adopt(listOf(a to one, b to two), ::readOrNull, { 0L }, { it.delete() }))
    assertTrue(one.exists() && two.exists())
    val broken = File(dir, "$a.feed").apply { writeText("not a number") }
    assertNull(FeedTold.adopt(listOf(a to broken), ::readOrNull, { 0L }, { it.delete() }))
    assertFalse(broken.exists())
    assertNull(FeedTold.adopt(emptyList(), ::readOrNull, { 0L }, { it.delete() }))
  }

  @Test
  fun `a record slot adopts the old file, then seals it`() {
    val dir = Files.createTempDirectory("feed-told").toFile()
    val old = File(dir, "$a.feed").apply { writeText("7") }
    var sealed: String? = null
    val behind = ArrayDeque<Runnable>()
    val slot = RecordSlot(
      name = PhoneRecords.FEED_TOLD,
      store = object : RecordStore {
        override fun unlocked() = true
        override fun open(): Opened = sealed?.let { Opened.Text(it) } ?: Opened.None
        override fun replace(text: String?): Boolean {
          sealed = text
          return true
        }
        override fun ageMs(nowMs: Long): Long? = if (sealed == null) null else 0L
        override fun destroy() {
          sealed = null
        }
      },
      keepMs = null,
      holdWhenBusy = true,
      adopt = { FeedTold.adopt(listOf(a to old).filter { it.second.exists() }, ::readOrNull, { 0L }, { it.delete() }) },
      behind = { behind.addLast(it) },
      later = { _, _ -> },
      onMainThread = { false },
      now = { 0L },
      say = {},
    )
    assertEquals(7L, FeedTold.toldIn(slot.get(), a))
    assertTrue(old.exists())
    while (behind.isNotEmpty()) behind.removeFirst().run()
    assertEquals(FeedTold.record(a, 7), sealed)
    assertFalse(old.exists())
  }

  private fun readOrNull(f: File): String? = try {
    f.readText()
  } catch (_: Exception) {
    null
  }
}
