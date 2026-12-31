package expo.modules.t3livevoice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import expo.modules.kotlin.Promise

class LiveVoiceService : Service() {
  private var request: StartRequest? = null
  private var audio: LiveVoiceAudio? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var peer: LiveVoicePeer? = null
  private var streaming: StreamingVoiceAudio? = null
  private var ready = false
  private var held = false
  private val microphoneMute = Mute { isOn ->
    streaming?.setMicrophoneMuted(isOn)
    peer?.setMicrophoneMuted(isOn)
    updateNotification()
  }

  /** Only on the streaming engine, as Codex makes the voice of the other calls. */
  private val repliesMute = Mute { isOn ->
    streaming?.setMuted(isOn)
    updateNotification()
  }
  private var reconnecting = false
  private var liveSince = 0L

  /** The name of the thread that the call is on, which only JavaScript knows. */
  private var thread: String? = null

  /**
   * The old one stays with who switched it off or changed what it shows on the lock screen, as an
   * app cannot give that choice to another channel.
   */
  private val channelId by lazy {
    val notifications = getSystemService(NotificationManager::class.java)
    val old = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      notifications.getNotificationChannel(OLD_CHANNEL_ID)
    } else null
    if (old == null) return@lazy CHANNEL_ID
    val isChosen = old.importance == NotificationManager.IMPORTANCE_NONE ||
      old.lockscreenVisibility != VISIBILITY_NO_OVERRIDE
    if (isChosen) return@lazy OLD_CHANNEL_ID
    notifications.deleteNotificationChannel(OLD_CHANNEL_ID)
    CHANNEL_ID
  }
  private val main = Handler(Looper.getMainLooper())
  private var notifiedAt = 0L
  private val notifyChange = Runnable {
    val current = request ?: return@Runnable
    notifiedAt = SystemClock.uptimeMillis()
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(current))
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val id = intent?.data?.lastPathSegment
    when (intent?.action) {
      START -> {
        val next = pending?.takeIf { it.id == id }
        if (next != null) startCall(next) else if (request == null) stopSelf(startId)
      }
      END -> if (request?.id == id) finishCall("end")
      RESUME -> if (request?.id == id) {
        request?.emit?.invoke(if (setHeld(false)) "resume" else "focus-unavailable")
      }
      // At once, as nothing said from here on may leave the phone.
      MUTE -> if (request?.id == id) {
        microphoneMute.setUnheard()
        request?.emit?.invoke(MUTE)
      }
      MUTE_REPLIES -> if (request?.id == id) {
        repliesMute.setUnheard()
        request?.emit?.invoke(MUTE_REPLIES)
      }
      // Only through JavaScript, which has the order of all that the user pressed.
      UNMUTE, UNMUTE_REPLIES -> if (request?.id == id) request?.emit?.invoke(intent.action!!)
    }
    return START_NOT_STICKY
  }

  private fun startCall(next: StartRequest) {
    pending = null
    request = next
    thread = next.labels["thread"]
    active = this
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        // With a lower importance, Android leaves the call out of the lock screen.
        getSystemService(NotificationManager::class.java).createNotificationChannel(
          NotificationChannel(
            channelId, next.labels.getValue("title"), NotificationManager.IMPORTANCE_DEFAULT,
          ).apply { setSound(null, null) },
        )
      }
      val notification = notification(next)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      check(!next.cancelled) { "The call ended." }
      val session = LiveVoiceAudio(this, ::interrupted)
      audio = session
      check(session.acquire()) { "Could not acquire call audio focus." }
      wakeLock = getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:live-voice")
        .apply { acquire() }
      next.promise.resolve(null)
    } catch (error: Exception) {
      next.promise.reject("ERR_LIVE_VOICE_SERVICE", error.message, error)
      finishCall()
    }
  }

  internal fun createOffer(promise: Promise) {
    check(peer == null)
    val connection = LiveVoicePeer(applicationContext, ::onPeerEvent)
    peer = connection
    connection.setMicrophoneMuted(microphoneMute.isOn)
    connection.createOffer(held, promise)
  }

  /** A call on the streaming engine has this in place of a peer. */
  internal fun openStreaming(
    report: (Map<String, Any>) -> Unit,
    onClosed: () -> Unit,
  ): StreamingVoiceAudio {
    check(streaming == null)
    val onFailed: () -> Unit = { main.post { if (streaming != null) onPeerEvent("failed") } }
    return StreamingVoiceAudio(report, onFailed, onClosed).also { streaming = it }
  }

  internal fun setLocalDescription(sdp: String, promise: Promise) =
    checkNotNull(peer).setLocalDescription(sdp, promise)

  internal fun gatherLocalDescription(promise: Promise) =
    checkNotNull(peer).gatherLocalDescription(promise)

  internal fun setRemoteDescription(sdp: String, promise: Promise) =
    checkNotNull(peer).setRemoteDescription(sdp, promise)

  internal fun send(message: String) = peer?.send(message)

  internal fun setPlaybackMuted(muted: Boolean) = peer?.setPlaybackMuted(muted)

  /** These come from JavaScript, on its own thread in a call on the streaming engine. */
  internal fun setMicrophoneMuted(muted: Boolean) = microphoneMute.set(muted)

  internal fun onMuteHeard() = microphoneMute.onHeard()

  internal fun setRepliesMuted(muted: Boolean) = repliesMute.set(muted)

  internal fun onRepliesMuteHeard() = repliesMute.onHeard()

  internal fun setThread(name: String) {
    if (thread == name) return
    thread = name
    updateNotification()
  }

  internal fun getMicrophoneLevel(promise: Promise) {
    val connection = peer
    if (!ready || held || connection == null) promise.resolve(0)
    else connection.getMicrophoneLevel(promise)
  }

  internal fun getPlaybackLevel(promise: Promise) {
    val connection = peer
    if (!ready || held || reconnecting || connection == null) promise.resolve(null)
    else connection.getPlaybackLevel(promise)
  }

  internal fun setReady() {
    if (!ready) liveSince = System.currentTimeMillis()
    ready = true
    updateNotification()
  }

  internal fun setReconnecting(value: Boolean) {
    reconnecting = value
    updateNotification()
  }

  internal fun setHeld(value: Boolean): Boolean {
    if (!ready) return false
    if (held == value) return true
    if (!value && audio?.acquire() != true) return false
    held = value
    peer?.setHeld(held)
    streaming?.setHeld(held)
    if (held) audio?.release()
    updateNotification()
    return true
  }

  private fun interrupted() {
    if (!ready) finishCall("interrupted")
    else if (!held && setHeld(true)) request?.emit?.invoke("hold")
  }

  private fun onPeerEvent(event: String) {
    if (event == "failed") {
      finishCall(event)
      return
    }
    if (event == "connected" || event == "reconnecting") setReconnecting(event == "reconnecting")
    request?.emit?.invoke(event)
  }

  /** Android drops what comes more often than about five times a second, and with it the last state. */
  internal fun updateNotification() {
    main.removeCallbacks(notifyChange)
    main.postAtTime(notifyChange, maxOf(SystemClock.uptimeMillis(), notifiedAt + NOTIFY_INTERVAL_MS))
  }

  /** The thread's name can be private. Android shows the public version to who hides such content. */
  private fun notification(current: StartRequest): Notification {
    val title = current.labels.getValue("title")
    return builder(current, thread ?: title)
      .setContentText(status(current))
      .setVisibility(Notification.VISIBILITY_PRIVATE)
      .setPublicVersion(builder(current, title).build())
      .build()
  }

  /** Only what is known here, as JavaScript can sleep behind a locked screen. */
  private fun status(current: StartRequest): String {
    val label = when {
      held -> "held"
      reconnecting -> "reconnecting"
      !ready -> "connecting"
      microphoneMute.isOn -> "muted"
      else -> "unmuted"
    }
    return current.labels[label] ?: current.labels.getValue("live")
  }

  private fun builder(current: StartRequest, name: String): Notification.Builder {
    val openApp = packageManager.getLaunchIntentForPackage(packageName)
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, channelId).setForegroundServiceBehaviorCompat()
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    builder.setSmallIcon(R.drawable.t3_live_voice_notification)
      .setContentTitle(name)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(Notification.CATEGORY_CALL)
      .setShowWhen(ready)
      .setUsesChronometer(ready)
      .setWhen(liveSince)

    if (openApp != null) {
      builder.setContentIntent(
        PendingIntent.getActivity(this, 0, openApp, PendingIntent.FLAG_IMMUTABLE),
      )
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setStyle(
        Notification.CallStyle.forOngoingCall(
          Person.Builder()
            .setName(name)
            .setIcon(Icon.createWithResource(this, R.drawable.t3_live_voice_avatar))
            .build(),
          actionIntent(current, END),
        ),
      )
    } else {
      addAction(builder, current, END, R.drawable.t3_live_voice_notification)
    }
    if (ready) {
      if (held) {
        addAction(builder, current, RESUME, R.drawable.t3_live_voice_resume)
        return builder
      }
      if (microphoneMute.isOn) addAction(builder, current, UNMUTE, R.drawable.t3_live_voice_microphone_off)
      else addAction(builder, current, MUTE, R.drawable.t3_live_voice_microphone)
      if (streaming == null) return builder
      if (repliesMute.isOn) addAction(builder, current, UNMUTE_REPLIES, R.drawable.t3_live_voice_replies_off)
      else addAction(builder, current, MUTE_REPLIES, R.drawable.t3_live_voice_replies)
    }
    return builder
  }

  private fun Notification.Builder.setForegroundServiceBehaviorCompat(): Notification.Builder =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    } else this

  private fun addAction(
    builder: Notification.Builder,
    current: StartRequest,
    action: String,
    icon: Int,
  ) {
    // JavaScript that is older than this has no name for it, and does not know its event.
    val label = current.labels[action] ?: return
    builder.addAction(
      Notification.Action.Builder(
        Icon.createWithResource(this, icon),
        label,
        actionIntent(current, action),
      ).build(),
    )
  }

  private fun actionIntent(current: StartRequest, action: String): PendingIntent =
    PendingIntent.getService(
      this, 0, intent(this, current.id, action), PendingIntent.FLAG_IMMUTABLE,
    )

  private fun releaseCall(event: String? = null) {
    val previous = request ?: return
    request = null
    main.removeCallbacks(notifyChange)
    if (active === this) active = null
    try {
      peer?.close()
      streaming?.close()
    } finally {
      peer = null
      streaming = null
      try {
        audio?.release()
      } finally {
        audio = null
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        ready = false
        held = false
        microphoneMute.reset()
        repliesMute.reset()
        reconnecting = false
        thread = null
        if (event != null) previous.emit(event)
      }
    }
  }

  private fun finishCall(event: String? = null) {
    try {
      releaseCall(event)
    } finally {
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  override fun onTaskRemoved(rootIntent: Intent?) = finishCall("end")

  override fun onDestroy() {
    try {
      // The system stopped the service, so nobody ended the call.
      releaseCall("failed")
    } finally {
      super.onDestroy()
    }
  }

  /**
   * The notification mutes at once and then tells JavaScript, which can sleep. Until that has heard
   * of it, what it unmutes is from before.
   */
  private class Mute(private val apply: (Boolean) -> Unit) {
    var isOn = false
      private set
    private var unheard = 0

    @Synchronized
    fun set(value: Boolean) {
      if (!value && unheard > 0) return
      isOn = value
      apply(value)
    }

    @Synchronized
    fun setUnheard() {
      unheard += 1
      set(true)
    }

    @Synchronized
    fun onHeard() {
      unheard -= 1
    }

    @Synchronized
    fun reset() {
      isOn = false
      unheard = 0
    }
  }

  private class StartRequest(
    val id: String,
    val labels: Map<String, String>,
    val promise: Promise,
    val emit: (String) -> Unit,
    var cancelled: Boolean = false,
  )

  companion object {
    private const val CHANNEL_ID = "t3-voice-call"
    private const val OLD_CHANNEL_ID = "t3-live-voice"

    /** What a channel's visibility is that the user has not changed. */
    private const val VISIBILITY_NO_OVERRIDE = -1000
    private const val NOTIFICATION_ID = 0x5433
    private const val NOTIFY_INTERVAL_MS = 500L
    private const val START = "start"
    private const val RESUME = "resume"
    private const val MUTE = "mute"
    private const val UNMUTE = "unmute"
    private const val MUTE_REPLIES = "mute-replies"
    private const val UNMUTE_REPLIES = "unmute-replies"
    private const val END = "end"

    // Framework service callbacks and Expo bridge operations are confined to the main looper.
    private var pending: StartRequest? = null
    private var active: LiveVoiceService? = null

    private fun intent(context: Context, id: String, action: String) =
      Intent(context, LiveVoiceService::class.java)
        .setAction(action)
        .setData(Uri.Builder().scheme("t3-live-voice").appendPath(id).build())

    internal fun start(
      context: Context,
      id: String,
      labels: Map<String, String>,
      promise: Promise,
      emit: (String) -> Unit,
    ) {
      check(pending == null && active == null) { "A call is already open." }
      pending = StartRequest(id, labels, promise, emit)
      try {
        val intent = intent(context, id, START)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
        else context.startService(intent)
      } catch (error: Exception) {
        pending = null
        throw error
      }
    }

    internal fun call(id: String): LiveVoiceService? = active?.takeIf { it.request?.id == id }

    internal fun requireCall(id: String): LiveVoiceService =
      checkNotNull(call(id)) { "The call ended." }

    internal fun stop(id: String) {
      pending?.takeIf { it.id == id }?.cancelled = true
      call(id)?.finishCall()
    }
  }
}
