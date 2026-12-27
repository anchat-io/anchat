package expo.modules.anchatntfy

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A sealed record's slot, run against a store that keeps its "sealed" text in memory: the copy
 * against the file, the order of writes, expiry, a record that does not open, an earlier build's
 * plaintext taken in. Behind-the-caller work is queued and run by hand, so each order is chosen.
 */
class RecordSlotTest {
  private var clock = 1_000_000L
  private var main = false
  private val queue = ArrayDeque<Runnable>()
  private val timers = mutableListOf<Pair<Long, Runnable>>()
  private val said = mutableListOf<String>()

  private class FakeStore(var clock: () -> Long) : RecordStore {
    var file: String? = null
    var fileAt = 0L
    var unlocked = true
    var opened: Opened? = null
    var failSeal = false
    var opens = 0
    var seals = 0
    var destroyed = 0
    var duringOpen: (() -> Unit)? = null

    override fun unlocked() = unlocked

    override fun open(): Opened {
      opens++
      duringOpen?.invoke()
      opened?.let { return it }
      return file?.let { Opened.Text(it) } ?: Opened.None
    }

    override fun replace(text: String?): Boolean {
      if (text == null) {
        file = null
        return true
      }
      if (failSeal) return false
      seals++
      file = text
      fileAt = clock()
      return true
    }

    override fun ageMs(nowMs: Long): Long? = if (file == null) null else nowMs - fileAt

    override fun destroy() {
      destroyed++
      file = null
    }
  }

  private val store = FakeStore { clock }

  private fun slot(
    keepMs: Long? = null,
    holdWhenBusy: Boolean = false,
    adopt: (() -> Adopted?)? = null,
  ) = RecordSlot(
    name = "test",
    store = store,
    keepMs = keepMs,
    holdWhenBusy = holdWhenBusy,
    adopt = adopt,
    behind = { queue.addLast(it) },
    later = { ms, r -> timers.add(ms to r) },
    onMainThread = { main },
    now = { clock },
    say = { said.add(it) },
  )

  private fun drain() {
    while (queue.isNotEmpty()) queue.removeFirst().run()
  }

  @Test
  fun `a write on the main thread returns before the file is written, and the queued flush writes it`() {
    val s = slot()
    main = true
    s.set("a")
    assertNull(store.file)
    assertEquals("a", s.get())
    drain()
    assertEquals("a", store.file)
  }

  @Test
  fun `a write off the main thread is in the file when it returns`() {
    val s = slot()
    s.set("a")
    assertEquals("a", store.file)
    assertTrue(queue.isEmpty())
  }

  @Test
  fun `setBehind off the main thread does not write before it returns`() {
    val s = slot()
    s.setBehind("a")
    assertNull(store.file)
    drain()
    assertEquals("a", store.file)
  }

  @Test
  fun `two writes whose flushes run in the opposite order end in the second value`() {
    val s = slot()
    main = true
    s.set("a")
    s.set("b")
    val first = queue.removeFirst()
    val second = queue.removeFirst()
    second.run()
    first.run()
    assertEquals("b", store.file)
    assertEquals(1, store.seals)
  }

  @Test
  fun `the same value written twice seals once`() {
    val s = slot()
    s.set("a")
    s.set("a")
    assertEquals(1, store.seals)
  }

  @Test
  fun `a read loads once and a second read opens nothing`() {
    store.file = "x"
    val s = slot()
    assertEquals("x", s.get())
    assertEquals("x", s.get())
    assertEquals(1, store.opens)
    assertTrue(said.any { it.startsWith("records.loaded name=test") && it.endsWith("file=true") })
  }

  @Test
  fun `a write that lands while a load runs wins over what the load read`() {
    store.file = "old"
    val s = slot()
    store.duringOpen = {
      main = true
      s.set("new")
      main = false
    }
    assertEquals("new", s.get())
    drain()
    assertEquals("new", store.file)
  }

  @Test
  fun `an earlier build's value is taken in, sealed, and settled after the flush`() {
    val settled = mutableListOf<Boolean>()
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    assertEquals("legacy", s.get())
    assertEquals(emptyList<Boolean>(), settled)
    drain()
    assertEquals("legacy", store.file)
    assertEquals(listOf(true), settled)
  }

