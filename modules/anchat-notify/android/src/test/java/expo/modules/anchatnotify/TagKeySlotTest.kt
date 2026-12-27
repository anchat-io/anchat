package expo.modules.anchatnotify

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The log tag key's locks, on the JVM: making the key (the Keystore's slow work) never holds up a
 * tagged line, and a line tagged meanwhile says there is no key yet.
 */
class TagKeySlotTest {
  private val key = ByteArray(32) { it.toByte() }

  @Test
  fun `a line tagged while the key is being made does not wait for it, and says there is no key`() {
    val slot = TagKeySlot(64)
    var onDisk: ByteArray? = null
    val load = { onDisk?.let { Loaded.Key(it) } ?: Loaded.Word(LogTag.NO_KEY) }
    val making = CountDownLatch(1)
    val release = CountDownLatch(1)
    val pool = Executors.newSingleThreadExecutor()
    val made = pool.submit {
      slot.ensure(load) {
        making.countDown()
        release.await()
        onDisk = key
        key
      }
    }
    assertTrue(making.await(5, TimeUnit.SECONDS))

    val tagger = Executors.newSingleThreadExecutor()
    val tagged = tagger.submit<String> { slot.of("call-1", load, LogTag::tag) }
    // MUTATION: made under the taggers' lock — this line waits for the Keystore.
    assertEquals(LogTag.NO_KEY, tagged.get(2, TimeUnit.SECONDS))

    release.countDown()
    made.get(5, TimeUnit.SECONDS)
    assertEquals(LogTag.tag(key, "call-1"), slot.of("call-1", load, LogTag::tag))
    pool.shutdown()
    tagger.shutdown()
  }

  @Test
  fun `a key already on disk is taken, never made again`() {
    val slot = TagKeySlot(64)
    var makes = 0
    slot.ensure({ Loaded.Key(key) }) { makes++; ByteArray(32) }
    assertEquals(0, makes)
    assertEquals(LogTag.tag(key, "x"), slot.of("x", { Loaded.Word(LogTag.NO_KEY) }, LogTag::tag))
  }

  @Test
  fun `a key the Keystore failed on this once is kept, nothing is made, and it throws`() {
    val slot = TagKeySlot(64)
    var makes = 0
    val thrown = runCatching {
      slot.ensure({ Loaded.Word(LogTag.KEY_FAILED) }) { makes++; key }
    }.exceptionOrNull()
    assertTrue(thrown is java.io.IOException)
    assertEquals(0, makes)
  }

  @Test
  fun `an erase clears the key and every tag before the file goes`() {
    val slot = TagKeySlot(64)
    slot.ensure({ Loaded.Word(LogTag.NO_KEY) }) { key }
    assertEquals(LogTag.tag(key, "x"), slot.of("x", { error("not read") }, LogTag::tag))
    var destroyed = false
    slot.erase { destroyed = true }
    assertTrue(destroyed)
    assertEquals(LogTag.NO_KEY, slot.of("x", { Loaded.Word(LogTag.NO_KEY) }, LogTag::tag))
  }
}
