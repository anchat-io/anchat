package expo.modules.anchatnotify

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * What the last ring pushes on this phone came to, for the app to log: a ring that did not ring
 * is otherwise indistinguishable from a push that never came.
 *
 * One line per ring push (phase start), `{at_s, outcome}` (`reason` beside `ring.unopened`), the
 * last [KEEP] kept. The outcome is the name the ring handler logs (`rang`, `ring.stale`,
 * `ring.clock_skew`, `ring.unopened`, `ring.unopened_locked`, `push.tag_unknown`,
 * `not_active_account`); the reason is a fixed word. No id, no name, no tag ever goes in.
 *
 * Kept in device-protected storage: a ring before the first unlock since boot is traced too, and
 * nothing in it needs keeping from anyone. A failed write is dropped: the trace never holds up a
 * ring.
 */
object RingTrace {
  const val KEEP = 20
  private const val FILE = "ring-trace.json"
  private val lock = Any()

  private fun file(ctx: Context): File =
    File(ctx.createDeviceProtectedStorageContext().noBackupFilesDir, FILE)

  /** Appends one outcome. Never throws. */
  fun append(ctx: Context, outcome: String, reason: String? = null) {
    synchronized(lock) {
      try {
        val f = file(ctx)
        val lines = read(f)
        val line = JSONObject().put("at_s", System.currentTimeMillis() / 1000).put("outcome", outcome)
        if (reason != null) line.put("reason", reason)
        lines.put(line)
        val kept = JSONArray()
        val from = maxOf(0, lines.length() - KEEP)
        for (i in from until lines.length()) kept.put(lines.get(i))
        f.writeText(kept.toString())
      } catch (_: Exception) {
        // Dropped: the ring goes on whatever the trace does.
      }
    }
  }

  /** The lines kept so far, oldest first; the file is emptied. */
  fun take(ctx: Context): List<Map<String, Any>> {
    synchronized(lock) {
      val f = file(ctx)
      val lines = try {
        read(f)
      } catch (_: Exception) {
        JSONArray()
      }
      f.delete()
      val out = ArrayList<Map<String, Any>>(lines.length())
      for (i in 0 until lines.length()) {
        val o = lines.optJSONObject(i) ?: continue
        val m = HashMap<String, Any>()
        m["at_s"] = o.optLong("at_s")
        m["outcome"] = o.optString("outcome")
        if (o.has("reason")) m["reason"] = o.optString("reason")
        out.add(m)
      }
      return out
    }
  }

  private fun read(f: File): JSONArray {
    if (!f.exists()) return JSONArray()
    return try {
      JSONArray(f.readText())
    } catch (_: Exception) {
      JSONArray()
    }
  }
}