  @Test
  fun `an adoption whose seal fails is settled false, and true once a later write seals`() {
    val settled = mutableListOf<Boolean>()
    store.failSeal = true
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    assertEquals("legacy", s.get())
    drain()
    assertNull(store.file)
    assertEquals(listOf(false), settled)
    assertTrue(said.contains("records.seal_failed name=test"))
    store.failSeal = false
    s.set("next")
    assertEquals("next", store.file)
    assertEquals(listOf(false, true), settled)
  }

  @Test
  fun `a sealed record supersedes what an earlier build left, which goes unread`() {
    store.file = "sealed"
    val settled = mutableListOf<Boolean>()
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    assertEquals("sealed", s.get())
    assertEquals(listOf(true), settled)
  }

  @Test
  fun `a record that never opens again is destroyed and reads as nothing`() {
    store.file = "x"
    store.opened = Opened.Gone("its key is gone")
    val s = slot()
    assertNull(s.get())
    assertEquals(1, store.destroyed)
    assertTrue(s.loaded())
  }

  @Test
  fun `a busy Keystore keeps a held record for the next read`() {
    store.file = "x"
    store.opened = Opened.Busy("the Keystore failed")
    val s = slot(holdWhenBusy = true)
    assertNull(s.get())
    assertFalse(s.loaded())
    assertEquals(0, store.destroyed)
    assertEquals("x", store.file)
    store.opened = null
    assertEquals("x", s.get())
    assertEquals(2, store.opens)
  }

  @Test
  fun `a busy Keystore drops a record that is not held`() {
    store.file = "x"
    store.opened = Opened.Busy("the Keystore failed")
    val s = slot(holdWhenBusy = false)
    assertNull(s.get())
    assertEquals(1, store.destroyed)
    assertTrue(s.loaded())
  }

  @Test
  fun `past its lifetime a record reads as nothing and its file is deleted`() {
    val s = slot(keepMs = 90_000L)
    s.set("x")
    assertEquals(1, timers.size)
    assertEquals(91_000L, timers[0].first)
    clock += 90_001L
    assertNull(s.get())
    drain()
    assertNull(store.file)
  }

  @Test
  fun `expiry deletes by the file's age without opening it`() {
    store.file = "x"
    store.fileAt = clock - 120_000L
    val s = slot(keepMs = 90_000L)
    s.expire()
    assertNull(store.file)
    assertEquals(0, store.opens)
  }

  @Test
  fun `a clock set back by more than the lifetime counts as expired, by less it does not`() {
    store.file = "x"
    store.fileAt = clock + 100_000L
    slot(keepMs = 90_000L).expire()
    assertNull(store.file)
    store.file = "y"
    store.fileAt = clock + 10_000L
    slot(keepMs = 90_000L).expire()
    assertEquals("y", store.file)
  }

  @Test
  fun `before the first unlock nothing is opened or written, and the copy still serves the process`() {
    store.unlocked = false
    store.file = "x"
    val s = slot()
    assertNull(s.get())
    assertEquals(0, store.opens)
    s.set("a")
    assertEquals("a", s.get())
    assertEquals(0, store.seals)
    assertEquals("x", store.file)
  }

  @Test
  fun `an erase takes the copy, the file and the key, and a flush queued before it writes nothing back`() {
    val s = slot()
    main = true
    s.set("a")
    s.erase()
    drain()
    assertNull(store.file)
    assertNull(s.get())
    assertEquals(1, store.destroyed)
    assertEquals(0, store.seals)
  }

  @Test
  fun `an erase removes what an earlier build left that is not sealed yet`() {
    val settled = mutableListOf<Boolean>()
    store.failSeal = true
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    s.get()
    drain()
    s.erase()
    assertEquals(listOf(false, true), settled)
  }

