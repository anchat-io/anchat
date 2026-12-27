package expo.modules.anchatnotify

import android.content.Context
import android.os.UserManager
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * The tag a call id (or a Space, ring or ring deposit id) is written as in this phone's logs.
 *
 * A log line never carries the id itself: it carries `#` and 10 hex characters, the first 5 bytes
 * of HMAC-SHA-256 of the id under a random 32-byte key that exists only on this phone. Lines of one
 * call carry one tag, so a log still reads call by call; without the key nobody can tell which call
 * a tag is, nor test a known call id against it. JavaScript asks this object for its tags
 * (`logTag`), so on one phone JavaScript and native give one call the same tag.
 *
 * The key lives exactly while an account's notification directory does: made when a directory is
 * written ([ensureKey]), destroyed when the last one goes ([erase], from the module's erase,
 * erase-all and an empty launch sweep). Asking for a tag never makes a key: a stray line after a
 * wipe must not leave a file behind. At rest the key is sealed with the directory store's record
 * seal (its own non-exportable Keystore key, never backed up); in memory it is read once per
 * process and each id's tag is kept in a small cache, both cleared by [erase].
 *
 * When there is no tag the answer is a fixed word that says why, never the id: [LOCKED] (the phone
 * has not been unlocked since it started), [NO_KEY] (no account is signed in), [KEY_FAILED] (the
 * Keystore failed this once). A real tag is `#` and lower-case hex; each word has a letter past `f`.
 */
object LogTag {
  const val LOCKED = "#locked"
  const val NO_KEY = "#nokey"
  const val KEY_FAILED = "#keyfail"

  /** The seal's key name, and the record's AAD ([NotificationDirectoryStore.sealRecord]). */
  private const val SEAL_NAME = "log-tag"
  private const val FILE_NAME = "log-tag.bin"
  private const val KEY_BYTES = 32
  private const val TAG_BYTES = 5
  private const val CACHE_LIMIT = 64
  private const val HMAC = "HmacSHA256"

  // Case 0 of tests/vectors/log-tag.json, for the debug self-test (log-tag-native-source.test.ts
  // holds these equal to the JSON).
  private const val SELFTEST_KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
  private const val SELFTEST_ID = "53179d38-91f7-4714-8242-b02ceb97b3e6"
  private const val SELFTEST_TAG = "#22dbaf777c"

  /** The key in memory and the tags made under it (see [TagKeySlot] for who waits on what). */
  private val slot = TagKeySlot(CACHE_LIMIT)

  // noBackupFilesDir: app-private and never in a cloud or device-to-device backup.
  private fun file(ctx: Context) = File(ctx.noBackupFilesDir, FILE_NAME)

  /** The tag of [id] on this phone. Reads the key, never makes it. Never throws, never returns [id]. */
  fun of(ctx: Context, id: String): String = slot.of(id, { load(ctx) }, ::tag)

  /** The tag of [id] under [key]: "#" and the first 5 bytes of HMAC-SHA-256, lower-case hex. Pure. */
  fun tag(key: ByteArray, id: String): String {
    val bytes = id.toByteArray(Charsets.UTF_8)
    // ASCII A-Z lowered by hand, not by a locale: a CallKit UUID in capitals and the same call id
    // in lower case are one call.
    for (i in bytes.indices) {
      val b = bytes[i].toInt()
      if (b in 0x41..0x5A) bytes[i] = (b + 0x20).toByte()
    }
    val mac = Mac.getInstance(HMAC)
    mac.init(SecretKeySpec(key, HMAC))
    val digest = mac.doFinal(bytes)
    val out = StringBuilder(1 + TAG_BYTES * 2).append('#')
    for (i in 0 until TAG_BYTES) {
      val v = digest[i].toInt() and 0xFF
      out.append(HEX[v ushr 4]).append(HEX[v and 0x0F])
    }
    return out.toString()
  }

  /**
   * Makes the key when the phone has none. Called when an account's directory is written. A file
   * that never opens (its key gone, its bytes altered) is replaced; one the Keystore failed on
   * this once is kept and this throws, so a key that may still be good is never overwritten.
   * The Keystore's work runs outside the lock [of] takes: a line logged meanwhile says [NO_KEY].
   */
  fun ensureKey(ctx: Context) =
    slot.ensure({ load(ctx) }) {
      val fresh = ByteArray(KEY_BYTES).also { SecureRandom().nextBytes(it) }
      val sealed = NotificationDirectoryStore.sealRecord(SEAL_NAME, fresh)
      val target = file(ctx)
      replaceKeyFile(target, File(target.parentFile, target.name + ".tmp"), sealed)
      fresh
    }

  /**
   * The key goes: its Keystore alias first, then its file (what is left of a failed second step
   * opens under no key), then everything held in memory. Idempotent.
   */
  fun erase(ctx: Context) =
    slot.erase {
      NotificationDirectoryStore.eraseRecordKey(SEAL_NAME)
      val target = file(ctx)
      val temp = File(target.parentFile, target.name + ".tmp")
      if (temp.exists() && !temp.delete()) throw IOException("could not delete ${temp.name}")
      if (target.exists() && !target.delete()) throw IOException("could not delete ${target.name}")
    }

