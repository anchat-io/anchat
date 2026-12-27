package expo.modules.anchatnotify

import android.content.Context

/**
 * The key-value database the app kept before its phone store (`databases/RKStorage`), removed
 * once its rows were carried and read back from the phone store.
 *
 * Deleted as a database, with its journal and side files: clearing its rows would leave their
 * values on the file's free pages. Reads and removes only; it never writes.
 */
internal object RetiredKeyValueStore {
  private const val NAME = "RKStorage"

  /**
   * Deletes the retired database. True when it was there; false when it was already gone. A
   * database that is still there after the delete is thrown: the carry-over tries again later.
   */
  fun erase(context: Context): Boolean {
    val file = context.getDatabasePath(NAME)
    val existed = file.exists()
    context.deleteDatabase(NAME)
    if (file.exists()) throw IllegalStateException("the retired key-value database is still there")
    return existed
  }
}
