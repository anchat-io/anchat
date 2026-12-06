package expo.modules.anchatntfy

import android.app.Activity
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.net.Uri
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import androidx.core.graphics.drawable.RoundedBitmapDrawableFactory
import android.widget.TextView
import com.facebook.react.bridge.ReactContext
import com.oney.WebRTCModule.EglUtils
import com.oney.WebRTCModule.WebRTCModule
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack

/**
 * Native Picture-in-Picture overlay for an active call.
 *
 * WHY native (not React): in Android PiP the Activity is PAUSED, and React
 * Native does NOT reliably re-render or composite while paused — the JS-driven
 * call duration froze and RN content showed white before painting. This is a
 * hard limit of "shrink the RN Activity into PiP". Production call apps
 * render the PiP content NATIVELY for this reason.
 *
 * This overlay is a plain Android View tree added on top of the Activity's
 * content, composited by Android directly (no RN render thread):
 *  - When the remote peer has a live video track → a dedicated
 *    [SurfaceViewRenderer] bound to that track. Crucially, a SurfaceViewRenderer
 *    runs its OWN GPU render thread that pushes WebRTC frames straight to the
 *    surface, INDEPENDENT of the RN/UI thread — so it keeps painting while the
 *    Activity is paused in PiP (this is exactly why the RN WebRTCView whited out
 *    and a native renderer does not).
 *  - Otherwise (audio call / camera off / video not yet flowing) → an opaque
 *    avatar column (circular initials + name + a Handler-driven duration timer
 *    that keeps ticking while paused).
 *
 * Tapping the PiP expands the Activity to fullscreen, where the normal RN call
 * UI renders; the listener hides this overlay then.
 *
 * Lifecycle: arm() on call connect (builds the overlay, GONE, stores the remote
 * stream URL); setStreamUrl() when the remote stream changes mid-call;
 * show()/hide() from the PiP-mode listener; disarm() on call end.
 */
object PipOverlay {
  private var overlay: FrameLayout? = null
  private var hostActivity: Activity? = null
  private var reactContext: ReactContext? = null
  private var streamUrl: String? = null
  // Remote VideoTrack resolved OFF the PiP-transition hot path (in arm/setStreamUrl,
  // which run on JS events, not during the PiP enter/leave animation). Resolving
  // calls WebRTCModule.getStreamForReactTag, which blocks the caller on the WebRTC
  // executor — doing that inside show()/hide() risked stalling the PiP transition.
  private var resolvedTrack: VideoTrack? = null

  private var avatarColumn: View? = null
  private var timerView: TextView? = null

  // The shown person (AnChat): their name and, when the app
  // holds it, their picture as a decrypted local file. Kept across arm() so a
  // placeholder handed before the overlay exists is drawn when it is built.
  private var placeholderName: String? = null
  private var placeholderPath: String? = null

  // Native WebRTC video renderer (created lazily when a video track is present).
  private var videoContainer: FrameLayout? = null
  private var videoRenderer: SurfaceViewRenderer? = null
  private var boundTrack: VideoTrack? = null

  // Elapsed base in SystemClock.elapsedRealtime() terms (monotonic, immune to
  // wall-clock changes). Derived from the JS-provided startedAtMs at arm time.
  private var baseElapsedMs: Long = 0
  private val handler = Handler(Looper.getMainLooper())
  private val tick =
    object : Runnable {
      override fun run() {
        updateTimer()
        handler.postDelayed(this, 1000)
      }
    }

  @Synchronized
  fun arm(
    activity: Activity,
    name: String,
    startedAtMs: Long,
    streamUrl: String?,
    reactContext: ReactContext?,
  ) {
    // Re-arm against a DIFFERENT Activity (mid-call Activity recreation — a known
    // GrapheneOS failure mode) → tear down the overlay built against the old,
    // dead Activity first, so we rebuild + attach to the live one. Otherwise the
    // overlay stays parented to the destroyed Activity and never shows.
    if (hostActivity != null && hostActivity !== activity) {
      disarm()
    }
    hostActivity = activity
    this.reactContext = reactContext
    this.streamUrl = streamUrl
    // Resolve the track now (off the PiP-transition path) so show() never blocks.
    resolvedTrack = resolveRemoteVideoTrack()
    // Convert the wall-clock start into a monotonic base: elapsed since start.
    val elapsedSinceStart = (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0)
    baseElapsedMs = SystemClock.elapsedRealtime() - elapsedSinceStart

    if (overlay == null) {
      overlay = buildOverlay(activity)
    }
    setName(placeholderName ?: name)
    applyPicture()
    val content = activity.findViewById<ViewGroup>(android.R.id.content) ?: return
    if (overlay?.parent == null) {
      content.addView(
        overlay,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
    }
    // arm() is posted to the main looper (async), while the PiP-mode listener
    // calls show() synchronously. If PiP was entered in the gap, show() already
    // ran on a then-null overlay and no-op'd → blank window. Self-show here
    // if we're already in PiP; otherwise stay hidden until the next enter.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInPictureInPictureMode) {
      show()
    } else {
      overlay?.visibility = View.GONE
    }
  }