  /** The vectors' case 0 under this phone's javax.crypto: true when the tag is the vector's. */
  fun selfTest(): Boolean {
    val k = ByteArray(KEY_BYTES) { i ->
      SELFTEST_KEY_HEX.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
    return tag(k, SELFTEST_ID) == SELFTEST_TAG && tag(k, SELFTEST_ID.uppercase()) == SELFTEST_TAG
  }

  /** The key from its file, or the word that says why there is none. Never makes one. */
  private fun load(ctx: Context): Loaded {
    val um = ctx.getSystemService(Context.USER_SERVICE) as UserManager
    if (!um.isUserUnlocked) return Loaded.Word(LOCKED)
    val f = file(ctx)
    if (!f.exists()) return Loaded.Word(NO_KEY)
    return try {
      val bytes = NotificationDirectoryStore.openRecord(SEAL_NAME, f.readBytes())
      if (bytes.size != KEY_BYTES) Loaded.Word(NO_KEY) else Loaded.Key(bytes)
    } catch (e: NotificationDirectoryStore.DirectoryUnreadableException) {
      Loaded.Word(if (e.permanent) NO_KEY else KEY_FAILED)
    } catch (_: IOException) {
      Loaded.Word(KEY_FAILED)
    } catch (_: RuntimeException) {
      Loaded.Word(KEY_FAILED)
    }
  }

  private val HEX = "0123456789abcdef".toCharArray()
}

/**
 * [bytes] in place of [target]'s: written to [temp], forced to the disk ([sync]), then renamed over
 * [target], so a cut leaves the old file or the new one, never a file the disk has not written.
 * Throws when it could not (the temp goes).
 */
internal fun replaceKeyFile(
  target: File,
  temp: File,
  bytes: ByteArray,
  sync: (FileOutputStream) -> Unit = { it.fd.sync() },
) {
  try {
    FileOutputStream(temp).use { out ->
      out.write(bytes)
      // MUTATION: no sync — a power cut after the rename leaves a key file of zeros.
      sync(out)
    }
    if (!temp.renameTo(target)) throw IOException("could not replace ${target.name}")
  } catch (e: IOException) {
    temp.delete()
    throw e
  }
}

/** The key from its file, or the word that says why there is none. */
internal sealed class Loaded {
  class Key(val bytes: ByteArray) : Loaded()
  class Word(val word: String) : Loaded()
}

/**
 * The log tag's key in memory and each id's tag, under two locks.
 *
 * [state] guards the key and the cache and is held only for a read of the key file the first time
 * a process tags and for memory work. [making] serialises making and destroying the
 * key; MAKING runs outside [state]: generating and sealing a key takes the Keystore tens to
 * hundreds of milliseconds, and a tagged log line on the JS thread must not wait for it. A line
 * tagged while the key is being made has no key to tag with and says [LogTag.NO_KEY], the word of
 * a phone with no key (a tag computed later could not be written into a line already logged). The
 * key is published under [state] once its file is in place. Destroying holds both: a tagger never
 * reads the file back between the memory being cleared and the file going.
 */
internal class TagKeySlot(private val cacheLimit: Int) {
  private val state = Any()
  private val making = Any()
  private var key: ByteArray? = null

  // Access order: the eldest is the least recently asked, and goes first.
  private val cache = object : LinkedHashMap<String, String>(16, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean =
      size > cacheLimit
  }

  fun of(id: String, load: () -> Loaded, tag: (ByteArray, String) -> String): String =
    synchronized(state) {
      cache[id]?.let { return it }
      val k = key ?: when (val loaded = load()) {
        is Loaded.Key -> loaded.bytes.also { key = it }
        is Loaded.Word -> return loaded.word
      }
      // A log line must never break the code that writes it: a MAC this phone cannot make is the
      // key failing, said as such.
      val t = try {
        tag(k, id)
      } catch (_: Exception) {
        return LogTag.KEY_FAILED
      }
      cache[id] = t
      t
    }

  fun ensure(load: () -> Loaded, make: () -> ByteArray) {
    synchronized(making) {
      if (synchronized(state) { key } != null) return
      // The file changes only under [making], held here: read outside [state].
      when (val loaded = load()) {
        is Loaded.Key -> {
          synchronized(state) { if (key == null) key = loaded.bytes }
          return
        }
        is Loaded.Word -> if (loaded.word != LogTag.NO_KEY) {
          throw IOException("the log tag key cannot be read: ${loaded.word}")
        }
      }
      // MUTATION: made under [state] — every tagged line waits for the Keystore.
      val fresh = make()
      synchronized(state) {
        key = fresh
        cache.clear()
      }
    }
  }

  fun erase(destroy: () -> Unit) {
    synchronized(making) {
      synchronized(state) {
        key?.fill(0)
        key = null
        cache.clear()
        destroy()
      }
    }
  }
}
