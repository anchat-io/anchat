package expo.modules.anchatntfy

import android.content.Context
import android.os.UserManager
import expo.modules.anchatnotify.NotificationDirectoryStore
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.InvalidKeyException
import java.security.UnrecoverableKeyException

/**
 * A [RecordSlot]'s file: `<name>.bin` in the app's no-backup directory, sealed with the
 * notification directory's record seal ([NotificationDirectoryStore.sealRecord]: AES-256-GCM under
 * a non-exportable Android Keystore key of the record's own, no user authentication so it opens
 * while the phone is locked, the name bound in as additional data). The same seal and the same
 * shape as the call decline ledger's. No id, account or time names the file or the key.
 */
internal class SealedFile(ctx: Context, private val name: String) : RecordStore {
  private val app = ctx.applicationContext

  // noBackupFilesDir: app-private and never in a cloud or device-to-device backup.
  private fun file() = File(app.noBackupFilesDir, "$name.bin")
  private fun temp() = File(app.noBackupFilesDir, "$name.bin.tmp")

  override fun unlocked(): Boolean =
    (app.getSystemService(Context.USER_SERVICE) as UserManager).isUserUnlocked

  override fun open(): Opened {
    val f = file()
    if (!f.exists()) return Opened.None
    val bytes = try {
      f.readBytes()
    } catch (e: IOException) {
      return Opened.Busy("the file cannot be read: ${e.javaClass.simpleName}")
    }
    return try {
      Opened.Text(String(NotificationDirectoryStore.openRecord(name, bytes), Charsets.UTF_8))
    } catch (e: NotificationDirectoryStore.DirectoryUnreadableException) {
      if (e.permanent) Opened.Gone(e.message ?: "unreadable") else Opened.Busy(e.message ?: "unreadable")
    }
  }

  override fun replace(text: String?): Boolean {
    if (text == null) {
      temp().delete()
      val f = file()
      return !f.exists() || f.delete()
    }
    val plain = text.toByteArray(Charsets.UTF_8)
    val sealed = sealReplacingDeadKey(
      seal = { NotificationDirectoryStore.sealRecord(name, plain) },
      eraseKey = { NotificationDirectoryStore.eraseRecordKey(name) },
    ) ?: return false
    return replaceFileSynced(file(), temp(), sealed)
  }

  override fun ageMs(nowMs: Long): Long? {
    val f = file()
    if (!f.exists()) return null
    return nowMs - f.lastModified()
  }

  override fun destroy() =
    destroyKeyThenFile(
      eraseKey = { NotificationDirectoryStore.eraseRecordKey(name) },
      deleteFile = {
        temp().delete()
        val f = file()
        !f.exists() || f.delete()
      },
    )
}

/**
 * A sealed record's key first, then its file: what a failed delete leaves is a file no key opens,
 * never a readable record whose key survived. Both are tried; the first failure is thrown after.
 */
internal fun destroyKeyThenFile(eraseKey: () -> Unit, deleteFile: () -> Boolean) {
  // MUTATION: the file first — a failed delete leaves the record with its key, opening again.
  val failure = try {
    eraseKey()
    null
  } catch (e: Exception) {
    e
  }
  if (!deleteFile()) throw failure ?: IOException("could not delete a record file")
  failure?.let { throw it }
}

/**
 * The Keystore's answer that a record's key will never seal again: it is invalid (permanently
 * invalidated among them) or cannot be recovered. Anything else (the Keystore busy or failing this
 * once) may pass, and the key may still open the record.
 */
internal fun keyIsDead(e: Throwable): Boolean =
  e is InvalidKeyException || e is UnrecoverableKeyException

/**
 * [seal]'s bytes. A key that is dead ([keyIsDead]) is replaced once: erased, and the record sealed
 * under a fresh key; the file is not touched here, so the old one stays until the new bytes take
 * its place. Any other failure seals nothing and leaves the key and the file as they are: null.
 * Null too when the fresh key fails as well.
 */
internal fun sealReplacingDeadKey(seal: () -> ByteArray, eraseKey: () -> Unit): ByteArray? =
  try {
    seal()
  } catch (e: Exception) {
    // MUTATION: any failure replaces the key — a Keystore failing once destroys a key that still
    //   opens the record, and the record with it.
    if (!keyIsDead(e)) {
      null
    } else {
      try {
        eraseKey()
        seal()
      } catch (_: Exception) {
        null
      }
    }
  }

/**
 * [bytes] in place of [target]'s, all or nothing: written to [temp], forced to the disk ([sync]),
 * then renamed over [target]. The old file is never deleted first: until the rename it is there as
 * it was, and after it the new bytes are on the disk. False when nothing was replaced (the temp
 * goes).
 */
internal fun replaceFileSynced(
  target: File,
  temp: File,
  bytes: ByteArray,
  sync: (FileOutputStream) -> Unit = { it.fd.sync() },
): Boolean =
  try {
    FileOutputStream(temp).use { out ->
      out.write(bytes)
      // MUTATION: no sync — a power cut after the rename leaves a file of zeros in its place.
      sync(out)
    }
    if (temp.renameTo(target)) {
      true
    } else {
      temp.delete()
      false
    }
  } catch (_: IOException) {
    temp.delete()
    false
  }
