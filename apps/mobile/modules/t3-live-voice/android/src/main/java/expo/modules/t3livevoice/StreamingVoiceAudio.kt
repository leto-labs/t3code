package expo.modules.t3livevoice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Process
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Microphone and speaker of a call on the streaming engine. `render` plays by the same rules as
 * streamingVoiceWorklet.ts on the web and reports the same, so change them in both.
 */
internal class StreamingVoiceAudio(
  private val report: (Map<String, Any>) -> Unit,
  private val onFailed: () -> Unit,
  private val onClosed: () -> Unit
) : AutoCloseable {
  private class Reply(val id: String) {
    val chunks = ArrayDeque<ShortArray>()
    var read = 0
    var left = 0
    var rendered = 0L
    var silentAt: Long? = null
    var needed = START_FRAMES
    var finished = false
    var dropped = false
  }

  private val lock = Object()
  private val replies = ArrayDeque<Reply>()
  private var sounding = false
  private var paused = false
  private var muted = false
  private var gain = 0f
  private var volume = 1f
  private var fullVolume = 1f
  private var held = false
  private var microphoneMuted = false

  /** How often the microphone was turned off. */
  private var silences = 0
  private var closed = false

  @Volatile private var renderedFrame = 0L

  @Volatile private var audibleFrame = Long.MIN_VALUE / 2

  private val microphone: AudioRecord
  private val speaker: AudioTrack
  private val effects: List<AudioEffect>
  private val timestamp = AudioTimestamp()

  init {
    val attributes = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    val least = AudioTrack.getMinBufferSize(
      REPLY_RATE,
      AudioFormat.CHANNEL_OUT_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    )
    speaker = AudioTrack.Builder()
      .setAudioAttributes(attributes)
      .setAudioFormat(
        AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(REPLY_RATE)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build(),
      )
      .setBufferSizeInBytes(maxOf(least, MOST_BUFFERED_FRAMES * 2))
      .apply {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        }
      }
      .build()
    // What is buffered here can no longer be silenced.
    speaker.setBufferSizeInFrames(BUFFERED_FRAMES)
    // Android converts from the rate of the hardware.
    @Suppress("MissingPermission")
    microphone = AudioRecord(
      MediaRecorder.AudioSource.VOICE_COMMUNICATION,
      MICROPHONE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      maxOf(
        AudioRecord.getMinBufferSize(
          MICROPHONE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
        ),
        MICROPHONE_CHUNK_BYTES * 8,
      ),
    )
    if (microphone.state != AudioRecord.STATE_INITIALIZED) {
      microphone.release()
      speaker.release()
      error("The microphone did not open.")
    }
    val session = microphone.audioSessionId
    effects = listOfNotNull(
      if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(session) else null,
      if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(session) else null,
      if (AutomaticGainControl.isAvailable()) AutomaticGainControl.create(session) else null,
    )
    for (effect in effects) runCatching { effect.enabled = true }
    run("t3-voice-speaker", ::play) { speaker.release() }
    run("t3-voice-microphone", ::listen) {
      for (effect in effects) effect.release()
      microphone.release()
    }
  }

  private fun run(name: String, loop: () -> Unit, release: () -> Unit) {
    thread(name = name) {
      Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
      val failed = runCatching(loop).isFailure
      release()
      if (failed && !isClosed()) onFailed()
    }
  }

  private fun isClosed() = synchronized(lock) { closed }

  /** Waits at most this long for the end of a hold, or of the call. */
  private fun waitWhileHeld(milliseconds: Long): Boolean = synchronized(lock) {
    if (held && !closed) lock.wait(milliseconds)
    held && !closed
  }

  private fun waitWhileSilent(milliseconds: Long): Boolean = synchronized(lock) {
    if ((held || microphoneMuted) && !closed) lock.wait(milliseconds)
    (held || microphoneMuted) && !closed
  }

  private fun listen() {
    microphone.startRecording()
    // Those that the recording began after. Any other can have come and gone since the last chunk.
    var handled = 0
    while (!isClosed()) {
      if (synchronized(lock) { held || microphoneMuted || silences != handled }) {
        microphone.stop()
        // Speech recognition hears a pause in the audio, not in its absence.
        while (waitWhileSilent(HELD_CHUNK_MS)) hear(ByteArray(HELD_CHUNK_BYTES))
        // Before the start, which drops what was recorded and not read yet.
        handled = synchronized(lock) { silences }
        if (!isClosed()) microphone.startRecording()
        continue
      }
      val pcm = ByteArray(MICROPHONE_CHUNK_BYTES)
      var size = 0
      while (size < pcm.size) {
        val count = microphone.read(pcm, size, pcm.size - size)
        check(count > 0) { "The microphone stopped." }
        size += count
      }
      if (synchronized(lock) { silences != handled }) pcm.fill(0)
      hear(pcm)
    }
  }

  private fun hear(pcm: ByteArray) {
    val heard = heardFrame()
    report(
      mapOf(
        "type" to "microphone",
        "pcm" to pcm,
        "heard" to heard,
        "audible" to audibleFrame,
        "isSounding" to synchronized(lock) { sounding },
      ),
    )
  }

  private fun play() {
    speaker.play()
    val output = ShortArray(RENDERED_FRAMES)
    var underruns = 0
    while (!isClosed()) {
      // What is still in the buffer would be a click when the call resumes.
      val isPlayedOut = renderedFrame - audibleFrame >= speaker.bufferSizeInFrames
      if (synchronized(lock) { held && !sounding } && isPlayedOut) {
        speaker.pause()
        while (waitWhileHeld(0)) Unit
        if (!isClosed()) speaker.play()
        continue
      }
      render(output)
      var written = 0
      while (written < output.size) {
        val count = speaker.write(output, written, output.size - written)
        check(count > 0) { "The speaker stopped." }
        written += count
      }
      if (speaker.underrunCount != underruns) {
        underruns = speaker.underrunCount
        speaker.setBufferSizeInFrames(speaker.bufferSizeInFrames + RENDERED_FRAMES)
      }
    }
  }

  private fun render(output: ShortArray) = synchronized(lock) {
    val isSilenced = paused || held
    var peak = 0
    var i = 0
    while (i < output.size) {
      val reply = replies.firstOrNull() ?: break
      val frame = renderedFrame + i
      if (!sounding) {
        if (reply.left == 0 && reply.finished) {
          replies.removeFirst()
          // Its end can come long after its audio.
          report(reply, "ended", reply.silentAt ?: frame)
          continue
        }
        if (isSilenced || reply.left == 0 || (reply.left < reply.needed && !reply.finished)) break
        sounding = true
        report(reply, "sounding", frame)
      }
      // Without more audio the fade ends with the last sample in hand.
      gain = minOf(
        1f,
        gain + if (isSilenced || reply.dropped) -FADE_STEP else FADE_STEP,
        reply.left * FADE_STEP,
      )
      if (gain <= 0f) {
        gain = 0f
        sounding = false
        reply.silentAt = frame
        report(reply, "silent", frame)
        if (reply.dropped) {
          replies.removeFirst()
        } else if (reply.left == 0) {
          reply.needed = RESTART_FRAMES
        }
        continue
      }
      val target = if (muted) 0f else fullVolume
      volume =
        if (volume > target) maxOf(target, volume - FADE_STEP)
        else minOf(target, volume + RISE_STEP)
      val sample = (take(reply) * gain * volume).roundToInt()
      output[i++] = sample.toShort()
      reply.rendered += 1
      peak = maxOf(peak, abs(sample))
    }
    output.fill(0, i)
    renderedFrame += output.size
    if (peak >= AUDIBLE) audibleFrame = renderedFrame
  }

  private fun take(reply: Reply): Short {
    val chunk = reply.chunks.first()
    val sample = chunk[reply.read++]
    reply.left -= 1
    if (reply.read == chunk.size) {
      reply.chunks.removeFirst()
      reply.read = 0
    }
    return sample
  }

  private fun report(reply: Reply, type: String, frame: Long) = report(
    mapOf("type" to type, "replyId" to reply.id, "frame" to frame, "rendered" to reply.rendered),
  )

  private fun replyOf(id: String) =
    replies.find { it.id == id } ?: Reply(id).also(replies::addLast)

  /** The frame that leaves the speaker now, about. */
  fun heardFrame(): Long = synchronized(timestamp) {
    val known = runCatching { speaker.getTimestamp(timestamp) }.getOrDefault(false)
    if (!known) return runCatching { speaker.playbackHeadPosition.toLong() }.getOrDefault(0)
    val since = (System.nanoTime() - timestamp.nanoTime) * REPLY_RATE / 1_000_000_000
    minOf(timestamp.framePosition + since, renderedFrame)
  }

  /** Takes 24 kHz mono little-endian PCM16. */
  fun play(replyId: String, pcm: ByteArray) {
    val samples = ShortArray(pcm.size / 2)
    if (samples.isEmpty()) return
    ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(samples)
    synchronized(lock) {
      if (closed) return
      val reply = replyOf(replyId)
      reply.chunks.addLast(samples)
      reply.left += samples.size
    }
  }

  fun finish(replyId: String) = synchronized(lock) {
    if (!closed) replyOf(replyId).finished = true
  }

  fun drop(replyIds: List<String>) = synchronized(lock) {
    val current = replies.firstOrNull()
    // The one that sounds has to fade first.
    if (sounding && current != null && current.id in replyIds) current.dropped = true
    replies.removeAll { it.id in replyIds && !it.dropped }
    Unit
  }

  fun setPaused(paused: Boolean) = synchronized(lock) { this.paused = paused }

  fun setMuted(muted: Boolean) = synchronized(lock) { this.muted = muted }

  /** How loud a reply is that is not muted, 0 to 1. */
  fun setVolume(volume: Float) = synchronized(lock) { fullVolume = volume.coerceIn(0f, 1f) }

  fun setHeld(held: Boolean) = synchronized(lock) {
    this.held = held
    if (held) silences += 1
    lock.notifyAll()
  }

  val isMicrophoneMuted get() = synchronized(lock) { microphoneMuted }

  /** Nothing that is recorded after this returns gets out, until it is turned back on. */
  fun setMicrophoneMuted(muted: Boolean) = synchronized(lock) {
    microphoneMuted = muted
    if (muted) silences += 1
    lock.notifyAll()
  }

  /** The threads then release what they use, within one chunk. */
  override fun close() {
    synchronized(lock) {
      closed = true
      replies.clear()
      lock.notifyAll()
    }
    onClosed()
  }

  private companion object {
    const val MICROPHONE_RATE = 16_000
    const val MICROPHONE_CHUNK_BYTES = MICROPHONE_RATE / 50 * 2
    const val HELD_CHUNK_MS = 100L
    const val HELD_CHUNK_BYTES = MICROPHONE_RATE / 10 * 2
    const val REPLY_RATE = 24_000
    const val RENDERED_FRAMES = REPLY_RATE / 100

    /** Two rounds of Android's mixer, which takes a little more than 20 ms at once. */
    const val BUFFERED_FRAMES = REPLY_RATE / 20
    const val MOST_BUFFERED_FRAMES = REPLY_RATE / 10
    const val FADE_STEP = 1f / (REPLY_RATE / 200)
    const val RISE_STEP = FADE_STEP / 20
    const val START_FRAMES = REPLY_RATE / 25
    const val RESTART_FRAMES = REPLY_RATE / 10
    const val AUDIBLE = 328
  }
}
