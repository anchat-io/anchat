package expo.modules.anchatntfy

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat

/**
 * Foreground service that keeps the MICROPHONE (and CAMERA, for video calls)
 * capturing while a call is active and the app is backgrounded.
 *
 * Android 14+ (API 34) blocks microphone/camera capture from the background
 * unless a foreground service of the matching type
 * (FOREGROUND_SERVICE_TYPE_MICROPHONE / _CAMERA) is already running BEFORE
 * getUserMedia acquires the device. Without it a backgrounded call silently
 * loses audio (and a video track goes black) — the WebRTC capture is killed by
 * the OS the moment the app leaves the foreground.
 *
 * Lifecycle: started from JS (CallKeepService.android.startCallMediaService) at
 * media init — at which point the app is foregrounded (outgoing call, or the
 * incoming-call trampoline brought it up), so the FGS start is permitted; it
 * then survives backgrounding. Stopped on call end. One instance per process
 * (a single 1:1 / group call at a time). Mirrors the structure of
 * NtfyForegroundService.
 */
class CallMediaForegroundService : Service() {
  companion object {
    private const val TAG = "AnchatCallMedia"
    const val EXTRA_VIDEO = "anchat_call_media_video"
    private const val CHANNEL_ID = "anchat_call_media_v1"
    private const val NOTIFICATION_ID = 0x0CA1

    fun start(ctx: Context, video: Boolean) {
      val intent = Intent(ctx, CallMediaForegroundService::class.java).apply {
        putExtra(EXTRA_VIDEO, video)
      }
      // startForegroundService obliges us to call startForeground() within ~5s
      // (done in onStartCommand) or the system raises an ANR/crash.
      ctx.startForegroundService(intent)
    }

    fun stop(ctx: Context) {
      ctx.stopService(Intent(ctx, CallMediaForegroundService::class.java))
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  /**
   * The app was swiped away from Recents during the call. The service is not stopped with the
   * task (`stopWithTask` defaults to false), so the process and its JavaScript live on: the
   * call is ended there as a hang-up (CallManager.endedByTaskRemoval), which sends its leave and
   * stops this service. Not stopped here: the leave must go out first. With no JavaScript to
   * hear it, the call told to the system is ended here, so no phone call stays held under it.
   */
  override fun onTaskRemoved(rootIntent: Intent?) {
    if (!CallTaskRemoved.dispatch()) CallTelecom.closeAny("task_removed_no_js")
    super.onTaskRemoved(rootIntent)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val video = intent?.getBooleanExtra(EXTRA_VIDEO, false) ?: false
    createChannel()

    // Microphone is always needed (audio capture); camera is added only for a
    // video call that is capturing now. Deliberately NOT phoneCall: that FGS type
    // demands MANAGE_OWN_CALLS / a ConnectionService on API 34+ (would throw a
    // SecurityException on GrapheneOS), and microphone is necessary + sufficient
    // to keep WebRTC audio alive in the background.
    var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    if (video) {
      type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
    }

    try {
      startForeground(NOTIFICATION_ID, buildNotification(video), type)
      Log.i(TAG, "call-media FGS started video=$video")
    } catch (e: Exception) {
      // e.g. ForegroundServiceStartNotAllowedException when the start raced the
      // app going to the background without an exemption, or a SecurityException
      // if the camera/mic runtime permission isn't granted. Don't crash the
      // call — the OS audio session may still work; log so a "no audio/black
      // video in background" report is diagnosable.
      Log.w(TAG, "startForeground failed: ${e.javaClass.simpleName}")
      stopSelf()
    }
    // Do NOT restart if the system kills us — the call is gone by then; JS
    // restarts the service on the next call.
    return START_NOT_STICKY
  }

  // No content intent, deliberately: tapping
  // it does not return to the call. A call minimised on a locked phone sends the task back
  // (KeyguardCallGrant); the way back is the system's unlock, then the app (the App Lock per its
  // setting), then the mini player.
  private fun buildNotification(video: Boolean): Notification {
    return NotificationStyle.apply(this, NotificationCompat.Builder(this, CHANNEL_ID))
      .setContentTitle("AnChat")
      .setContentText(if (video) "Video call in progress" else "Call in progress")
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .build()
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (nm.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "Ongoing call",
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      description = "Keeps the microphone and camera active during a call"
      setShowBadge(false)
    }
    nm.createNotificationChannel(channel)
  }
}
