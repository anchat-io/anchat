package expo.modules.anchatnotify

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The ring trace's writer, in the debug source set: only a debug build compiles it ([RingTrace]).
 * One line per ring push, the last [RingTrace.KEEP] kept. Never throws.
 */
internal object RingTraceWriter {
  fun append(ctx: Context, outcome: String, reason: String?) {
    synchronized(RingTrace.lock) {
      try {
        val f = RingTrace.file(ctx)
        val lines = RingTrace.read(f)
        val line = JSONObject().put("at_s", System.currentTimeMillis() / 1000).put("outcome", outcome)
        if (reason != null) line.put("reason", reason)
        lines.put(line)
        val kept = JSONArray()
        val from = maxOf(0, lines.length() - RingTrace.KEEP)
        for (i in from until lines.length()) kept.put(lines.get(i))
        f.writeText(kept.toString())
      } catch (_: Exception) {
        // Dropped: the ring goes on whatever the trace does.
      }
    }
  }
}
