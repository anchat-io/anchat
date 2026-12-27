package expo.modules.anchatntfy

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

/**
 * Long-lived foreground service that holds ONE persistent connection to the
 * user's ntfy topic and turns each incoming message into a system notification.
 *
 * This is the push-RECEIVE path of the APK (the `direct` channel):
 * that build holds no Google code by design (privacy / GrapheneOS), so without
 * this service the gateway publishes to ntfy but the device displays nothing.
 * The service survives background + app-kill (START_STICKY) and reboot
 * (BootReceiver), reconnecting with exponential backoff — the works-everywhere
 * delivery the plan calls for. The Google Play build is woken by FCM instead and
 * never starts it ([BuildChannel], plugins/withPushChannel.js).
 *
 * It is a TRANSPORT only: each message's body goes to [WakeDispatch], which is
 * where a wake becomes a notification, a ring or a headless task.
 *
 * Connection: GET ${baseUrl}/${topic}/json — ntfy's newline-delimited JSON
 * stream. Each line is one JSON object; we act only on event=="message".
 */
class NtfyForegroundService : Service() {

  companion object {
    private const val TAG = "AnchatNtfy"
    const val ACTION_START = "expo.modules.anchatntfy.START"
    const val ACTION_STOP = "expo.modules.anchatntfy.STOP"
    const val EXTRA_BASE_URL = "baseUrl"
    const val EXTRA_TOPIC = "topic"
    const val EXTRA_APP_NAME = "appName"
    const val EXTRA_USER_ID = "userId"

    // NOTE: Android LOCKS a channel's importance + showBadge at first creation;
    // code changes to an existing channel are ignored. The original
    // "anchat_ntfy_service" channel was created IMPORTANCE_LOW + badge, so the
    // ongoing service notification stuck in the status bar with a badge. Bumping
    // the id forces a fresh channel with the intended IMPORTANCE_MIN + no badge
    // (the old one is deleted in createChannels).
    const val SERVICE_CHANNEL_ID = "anchat_ntfy_service_v2"
    const val SERVICE_CHANNEL_ID_LEGACY = "anchat_ntfy_service"
    const val SERVICE_NOTIFICATION_ID = 4040

    /** The stream's reconnect backoff, and a saved config's re-read, at most this long apart. */
    private const val MAX_BACKOFF_MS = 60_000L

    /**
     * The subscription, and with it the account its topic belongs to: the
     * composer opens the directory of the active account only, so a start is
     * never recorded without the account (a stop then start
     * that wrote the topic alone composed every wake after it with no names).
     * The account and the title live with the dispatch ([WakeDispatch]), which
     * the Play build's transport writes too; a stop clears the subscription
     * (`clearConfig`) and leaves them, for they are not the subscription's.
     *
     * Sealed at rest (`push-subscription`, [PhoneRecords]): the topic is this phone's push
     * secret. Called on the main thread by a start: memory at once, the files behind.
     */
    fun persistConfig(ctx: Context, baseUrl: String, topic: String, appName: String, userId: String) {
      PhoneRecords.pushSubscription(ctx).set(PhoneRecords.Subscription(baseUrl, topic, appName).record())
      WakeDispatch.setState(ctx, userId, appName)
    }

    /** The subscription's record goes; the account and the title are the dispatch's and stay. */
    fun clearConfig(ctx: Context) {
      PhoneRecords.pushSubscription(ctx).set(null)
    }

    /**
     * Whether a start with no extras may find everything it subscribes with: the server, the
     * topic and the account the wakes are for. The ONE check for whoever starts the service
     * without them (BootReceiver): false only when the subscription or the account is known to
     * be absent, so a start that would stop at once is not made. Nothing is opened here (the
     * receiver runs on the main thread): a record the Keystore cannot read now counts as "may be
     * there", and the service reads it itself, off the main thread.
     */
    fun hasSavedConfig(ctx: Context): Boolean =
      PhoneRecords.pushSubscription(ctx).mayHold() && PhoneRecords.wakeState(ctx).mayHold()

    @Volatile
    var isRunning: Boolean = false
      private set
  }

