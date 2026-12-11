package dev.flick.mobile

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.json.JSONObject

/**
 * Where the phone's sound is going right now, as the system routes it (the user
 * picks the output in Android; nothing here forces one). Used to label the
 * session ("Galaxy Buds2") and to keep a sync calibration per output: the
 * delay of a Bluetooth headset is not the speaker's.
 */
class AudioRoutes(context: Context, private val changed: () -> Unit) {

    data class Route(val type: String, val name: String) {
        /** Stable key for this output's calibration. */
        val key get() = "$type:$name"
        fun toJson(): JSONObject = JSONObject().put("type", type).put("name", name)
    }

    private val audio = context.getSystemService(AudioManager::class.java)
    private val callback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = changed()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = changed()
    }

    init {
        audio.registerAudioDeviceCallback(callback, Handler(Looper.getMainLooper()))
    }

    fun current(): Route {
        val device = if (Build.VERSION.SDK_INT >= 33) {
            val attributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                .build()
            audio.getAudioDevicesForAttributes(attributes).firstOrNull()
        } else {
            // Older Android: the output media goes to, by the system's own priority.
            audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).maxByOrNull { priority(it.type) }
        }
        return device?.let { Route(kind(it.type), name(it)) } ?: Route("speaker", "Altavoz del celular")
    }

    private fun name(device: AudioDeviceInfo): String {
        val product = device.productName?.toString()?.trim().orEmpty()
        return when {
            device.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Altavoz del celular"
            product.isNotEmpty() && product != Build.MODEL -> product
            kind(device.type) == "wired" -> "Audífonos con cable"
            kind(device.type) == "usb" -> "Audio USB"
            kind(device.type) == "bluetooth" -> "Audífonos Bluetooth"
            else -> "Salida de audio"
        }
    }

    fun release() = audio.unregisterAudioDeviceCallback(callback)

    private companion object {
        fun kind(type: Int) = when (type) {
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER, AudioDeviceInfo.TYPE_BLE_BROADCAST -> "bluetooth"
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_LINE_ANALOG -> "wired"
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usb"
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "speaker"
            else -> "other"
        }

        fun priority(type: Int) = when (kind(type)) {
            "bluetooth" -> 4
            "usb" -> 3
            "wired" -> 3
            "speaker" -> if (type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) 1 else 0
            else -> 0
        }
    }
}