  /** Update the remote-stream react tag mid-call (e.g. audio→video upgrade). */
  @Synchronized
  fun setStreamUrl(url: String?) {
    streamUrl = url
    // Resolve here (a JS-event path, not a PiP transition) and cache the track.
    resolvedTrack = resolveRemoteVideoTrack()
    // If we're currently shown (in PiP), re-evaluate video vs avatar now so a
    // track that started after PiP-enter gets picked up.
    if (overlay?.visibility == View.VISIBLE) {
      renderVideoOrAvatar()
    }
  }

  /**
   * The person the window shows while it has no video: their name (the
   * initials) and their picture, a decrypted local file the app holds, or null
   * for the initials. Called again when the picture arrives.
   */
  @Synchronized
  fun setPlaceholder(name: String, picturePath: String?) {
    placeholderName = name
    placeholderPath = picturePath
    setName(name)
    applyPicture()
  }

  /** The picture over the initials when one is set and decodes; the initials otherwise. */
  private fun applyPicture() {
    val o = overlay ?: return
    val act = hostActivity ?: return
    val picture = o.findViewWithTag<ImageView>("pip_picture") ?: return
    val initials = o.findViewWithTag<TextView>("pip_initials") ?: return
    val path = placeholderPath?.let { p -> if (p.startsWith("file:")) Uri.parse(p).path else p }
    // Decoded now, into memory: the window keeps the bitmap, not the file.
    val bitmap = path?.let { BitmapFactory.decodeFile(it) }
    if (bitmap == null) {
      picture.setImageDrawable(null)
      picture.visibility = View.GONE
      initials.visibility = View.VISIBLE
      return
    }
    val round = RoundedBitmapDrawableFactory.create(act.resources, bitmap)
    round.isCircular = true
    picture.setImageDrawable(round)
    picture.visibility = View.VISIBLE
    initials.visibility = View.GONE
  }

  @Synchronized
  fun show() {
    val o = overlay ?: return
    o.bringToFront()
    o.visibility = View.VISIBLE
    renderVideoOrAvatar()
    handler.removeCallbacks(tick)
    updateTimer()
    handler.postDelayed(tick, 1000)
  }

  @Synchronized
  fun hide() {
    overlay?.visibility = View.GONE
    handler.removeCallbacks(tick)
    // Do NOT release the renderer here. SurfaceViewRenderer.release() blocks the
    // calling thread while it joins its GL render thread; calling it on the main
    // thread on every PiP→fullscreen transition froze the UI (the "it freezes when
    // I enlarge / reopen fullscreen" hang). The renderer stays alive across
    // show/hide (its surface is destroyed/recreated by the SurfaceHolder as the
    // view goes GONE/VISIBLE; the sink stays bound) and is released once in
    // disarm() at call end. While GONE it doesn't draw, so no GPU waste matters.
  }

  @Synchronized
  fun disarm() {
    handler.removeCallbacks(tick)
    detachVideo()
    val o = overlay
    val parent = o?.parent as? ViewGroup
    parent?.removeView(o)
    overlay = null
    timerView = null
    avatarColumn = null
    videoContainer = null
    hostActivity = null
    reactContext = null
    streamUrl = null
    resolvedTrack = null
    placeholderName = null
    placeholderPath = null
  }

  /** Show the live remote video if available, else the avatar column. */
  private fun renderVideoOrAvatar() {
    // Use the cached track (resolved off the transition path) — never resolve
    // here, so show()/hide() can't block on the WebRTC executor.
    val track = resolvedTrack
    val r = if (track != null) ensureRenderer() else null
    if (track != null && r != null) {
      if (boundTrack !== track) {
        // Teardown of the old sink is best-effort (native races on swap); the
        // new bind is NOT swallowed — a failure there is a real bug and must
        // surface rather than leave a silently-black pane.
        boundTrack?.let { old -> runCatching { old.removeSink(r) } }
        track.addSink(r)
        boundTrack = track
      }
      videoContainer?.visibility = View.VISIBLE
      avatarColumn?.visibility = View.GONE
    } else {
      // No track, or the renderer couldn't be initialized yet (EGL not ready) →
      // show the avatar. We do NOT cache a half-built renderer, so the next
      // render pass (show()/setStreamUrl on the next remote-stream event) retries.
      detachVideo()
      videoContainer?.visibility = View.GONE
      avatarColumn?.visibility = View.VISIBLE
    }
  }

  private fun resolveRemoteVideoTrack(): VideoTrack? {
    val ctx = reactContext ?: return null
    val url = streamUrl ?: return null
    val module = ctx.getNativeModule(WebRTCModule::class.java) ?: return null
    val stream = module.getStreamForReactTag(url) ?: return null
    return stream.videoTracks.firstOrNull()
  }