  // No read timeout: the ntfy /json stream is long-lived and the connection's
  // own keepalive lines keep it readable. A finite readTimeout proved harmful on
  // this OEM (reception stopped after the change), so we keep the infinite read
  // that worked. Connect timeout stays short so a dead host fails fast.
  private val client: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.SECONDS)
    .retryOnConnectionFailure(true)
    .build()

  private var scope: CoroutineScope? = null
  private var connectJob: Job? = null
  @Volatile private var currentCall: Call? = null
  private var wakeLock: PowerManager.WakeLock? = null

  private var baseUrl: String = ""
  private var topic: String = ""
  private var appName: String = "AnChat"

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    // Behind: the records this process reads on a wake's way are loaded before the first wake.
    PhoneRecords.warm(this)
    createChannels()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopEverything()
      return START_NOT_STICKY
    }
    // The Play build is woken by FCM and holds no connection of its own. Its
    // manifest does not declare this service (plugins/withPushChannel.js), so
    // nothing can start it there; a build that reaches this line anyway was
    // prebuilt wrong, and says so instead of holding a socket and a wake lock.
    if (!BuildChannel.holdsNtfySubscription(this)) {
      Log.e(TAG, "onStartCommand refused: this build's channel is ${BuildChannel.of(this)}, the ntfy subscription is the direct build's")
      stopSelf()
      return START_NOT_STICKY
    }

    // A start from JS carries the whole config in its intent. A start with none (the boot
    // receiver, an update, a restart after the process was killed) reads the saved one, off the
    // main thread, inside the stream's coroutine ([startSaved]), under the default title until then.
    val extras = intent?.hasExtra(EXTRA_TOPIC) == true
    baseUrl = intent?.getStringExtra(EXTRA_BASE_URL) ?: ""
    topic = intent?.getStringExtra(EXTRA_TOPIC) ?: ""
    appName = intent?.getStringExtra(EXTRA_APP_NAME) ?: WakeDispatch.DEFAULT_APP_NAME
    val userId = intent?.getStringExtra(EXTRA_USER_ID) ?: ""

    // FOREGROUND FIRST, whatever comes next. Every start of this service is a
    // `startForegroundService` (the module's start, BootReceiver), and Android
    // kills the app if `startForeground` does not follow, even for a service
    // that stops at once. The check below used to stop before it: unreachable
    // while the topic and the account were saved together, and a crash at the
    // next app update once they were not (seen on a device: "Context.
    // startForegroundService() did not then call Service.startForeground()").
    startForegroundServiceNotification()

    if (!extras) {
      Log.i(TAG, "onStartCommand: subscribing with the saved config")
      acquireWakeLock()
      startSaved()
      isRunning = true
      return START_STICKY
    }

    if (baseUrl.isBlank() || topic.isBlank() || userId.isBlank()) {
      Log.w(TAG, "onStartCommand: nothing to subscribe to (base=${baseUrl.isNotBlank()} topic=${topic.isNotBlank()} account=${userId.isNotBlank()}), stopping")
      stopEverything()
      return START_NOT_STICKY
    }

    // Never the topic or the server's URL: the topic is this phone's push secret.
    Log.i(TAG, "onStartCommand: subscribing")
    persistConfig(this, baseUrl, topic, appName, userId)
    acquireWakeLock()
    startStreaming()
    isRunning = true
    return START_STICKY
  }

  override fun onDestroy() {
    isRunning = false
    currentCall?.cancel()
    connectJob?.cancel()
    scope?.cancel()
    releaseWakeLock()
    super.onDestroy()
  }

  private fun startForegroundServiceNotification() {
    val n: Notification = NotificationStyle.apply(this, NotificationCompat.Builder(this, SERVICE_CHANNEL_ID))
      .setContentTitle(appName)
      .setContentText("Connected for notifications")
      .setOngoing(true)
      .setSilent(true)
      .setShowWhen(false)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setContentIntent(launchAppIntent(null))
      .build()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(SERVICE_NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    } else {
      startForeground(SERVICE_NOTIFICATION_ID, n)
    }
  }

  /**
   * A start with no config in hand: the saved one is read here, off the main thread, then
   * streamed. Three outcomes: a subscription and an account → the stream; either known absent →
   * the service stops; the Keystore failing this once → read again on the stream's own backoff
   * (1 s doubling to 60 s), said by name each time, until it reads or is known gone. Without the
   * wait, a Keystore slow to start after a boot would leave the APK with no pushes until the app
   * is opened.
   */
  private fun startSaved() {
    connectJob?.cancel()
    val s = CoroutineScope(Dispatchers.IO + Job())
    scope = s
    connectJob = s.launch {
      var backoffMs = 1000L
      while (isActive) {
        val subscription = PhoneRecords.pushSubscription(this@NtfyForegroundService)
        val saved = PhoneRecords.Subscription.parse(subscription.get())
        val wake = PhoneRecords.wakeState(this@NtfyForegroundService)
        val userId = WakeDispatch.State.parse(wake.get()).activeUserId
        if (saved != null && userId != null) {
          baseUrl = saved.baseUrl
          topic = saved.topic
          appName = saved.appName
          streamLoop()
          return@launch
        }
        // Known absent: a record read that holds none. One that could not be read is not known.
        if ((subscription.loaded() && saved == null) || (wake.loaded() && userId == null)) {
          Log.w(TAG, "onStartCommand: nothing saved to subscribe to (subscription=${saved != null} account=${userId != null}), stopping")
          withContext(Dispatchers.Main) { stopEverything() }
          return@launch
        }
        Log.w(TAG, "ntfy.subscription_unreadable: read again in ${backoffMs}ms")
        delay(backoffMs)
        backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
      }
    }
  }

  private fun startStreaming() {
    connectJob?.cancel()
    val s = CoroutineScope(Dispatchers.IO + Job())
    scope = s
    connectJob = s.launch { streamLoop() }
  }

  /** The stream, reconnected with backoff for as long as the service runs. */
  private suspend fun streamLoop() {
    var backoffMs = 1000L
    // The first stream of this process may follow anything (a reboot, a
    // killed process): what came meanwhile is caught up once it is open.
    catchUpOnOpen = true
    while (coroutineContext.isActive) {
      try {
        streamOnce()
        // Clean stream end (server closed) — reconnect after a short delay.
        backoffMs = 1000L
      } catch (e: CancellationException) {
        throw e // never swallow cancellation — let the coroutine stop
      } catch (e: Exception) {
        // Network / host error — back off then retry. Never swallow into a
        // permanent dead state: the loop keeps the subscription alive.
        Log.w(TAG, "stream error; reconnecting in ${backoffMs}ms: ${e.javaClass.simpleName}")
        // Wakes published while the stream was down are not replayed (no
        // since=: a replay would ring calls that ended), so the reopened
        // stream pulls the mailbox once instead.
        catchUpOnOpen = true
      }
      if (!coroutineContext.isActive) break
      delay(backoffMs)
      backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
    }
  }

  private suspend fun streamOnce() {
    val url = "${baseUrl.trimEnd('/')}/$topic/json"
    val request = Request.Builder().url(url).get().build()
    // Never the URL: it ends in the topic, this phone's push secret.
    Log.i(TAG, "connecting")
    val call = client.newCall(request)
    currentCall = call
    call.execute().use { response ->
      if (!response.isSuccessful) {
        throw IllegalStateException("ntfy stream HTTP ${response.code}")
      }
      Log.i(TAG, "stream open (HTTP ${response.code})")
      if (catchUpOnOpen) {
        catchUpOnOpen = false
        catchUpMailbox()
      }
      val source = response.body?.source() ?: throw IllegalStateException("no body")
      // Loop on THIS coroutine's active state (cancellation flips it). The
      // blocking readUtf8Line is unblocked on stop by currentCall.cancel().
      while (coroutineContext.isActive) {
        val line = source.readUtf8Line() ?: break // null = stream closed
        if (line.isBlank()) continue
        handleLine(line)
      }
    }
  }

  /**
   * Whether the next stream that opens must pull the mailbox: set for the first
   * stream of the process and after every stream error.
   */
  @Volatile
  private var catchUpOnOpen = false

  /**
   * The stream was down (no network, the push host unreachable) or this is the
   * process's first stream: every deposit wake published meanwhile was lost,
   * and the app behind is woken by nothing else (a Pixel
   * back from airplane mode showed nothing of the five messages that came
   * while it was off until it was opened). One deposit wake for the signed-in
   * account, exactly as if the server had sent it: the mailbox is pulled and
   * what it owes is posted. No account signed in: nothing to pull.
   */
  private fun catchUpMailbox() {
    val user = WakeDispatch.activeUser(this)
    if (user.isNullOrBlank()) {
      Log.i(TAG, "stream reopened: no account signed in, no mailbox to catch up")
      return
    }
    Log.i(TAG, "stream reopened after a gap: the mailbox is pulled once")
    DepositWake.handle(this, user, false, user)
  }

  private fun handleLine(line: String) {
    try {
      val obj = JSONObject(line)
      // ntfy stream events: "open", "keepalive", "message", "poll_request".
      if (obj.optString("event") != "message") return
      val msgId = obj.optString("id", "")
      val body = obj.optString("message", "")

      WakeDispatch.handle(this, WakeTransport.NTFY, body, msgId)
    } catch (e: Exception) {
      // Malformed line OR a notification-post failure — log it (never swallow
      // silently) and keep the stream alive.
      Log.w(TAG, "handleLine failed: ${e.javaClass.simpleName}")
    }
  }

  private fun launchAppIntent(msgId: String?): PendingIntent {
    // Reuse the ONE MainActivity (see AppLaunch). Tapping the persistent FGS
    // notification must NOT spawn a second root (the duplicate-root re-bootstrap).
    val launch = AppLaunch.mainActivityIntent(this)?.apply {
      if (!msgId.isNullOrBlank()) putExtra("anchat_ntfy_msg_id", msgId)
    } ?: Intent()
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    return PendingIntent.getActivity(this, msgId?.hashCode() ?: 0, launch, flags)
  }

  private fun createChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    // Drop the stale LOW+badge channel from earlier builds (its locked settings
    // were why the service notification sat in the status bar with a badge).
    nm.deleteNotificationChannel(SERVICE_CHANNEL_ID_LEGACY)
    val service = NotificationChannel(
      SERVICE_CHANNEL_ID,
      "Background connection",
      NotificationManager.IMPORTANCE_MIN,
    ).apply {
      description = "Keeps AnChat connected for push notifications"
      // IMPORTANCE_MIN keeps the mandatory foreground-service notification out of
      // the status bar (shade only), and no badge so it does not stick a dot on
      // the launcher icon.
      setShowBadge(false)
    }
    nm.createNotificationChannel(service)
    // The channels a wake is posted on are the dispatch's, shared with FCM.
    WakeDispatch.ensureChannels(this)
  }

  private fun acquireWakeLock() {
    if (wakeLock != null) return
    val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "anchat:ntfy").apply {
      setReferenceCounted(false)
      acquire()
    }
  }

  private fun releaseWakeLock() {
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
  }

  private fun stopEverything() {
    isRunning = false
    currentCall?.cancel()
    connectJob?.cancel()
    scope?.cancel()
    releaseWakeLock()
    clearConfig(this)
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }
}
