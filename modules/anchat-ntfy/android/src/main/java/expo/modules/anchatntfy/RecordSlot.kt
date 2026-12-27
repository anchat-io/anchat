package expo.modules.anchatntfy

/** A sealed record's file, as its slot sees it. */
internal interface RecordStore {
  /** Credential storage is usable (the phone was unlocked once since it started). */
  fun unlocked(): Boolean

  fun open(): Opened

  /** Seals [text] and replaces the file atomically; null deletes it. False: nothing was written. */
  fun replace(text: String?): Boolean

  /** Since the file was last written, or null when there is none. */
  fun ageMs(nowMs: Long): Long?

  /** The file and its key go. */
  fun destroy()
}

/** What opening a record's file came to. */
internal sealed class Opened {
  /** No file. */
  object None : Opened()

  class Text(val text: String) : Opened()

  /** It never opens again: its key gone, its bytes altered, a format this build does not read. */
  class Gone(val why: String) : Opened()

  /** The Keystore failed this once. */
  class Busy(val why: String) : Opened()
}

/**
 * The plaintext an earlier build left for a record, taken once: its value in the record's form,
 * when it was written, and what removes it ([settled], told whether the value is now sealed).
 */
internal class Adopted(val text: String, val writtenAtMs: Long, val settled: (sealed: Boolean) -> Unit)

/**
 * One small record of this phone that must not be plaintext at rest.
 *
 * The process's copy is the truth while the process lives; the sealed file is what a new process
 * starts from. A write changes the copy at once. Its file follows: before the write returns when
 * the caller is off the main thread, behind it when the caller is the main thread or asks for it
 * ([setBehind]: a ring is never held up by its own record). A flush writes what the copy holds
 * now, so flushes in any order end in the same file.
 *
 * Nothing is ever written in the clear: a seal that fails leaves the copy in memory and no file.
 * Before the phone's first unlock nothing is read or written.
 *
 * Two locks, one order: [io] serialises loads, flushes, expiry and erase, and is taken before
 * [state], which guards the copy and is never held across a Keystore or file call. A write takes
 * [state] only, so the main thread never waits on a seal.
 */
