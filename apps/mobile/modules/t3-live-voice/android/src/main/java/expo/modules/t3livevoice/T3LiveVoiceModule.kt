package expo.modules.t3livevoice

import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.launch

class T3LiveVoiceModule : Module() {
  private var callId: String? = null
  @Volatile private var streaming: StreamingVoiceAudio? = null

  /** The call that `streaming` belongs to. */
  @Volatile private var streamingCall: LiveVoiceService? = null

  override fun definition() = ModuleDefinition {
    Name("T3LiveVoice")
    Events("onCallEvent", "onStreamingAudio")

    OnCreate {
      appContext.reactContext?.let(LiveVoiceCrashStore::install)
    }

    Function("readLastCrash") {
      appContext.reactContext?.let(LiveVoiceCrashStore::read)
    }

    Function("clearLastCrash") {
      appContext.reactContext?.let(LiveVoiceCrashStore::clear)
      Unit
    }

    AsyncFunction("start") { id: String, labels: Map<String, String>, promise: Promise ->
      val activity = requireNotNull(appContext.currentActivity)
      LiveVoiceService.start(activity, id, labels, promise) { event ->
        sendEvent("onCallEvent", mapOf("id" to id, "event" to event))
      }
      callId = id
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("createOffer") { id: String, promise: Promise ->
      LiveVoiceService.requireCall(id).createOffer(promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setLocalDescription") { id: String, sdp: String, promise: Promise ->
      LiveVoiceService.requireCall(id).setLocalDescription(sdp, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("gatherLocalDescription") { id: String, promise: Promise ->
      LiveVoiceService.requireCall(id).gatherLocalDescription(promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setRemoteDescription") { id: String, sdp: String, promise: Promise ->
      LiveVoiceService.requireCall(id).setRemoteDescription(sdp, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("sendRealtimeEvent") { id: String, message: String ->
      LiveVoiceService.call(id)?.send(message)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setPlaybackMuted") { id: String, muted: Boolean ->
      LiveVoiceService.call(id)?.setPlaybackMuted(muted)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setMicrophoneMuted") { id: String, muted: Boolean ->
      LiveVoiceService.call(id)?.setMicrophoneMuted(muted)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("getMicrophoneLevel") { id: String, promise: Promise ->
      val call = LiveVoiceService.call(id)
      if (call == null) promise.resolve(0)
      else call.getMicrophoneLevel(promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("getPlaybackLevel") { id: String, promise: Promise ->
      val call = LiveVoiceService.call(id)
      if (call == null) promise.resolve(null)
      else call.getPlaybackLevel(promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("startStreaming") { id: String ->
      var endTimers = {}
      val call = LiveVoiceService.requireCall(id)
      streaming = call.openStreaming(
        report = { sendEvent("onStreamingAudio", it) },
        onClosed = {
          streaming = null
          streamingCall = null
          endTimers()
        },
      )
      streamingCall = call
      endTimers = keepTimersRunning()
    }.runOnQueue(Queues.MAIN)

    // These run on the JavaScript thread, as audio must not wait for the main one.
    Function("playReply") { replyId: String, pcm: ByteArray -> streaming?.play(replyId, pcm) }
    Function("finishReply") { replyId: String -> streaming?.finish(replyId) }
    Function("dropReplies") { replyIds: List<String> -> streaming?.drop(replyIds) }
    Function("setRepliesPaused") { paused: Boolean -> streaming?.setPaused(paused) }
    Function("setRepliesMuted") { muted: Boolean -> streamingCall?.setRepliesMuted(muted) }
    Function("confirmRepliesMute") { streamingCall?.onRepliesMuteHeard() }
    Function("setRepliesVolume") { volume: Float -> streaming?.setVolume(volume) }
    Function("setMicrophoneSilent") { isSilent: Boolean ->
      streamingCall?.setMicrophoneMuted(isSilent)
    }
    // In the order of the engine's own unmutes, so that this overtakes none of them.
    Function("confirmMute") { id: String ->
      val call = streamingCall
      if (call != null) call.onMuteHeard()
      else appContext.mainQueue.launch { LiveVoiceService.call(id)?.onMuteHeard() }
      Unit
    }
    Function("getHeardFrame") { streaming?.heardFrame() ?: 0L }

    AsyncFunction("setThread") { id: String, name: String ->
      LiveVoiceService.call(id)?.setThread(name)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setReady") { id: String ->
      LiveVoiceService.call(id)?.setReady()
    }.runOnQueue(Queues.MAIN)

    // For a call on the streaming engine, whose connection the app has.
    AsyncFunction("setReconnecting") { id: String, reconnecting: Boolean ->
      LiveVoiceService.call(id)?.setReconnecting(reconnecting)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setHeld") { id: String, held: Boolean ->
      LiveVoiceService.call(id)?.setHeld(held) ?: false
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stop") { id: String ->
      LiveVoiceService.stop(id)
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      Handler(Looper.getMainLooper()).post { callId?.let(LiveVoiceService::stop) }
    }
  }

  /**
   * React Native runs no JavaScript timers behind a locked screen, except for such a task. The app
   * ends it with its session. What this returns ends it if the app is gone, once no session can
   * still wait for its server.
   */
  private fun keepTimersRunning(): () -> Unit {
    val context = appContext.reactContext as? ReactContext ?: return {}
    val tasks = HeadlessJsTaskContext.getInstance(context)
    val task = tasks.startTask(HeadlessJsTaskConfig("T3LiveVoiceTimers", Arguments.createMap(), 0, true))
    return { Handler(Looper.getMainLooper()).postDelayed({ tasks.finishTask(task) }, 10_000) }
  }
}
