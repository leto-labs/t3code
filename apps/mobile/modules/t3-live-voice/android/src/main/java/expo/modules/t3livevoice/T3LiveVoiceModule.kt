package expo.modules.t3livevoice

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3LiveVoiceModule : Module() {
  private var callId: String? = null

  override fun definition() = ModuleDefinition {
    Name("T3LiveVoice")
    Events("onCallEvent")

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

    AsyncFunction("setReady") { id: String ->
      LiveVoiceService.call(id)?.setReady()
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
}