  /**
   * Returns a ready (init'd, attached) renderer, or null if it can't be built
   * yet (no activity/container, or the shared EGL context isn't available). We
   * NEVER cache a renderer that wasn't init'd — an un-init'd SurfaceViewRenderer
   * silently drops frames (black pane forever); returning null makes the caller
   * fall back to the avatar and retry on the next render pass.
   */
  private fun ensureRenderer(): SurfaceViewRenderer? {
    videoRenderer?.let { return it }
    val act = hostActivity ?: return null
    val container = videoContainer ?: return null
    val egl = EglUtils.getRootEglBaseContext() ?: return null
    val r = SurfaceViewRenderer(act)
    try {
      r.init(egl, null)
    } catch (_: Exception) {
      runCatching { r.release() }
      return null
    }
    // Render ABOVE the app's other SurfaceViews. Without this our remote-video
    // SurfaceView sits at the default z-order — the SAME hardware layer as the
    // RN call UI's local self-view (also a SurfaceView) — and the RN one wins,
    // so the PiP showed YOU instead of the peer. (The opaque FrameLayout bg is a
    // View-layer draw and can't occlude a SurfaceView's compositor hole.)
    r.setZOrderMediaOverlay(true)
    r.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
    r.setEnableHardwareScaler(true)
    container.addView(
      r,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )
    videoRenderer = r
    return r
  }

  private fun detachVideo() {
    val r = videoRenderer
    boundTrack?.let { t -> r?.let { runCatching { t.removeSink(it) } } }
    boundTrack = null
    if (r != null) {
      (r.parent as? ViewGroup)?.removeView(r)
      runCatching { r.release() }
    }
    videoRenderer = null
  }

  private fun updateTimer() {
    val tv = timerView ?: return
    val secs = ((SystemClock.elapsedRealtime() - baseElapsedMs) / 1000).coerceAtLeast(0)
    val h = secs / 3600
    val m = (secs % 3600) / 60
    val s = secs % 60
    tv.text = if (h > 0) String.format("%d:%02d:%02d", h, m, s) else String.format("%02d:%02d", m, s)
  }

  private fun setName(name: String) {
    val o = overlay ?: return
    val initialsView = o.findViewWithTag<TextView>("pip_initials")
    val nameView = o.findViewWithTag<TextView>("pip_name")
    initialsView?.text = initialsOf(name)
    nameView?.text = name
    updateTimer()
  }

  private fun initialsOf(name: String): String {
    val parts = name.trim().split(Regex("\\s+")).filter { it.isNotBlank() }
    return when {
      parts.isEmpty() -> "?"
      parts.size == 1 -> parts[0].take(1).uppercase()
      else -> (parts[0].take(1) + parts[1].take(1)).uppercase()
    }
  }

  private fun dp(activity: Activity, value: Float): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value,
      activity.resources.displayMetrics,
    ).toInt()

  private fun buildOverlay(activity: Activity): FrameLayout {
    val root = FrameLayout(activity)
    root.setBackgroundColor(Color.parseColor("#0B0B14"))
    root.isClickable = false
    root.isFocusable = false

    // Live-video layer (full bleed, shown only when a remote video track exists).
    val video = FrameLayout(activity)
    video.setBackgroundColor(Color.BLACK)
    video.visibility = View.GONE
    root.addView(
      video,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )
    videoContainer = video

    // Avatar layer (initials + name + duration) for audio / camera-off.
    val column = LinearLayout(activity)
    column.orientation = LinearLayout.VERTICAL
    column.gravity = Gravity.CENTER
    val columnParams =
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      )
    columnParams.gravity = Gravity.CENTER

    val avatar = TextView(activity)
    avatar.tag = "pip_initials"
    avatar.gravity = Gravity.CENTER
    avatar.setTextColor(Color.WHITE)
    avatar.setTextSize(TypedValue.COMPLEX_UNIT_SP, 26f)
    val circle = GradientDrawable()
    circle.shape = GradientDrawable.OVAL
    circle.setColor(Color.parseColor("#2A2A40"))
    avatar.background = circle
    val avatarSize = dp(activity, 72f)
    // The initials and the picture share one slot: the picture, when the app
    // handed one that decodes, covers the initials (applyPicture).
    val avatarSlot = FrameLayout(activity)
    avatarSlot.addView(avatar, FrameLayout.LayoutParams(avatarSize, avatarSize))
    val picture = ImageView(activity)
    picture.tag = "pip_picture"
    picture.scaleType = ImageView.ScaleType.CENTER_CROP
    picture.visibility = View.GONE
    avatarSlot.addView(picture, FrameLayout.LayoutParams(avatarSize, avatarSize))
    val avatarParams = LinearLayout.LayoutParams(avatarSize, avatarSize)
    avatarParams.bottomMargin = dp(activity, 10f)
    avatarParams.gravity = Gravity.CENTER_HORIZONTAL
    column.addView(avatarSlot, avatarParams)

    val nameView = TextView(activity)
    nameView.tag = "pip_name"
    nameView.gravity = Gravity.CENTER
    nameView.setTextColor(Color.WHITE)
    nameView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
    nameView.maxLines = 1
    column.addView(nameView)

    val timer = TextView(activity)
    timer.gravity = Gravity.CENTER
    timer.setTextColor(Color.parseColor("#9CA3AF"))
    timer.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
    column.addView(timer)
    timerView = timer

    root.addView(column, columnParams)
    avatarColumn = column
    return root
  }
}