internal class RecordSlot(
  private val name: String,
  private val store: RecordStore,
  /** How long a record may live after its last write; null: until replaced or erased. */
  private val keepMs: Long?,
  /** A record the Keystore failed on this once is read again next time (true) or dropped (false). */
  private val holdWhenBusy: Boolean,
  private val adopt: (() -> Adopted?)?,
  private val behind: (Runnable) -> Unit,
  private val later: (Long, Runnable) -> Unit,
  private val onMainThread: () -> Boolean,
  private val now: () -> Long,
  private val say: (String) -> Unit,
) {
  private val io = Any()
  private val state = Any()

  // Guarded by [state].
  private var loaded = false
  private var value: String? = null
  private var writtenAtMs = 0L
  private var dirty = false

  /** An earlier build's plaintext taken into the copy, removed once a flush has sealed it. */
  private var settle: ((Boolean) -> Unit)? = null

  /**
   * A write landed on a copy never loaded: what an earlier build left was never looked at, and is
   * taken by the next flush, to go once that write is sealed (or by an erase, at once).
   */
  private var leftBehindUnread = false

  /** The record's text, or null when there is none, it expired, or it cannot be read now. */
  fun get(): String? {
    readLoaded()?.let { return it.value }
    var flushAdopted = false
    synchronized(io) {
      readLoaded()?.let { return it.value }
      if (!store.unlocked()) return null
      val startedAt = now()
      var text: String? = null
      var textAt = 0L
      var adopted: Adopted? = null
      val opened = store.open()
      when (opened) {
        is Opened.Text -> {
          text = opened.text
          textAt = startedAt - (store.ageMs(startedAt) ?: 0L)
          // A sealed record supersedes what an earlier build left: that goes unread.
          adopt?.invoke()?.settled?.invoke(true)
        }
        is Opened.None -> adopted = adopt?.invoke()
        is Opened.Gone -> {
          say("records.unreadable name=$name gone: ${opened.why}")
          destroyStore()
          adopted = adopt?.invoke()
        }
        is Opened.Busy -> {
          say("records.unreadable name=$name busy: ${opened.why}")
          // MUTATION: a busy record kept for a short-lived slot — it is read again at every use
          //   for as long as the Keystore fails, and never dropped.
          if (holdWhenBusy) return null
          destroyStore()
        }
      }
      say("records.loaded name=$name ms=${now() - startedAt} file=${opened is Opened.Text}")
      synchronized(state) {
        if (!loaded) {
          loaded = true
          if (adopted != null) {
            value = adopted.text
            writtenAtMs = adopted.writtenAtMs
            dirty = true
            settle = adopted.settled
            flushAdopted = true
          } else {
            value = text
            writtenAtMs = textAt
          }
        } else if (adopted != null) {
          // A write landed while this load ran: its value wins, and the plaintext goes once that
          // value is sealed.
          settle = adopted.settled
          flushAdopted = true
        }
      }
    }
    if (flushAdopted) {
      say("records.adopted name=$name")
      behind(Runnable { flush() })
    }
    return readLoaded()?.value
  }

  /** Whether the copy is loaded: false after a [get] means the record could not be read now. */
  fun loaded(): Boolean = synchronized(state) { loaded }

  /**
   * Without opening anything: false only when the record is known to hold nothing (loaded and
   * empty, or no file and nothing an earlier build left).
   */
  fun mayHold(): Boolean {
    readLoaded()?.let { return it.value != null }
    return store.ageMs(now()) != null || adopt?.invoke() != null
  }

  /** The record becomes [text] (null: none); its file follows, before this returns off the main thread. */
  fun set(text: String?) = write(text, behindAlways = false)

  /** The record becomes [text]; its file follows behind, whatever thread asks. */
  fun setBehind(text: String?) = write(text, behindAlways = true)

  private fun write(text: String?, behindAlways: Boolean) {
    synchronized(state) {
      // The same value again writes nothing (a repeated start or sign-in is free).
      if (loaded && !dirty && value == text) return
      // MUTATION: not noted — an earlier build's plaintext outlives every later write, for good.
      if (!loaded) leftBehindUnread = true
      loaded = true
      value = text
      writtenAtMs = now()
      dirty = true
    }
    if (behindAlways || onMainThread()) behind(Runnable { flush() }) else flush()
    if (keepMs != null && text != null) {
      later(keepMs + EXPIRY_SLACK_MS, Runnable { behind(Runnable { expire() }) })
    }
  }

  /** A record older than its lifetime goes, by its file's age, unopened. */
  fun expire() {
    val keep = keepMs ?: return
    synchronized(io) {
      if (!store.unlocked()) return
      val t = now()
      val age = store.ageMs(t)
      if (age != null && expired(age, keep)) {
        if (!store.replace(null)) say("records.delete_failed name=$name")
      }
      synchronized(state) {
        if (loaded && value != null && expired(t - writtenAtMs, keep)) {
          value = null
          dirty = false
        }
      }
    }
  }

  /**
   * The copy, the file and the key. Done before it returns; throws when the file or the key could
   * not be destroyed (after what an earlier build left went too), so the erase that asked knows.
   */
  fun erase() {
    synchronized(io) {
      var pending: ((Boolean) -> Unit)?
      val unread: Boolean
      synchronized(state) {
        unread = !loaded || leftBehindUnread
        loaded = true
        value = null
        dirty = false
        pending = settle
        settle = null
        leftBehindUnread = false
      }
      // Never loaded: what an earlier build left was never taken, and goes now with the rest.
      // MUTATION: only a pending settle — an erase before any read leaves the plaintext on the phone.
      if (pending == null && unread) pending = adopt?.invoke()?.settled
      // MUTATION: the failure swallowed — the erase resolves with the record still on the phone.
      val failure = try {
        store.destroy()
        null
      } catch (e: Exception) {
        say("records.destroy_failed name=$name: ${e.javaClass.simpleName}")
        e
      }
      // What an earlier build left of it goes with it.
      pending?.invoke(true)
      failure?.let { throw it }
    }
  }

  /** Seals what the copy holds now, if it changed. */
  private fun flush() {
    synchronized(io) {
      if (!store.unlocked()) return
      takeLeftBehind()
      val text: String?
      val pending: ((Boolean) -> Unit)?
      synchronized(state) {
        if (!dirty) return
        text = value
        dirty = false
        pending = settle
      }
      val sealed = store.replace(text)
      if (!sealed) {
        say("records.seal_failed name=$name")
        // Nothing is in the clear: the copy stays in memory, and the next write writes it.
        synchronized(state) { dirty = true }
      } else {
        synchronized(state) { if (settle === pending) settle = null }
      }
      // Told either way: a record kept as plaintext says so; the value stays to be settled again
      // when a later flush seals it.
      pending?.invoke(sealed)
    }
  }

  /**
   * After a write on a copy never loaded: what an earlier build left is taken (outside [state]),
   * to be settled by this flush once the write is sealed. One a load took meanwhile is kept.
   */
  private fun takeLeftBehind() {
    val take = synchronized(state) { leftBehindUnread.also { leftBehindUnread = false } }
    if (!take) return
    val adopted = adopt?.invoke() ?: return
    synchronized(state) { if (settle == null) settle = adopted.settled }
  }

  /**
   * The key, then its file, for a record that does not open now. A failure is said by name: what
   * is left is a file no key opens, or a key that opens nothing, replaced at the next seal.
   */
  private fun destroyStore() {
    try {
      store.destroy()
    } catch (e: Exception) {
      say("records.destroy_failed name=$name: ${e.javaClass.simpleName}")
    }
  }

  /** A loaded copy as it may be read now. */
  private class Read(val value: String?)

  /**
   * The copy as it may be read now, or null when it is not loaded. Past its lifetime it is gone,
   * and its file follows (behind, once [state] is let go).
   */
  private fun readLoaded(): Read? {
    var lapsed = false
    val read = synchronized(state) {
      if (!loaded) return null
      val v = value
      val keep = keepMs
      if (v != null && keep != null && expired(now() - writtenAtMs, keep)) {
        value = null
        dirty = true
        lapsed = true
        Read(null)
      } else {
        Read(v)
      }
    }
    if (lapsed) behind(Runnable { flush() })
    return read
  }

  /** Past the lifetime, or a clock set back by more than it (a negative age is not "fresh"). */
  private fun expired(ageMs: Long, keep: Long) = ageMs > keep || ageMs < -keep

  private companion object {
    /** The expiry timer runs this long after the lifetime, so the file's age is surely past it. */
    const val EXPIRY_SLACK_MS = 1_000L
  }
}