  @Test
  fun `an erase on a slot never read removes what an earlier build left`() {
    val settled = mutableListOf<Boolean>()
    var adopts = 0
    val s = slot(adopt = { adopts++; Adopted("legacy", clock, { settled.add(it) }) })
    // MUTATION: only a pending settle — an erase before any read leaves the plaintext on the phone.
    s.erase()
    assertEquals(listOf(true), settled)
    assertEquals(1, store.destroyed)
    assertNull(s.get())
    assertEquals(1, adopts)
  }

  @Test
  fun `a write on a slot never read removes what an earlier build left, once the write is sealed`() {
    val settled = mutableListOf<Boolean>()
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    main = true
    s.set("new")
    // Nothing goes before the write is sealed.
    assertEquals(emptyList<Boolean>(), settled)
    drain()
    assertEquals("new", store.file)
    // MUTATION: not noted at the write — the plaintext outlives every later write, for good.
    assertEquals(listOf(true), settled)
    assertEquals("new", s.get())
  }

  @Test
  fun `a write on a slot never read whose seal fails keeps the plaintext, and removes it at the next seal`() {
    val settled = mutableListOf<Boolean>()
    store.failSeal = true
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    s.set("new")
    assertNull(store.file)
    assertEquals(listOf(false), settled)
    store.failSeal = false
    s.set("next")
    assertEquals("next", store.file)
    assertEquals(listOf(false, true), settled)
  }

  @Test
  fun `a write on a slot never read, then an erase, removes what an earlier build left`() {
    val settled = mutableListOf<Boolean>()
    val s = slot(adopt = { Adopted("legacy", clock, { settled.add(it) }) })
    main = true
    s.set("new")
    s.erase()
    drain()
    assertEquals(listOf(true), settled)
    assertNull(store.file)
  }

  @Test
  fun `an erase whose file or key cannot be destroyed throws, after the copy and the plaintext went`() {
    val settled = mutableListOf<Boolean>()
    val failing = object : RecordStore by store {
      override fun destroy() = throw java.io.IOException("could not delete a record file")
    }
    val s = RecordSlot(
      name = "test", store = failing, keepMs = null, holdWhenBusy = false,
      adopt = { Adopted("legacy", clock, { settled.add(it) }) },
      behind = { queue.addLast(it) }, later = { _, _ -> }, onMainThread = { false },
      now = { clock }, say = { said.add(it) },
    )
    assertEquals("legacy", s.get())
    // MUTATION: the failure swallowed — the erase resolves with the record still on the phone.
    val thrown = runCatching { s.erase() }.exceptionOrNull()
    assertTrue(thrown is java.io.IOException)
    assertNull(s.get())
    assertEquals(listOf(true), settled)
    assertTrue(said.contains("records.destroy_failed name=test: IOException"))
  }

  @Test
  fun `a record's key goes before its file, both are tried, and the first failure is thrown after`() {
    val order = mutableListOf<String>()
    destroyKeyThenFile({ order.add("key") }, { order.add("file"); true })
    // MUTATION: the file first — a failed delete leaves the record with its key, opening again.
    assertEquals(listOf("key", "file"), order)

    order.clear()
    val keyFailed = runCatching {
      destroyKeyThenFile({ order.add("key"); throw IllegalStateException("keystore") }, { order.add("file"); true })
    }.exceptionOrNull()
    assertEquals(listOf("key", "file"), order)
    assertTrue(keyFailed is IllegalStateException)

    val fileFailed = runCatching { destroyKeyThenFile({}, { false }) }.exceptionOrNull()
    assertTrue(fileFailed is java.io.IOException)
  }

  @Test
  fun `a seal that fails writes nothing and keeps the copy`() {
    store.failSeal = true
    val s = slot()
    s.set("a")
    assertNull(store.file)
    assertEquals("a", s.get())
    assertTrue(said.contains("records.seal_failed name=test"))
  }

  @Test
  fun `what may be held is told without opening anything`() {
    val s = slot()
    assertFalse(s.mayHold())
    store.file = "x"
    assertTrue(slot().mayHold())
    assertEquals(0, store.opens)
    val adopting = slot(adopt = { Adopted("legacy", clock, {}) })
    store.file = null
    assertTrue(adopting.mayHold())
  }
}
