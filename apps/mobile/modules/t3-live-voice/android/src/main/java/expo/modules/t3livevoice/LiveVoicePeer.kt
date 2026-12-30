package expo.modules.t3livevoice

import android.content.Context
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import java.nio.ByteBuffer
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule

internal class LiveVoicePeer(
  context: Context,
  private val emit: (String) -> Unit,
) : AutoCloseable {
  private val main = Handler(Looper.getMainLooper())
  private val factory: PeerConnectionFactory
  private var peer: PeerConnection? = null
  private var source: AudioSource? = null
  private var track: AudioTrack? = null
  private var channel: DataChannel? = null
  private val pending = ArrayDeque<String>()
  private var gathering: Promise? = null
  private var negotiation: Promise? = null
  private var closed = false
  private var held = false
  private var microphoneMuted = false
  private var muted = false
  private var latestSpeechItem: String? = null
  private var latestResponse: String? = null
  private var foundReflexive = false
  private var gatheredEnough = false
  private val gatheringTimeout = Runnable(::finishGathering)
  private val gatheringGrace = Runnable {
    gatheredEnough = true
    finishGathering()
  }
  private val muteRecovery = Runnable { applyMute(false) }
  private val unmuteMicrophone = Runnable { applyMicrophoneMute(false) }
  private val reconnectTimeout = Runnable { emit("failed") }

  init {
    PeerConnectionFactory.initialize(
      PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions(),
    )
    val audio = JavaAudioDeviceModule.builder(context).createAudioDeviceModule()
    try {
      factory = PeerConnectionFactory.builder().setAudioDeviceModule(audio).createPeerConnectionFactory()
    } finally {
      audio.release()
    }
  }

  private val observer = object : PeerConnection.Observer {
    override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
      main.post {
        if (closed) return@post
        main.removeCallbacks(reconnectTimeout)
        when (state) {
          PeerConnection.PeerConnectionState.CONNECTED -> emit("connected")
          PeerConnection.PeerConnectionState.DISCONNECTED -> {
            emit("reconnecting")
            main.postDelayed(reconnectTimeout, 8_000)
          }
          PeerConnection.PeerConnectionState.FAILED -> emit("failed")
          else -> Unit
        }
      }
    }

    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
      if (state == PeerConnection.IceGatheringState.COMPLETE) main.post(::finishGathering)
    }

    override fun onDataChannel(incoming: DataChannel) {
      main.post {
        if (closed || incoming.label() != "oai-events") incoming.dispose()
        else attachChannel(incoming)
      }
    }

    override fun onTrack(transceiver: RtpTransceiver) {
      main.post { if (!closed) applyPlaybackGain() }
    }

    override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
    override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
    override fun onIceCandidate(candidate: IceCandidate) {
      if (!ReflexiveUdp.containsMatchIn(candidate.sdp)) return
      main.post {
        if (closed || foundReflexive) return@post
        // One address works from outside, so others have only this long to join it.
        foundReflexive = true
        main.postDelayed(gatheringGrace, 200)
      }
    }
    override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
    override fun onAddStream(stream: MediaStream) = Unit
    override fun onRemoveStream(stream: MediaStream) = Unit
    override fun onRenegotiationNeeded() = Unit
  }

  fun createOffer(held: Boolean, promise: Promise) {
    val config = PeerConnection.RTCConfiguration(
      listOf(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer()),
    )
    val connection = checkNotNull(factory.createPeerConnection(config, observer))
    peer = connection
    val audioSource = factory.createAudioSource(MediaConstraints())
    source = audioSource
    val audioTrack = factory.createAudioTrack("t3-live-voice", audioSource)
    track = audioTrack
    setHeld(held)
    connection.addTrack(audioTrack, listOf("t3-live-voice"))
    attachChannel(checkNotNull(connection.createDataChannel("oai-events", DataChannel.Init())))
    connection.createOffer(sdpObserver(promise), MediaConstraints())
  }

  private fun sdpObserver(promise: Promise): SdpObserver {
    negotiation = promise
    return object : SdpObserver {
      private fun finish(result: String?, error: String?) {
        main.post {
          if (negotiation !== promise) return@post
          negotiation = null
          if (error == null) promise.resolve(result)
          else promise.reject("ERR_LIVE_VOICE_SDP", error, null)
        }
      }

      override fun onCreateSuccess(description: SessionDescription) = finish(description.description, null)
      override fun onSetSuccess() = finish(null, null)
      override fun onCreateFailure(error: String) = finish(null, error)
      override fun onSetFailure(error: String) = finish(null, error)
    }
  }

  fun setLocalDescription(sdp: String, promise: Promise) {
    checkNotNull(peer).setLocalDescription(
      sdpObserver(promise), SessionDescription(SessionDescription.Type.OFFER, sdp),
    )
  }

  fun setRemoteDescription(sdp: String, promise: Promise) {
    checkNotNull(peer).setRemoteDescription(
      sdpObserver(promise), SessionDescription(SessionDescription.Type.ANSWER, sdp),
    )
  }

  fun gatherLocalDescription(promise: Promise) {
    gathering = promise
    if (gatheredEnough || peer?.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE)
      finishGathering()
    else main.postDelayed(gatheringTimeout, 2_500)
  }

  private fun finishGathering() {
    val promise = gathering ?: return
    gathering = null
    main.removeCallbacks(gatheringTimeout)
    main.removeCallbacks(gatheringGrace)
    promise.resolve(peer?.localDescription?.description)
  }

  private fun attachChannel(next: DataChannel) {
    releaseChannel()
    channel = next
    next.registerObserver(object : DataChannel.Observer {
      override fun onStateChange() { main.post(::flush) }
      override fun onBufferedAmountChange(amount: Long) { main.post(::flush) }
      override fun onMessage(buffer: DataChannel.Buffer) {
        if (buffer.binary || buffer.data.remaining() > 16_384) return
        val bytes = ByteArray(buffer.data.remaining())
        buffer.data.get(bytes)
        val json = bytes.toString(Charsets.UTF_8)
        if (HandledEvents.none { it in json }) return
        val frame = runCatching { JSONObject(json) }.getOrNull() ?: return
        main.post { if (!closed && channel === next) handleEvent(frame) }
      }
    })
    flush()
  }

  // Keep the speech and reply events in sync with readLiveVoiceMediaEvent.
  private fun handleEvent(frame: JSONObject) {
    val item = frame.opt("item_id") as? String
    val type = frame.opt("type") as? String ?: return
    when {
      type == "input_audio_buffer.speech_started" || type == "input_audio.speech_started" -> {
        latestSpeechItem = item
        emit("speech-started")
      }
      type == "input_audio_buffer.speech_stopped" || type == "input_audio.speech_stopped" -> {
        if (item != null && latestSpeechItem != null && item != latestSpeechItem) return
        emit("speech-stopped")
      }
      type in ReplyStart || ReplyEvent.matches(type) -> {
        val response = frame.opt("response_id") as? String
          ?: frame.optJSONObject("response")?.opt("id") as? String
          ?: frame.opt("turn_id") as? String
          ?: frame.optJSONObject("turn")?.opt("id") as? String
        if (if (response == null) type !in ReplyStart else response == latestResponse) return
        latestResponse = response
        emit("reply-started")
      }
    }
  }

  private fun releaseChannel() {
    channel?.let {
      it.unregisterObserver()
      it.close()
      it.dispose()
    }
    channel = null
  }

  fun send(message: String) {
    pending.addLast(message)
    flush()
  }

  private fun flush() {
    val current = channel ?: return
    while (current.state() == DataChannel.State.OPEN && pending.isNotEmpty()) {
      val bytes = pending.first().toByteArray(Charsets.UTF_8)
      if (!current.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))) return
      pending.removeFirst()
    }
  }

  fun getMicrophoneLevel(promise: Promise) {
    val connection = peer
    if (connection == null) {
      promise.resolve(0)
      return
    }
    connection.getStats { report ->
      val level = report.statsMap.values.firstNotNullOfOrNull { stat ->
        if (stat.type == "media-source" && stat.members["kind"] == "audio")
          stat.members["audioLevel"] as? Number
        else
          null
      }
      promise.resolve(level?.toDouble() ?: 0.0)
    }
  }

  fun getPlaybackLevel(promise: Promise) {
    val connection = peer
    if (connection == null || held || muted) {
      promise.resolve(null)
      return
    }
    connection.getStats { report ->
      val level = report.statsMap.values.mapNotNull { stat ->
        if (stat.type == "inbound-rtp" && stat.members["kind"] == "audio")
          (stat.members["audioLevel"] as? Number)?.toDouble()
        else null
      }.maxOrNull()
      promise.resolve(level)
    }
  }

  fun setHeld(held: Boolean) {
    this.held = held
    track?.setEnabled(!held && !microphoneMuted)
    peer?.setAudioRecording(!held)
    applyPlaybackGain()
  }

  /**
   * The other side hears silence. A hold keeps this as it is. It ends a little later, for what the
   * recorder still has of the time before, and here, as JavaScript has no timers behind a locked screen.
   */
  fun setMicrophoneMuted(muted: Boolean) {
    main.removeCallbacks(unmuteMicrophone)
    if (muted) applyMicrophoneMute(true)
    else if (microphoneMuted && !closed) main.postDelayed(unmuteMicrophone, 100)
  }

  private fun applyMicrophoneMute(muted: Boolean) {
    microphoneMuted = muted
    track?.setEnabled(!held && !muted)
  }

  /**
   * From JS, which knows when a new reply begins and renews this every second until then. A phone
   * that suspends JS must not leave the user with a silent call, so without a renewal it ends.
   */
  fun setPlaybackMuted(muted: Boolean) {
    main.removeCallbacks(muteRecovery)
    applyMute(muted)
    if (muted && !closed) main.postDelayed(muteRecovery, 3_000)
  }

  private fun applyMute(muted: Boolean) {
    if (this.muted == muted) return
    this.muted = muted
    applyPlaybackGain()
  }

  private fun applyPlaybackGain() {
    for (receiver in peer?.receivers.orEmpty()) {
      (receiver.track() as? AudioTrack)?.setVolume(if (muted) 0.0 else 1.0)
    }
    peer?.setAudioPlayout(!held)
  }

  override fun close() {
    if (closed) return
    closed = true
    main.removeCallbacks(gatheringTimeout)
    main.removeCallbacks(gatheringGrace)
    main.removeCallbacks(muteRecovery)
    main.removeCallbacks(unmuteMicrophone)
    main.removeCallbacks(reconnectTimeout)
    gathering?.reject("ERR_LIVE_VOICE_ENDED", "The call ended.", null)
    negotiation?.reject("ERR_LIVE_VOICE_ENDED", "The call ended.", null)
    gathering = null
    negotiation = null
    pending.clear()
    releaseChannel()
    peer?.dispose()
    peer = null
    track?.dispose()
    source?.dispose()
    factory.dispose()
  }

  private companion object {
    val ReflexiveUdp = Regex(" udp .* typ srflx\\b", RegexOption.IGNORE_CASE)
    /** What a frame has to mention to be worth parsing. */
    val HandledEvents = listOf(
      "speech_", "response.created", "response.started", "response_id",
      "turn.created", "turn.delta", "output_transcript.added",
      "output_audio_buffer.started", "output_audio.playback.started",
    )
    val ReplyStart = setOf("response.created", "response.started", "turn.created")
    val ReplyEvent = Regex(
      """response\.(?:audio|audio_transcript|function_call_arguments|output_audio|output_audio_transcript|output_text|text)\.delta|turn\.delta|output_transcript\.added|output_audio(?:_buffer|\.playback)\.started""",
    )
  }
}
