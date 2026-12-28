package expo.modules.t3livevoice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper

@Suppress("DEPRECATION")
internal class LiveVoiceAudio(context: Context, onInterrupted: () -> Unit) {
  private val manager = context.getSystemService(AudioManager::class.java)
  private val main = Handler(Looper.getMainLooper())
  private val listener = AudioManager.OnAudioFocusChangeListener { change ->
    if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
      main.post { if (ownsFocus) onInterrupted() }
    }
  }
  private val request = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
      .setOnAudioFocusChangeListener(listener, main)
      .build()
  } else null
  private var ownsFocus = false
  private var previousSpeakerphone = false
  private var sco = false
  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<AudioDeviceInfo>) {
      runCatching { route() }
    }

    override fun onAudioDevicesRemoved(removed: Array<AudioDeviceInfo>) {
      runCatching { route() }
    }
  }

  fun acquire(): Boolean {
    if (ownsFocus) return true
    val focused = if (request != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.requestAudioFocus(request)
    } else {
      manager.requestAudioFocus(
        listener, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE,
      )
    }
    if (focused != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
    ownsFocus = true
    previousSpeakerphone = manager.isSpeakerphoneOn
    manager.mode = AudioManager.MODE_IN_COMMUNICATION
    manager.registerAudioDeviceCallback(devices, main)
    route()
    return true
  }

  private fun route() {
    if (!ownsFocus) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val available = manager.availableCommunicationDevices
      val device = available.firstOrNull { it.type in HEADSETS }
        ?: available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
      if (device != null) manager.setCommunicationDevice(device)
      return
    }
    val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
    val bluetooth = manager.isBluetoothScoAvailableOffCall &&
      outputs.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
    if (bluetooth != sco) {
      if (bluetooth) manager.startBluetoothSco() else manager.stopBluetoothSco()
      manager.isBluetoothScoOn = bluetooth
      sco = bluetooth
    }
    manager.isSpeakerphoneOn = !bluetooth && outputs.none { it.type in HEADSETS }
  }

  fun release() {
    if (!ownsFocus) return
    ownsFocus = false
    try {
      manager.unregisterAudioDeviceCallback(devices)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        manager.clearCommunicationDevice()
      } else {
        if (sco) {
          manager.isBluetoothScoOn = false
          manager.stopBluetoothSco()
          sco = false
        }
        manager.isSpeakerphoneOn = previousSpeakerphone
      }
    } finally {
      try {
        manager.mode = AudioManager.MODE_NORMAL
      } finally {
        if (request != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          manager.abandonAudioFocusRequest(request)
        } else {
          manager.abandonAudioFocus(listener)
        }
      }
    }
  }

  companion object {
    private val HEADSETS = setOf(
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_HEARING_AID,
    )
  }
}
