package io.github.colezy26.silkwave

import android.content.ContentValues
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

/**
 * JavaScript <-> Android Native Bridge exposed as `window.SilkWaveAndroid`.
 */
class SilkWaveBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun getDeviceInfo(): String {
        return JSONObject().apply {
            put("appVersion", "1.1.0")
            put("sdkInt", Build.VERSION.SDK_INT)
            put("androidRelease", Build.VERSION.RELEASE ?: "")
            put("model", Build.MODEL ?: "")
        }.toString()
    }

    @JavascriptInterface
    fun notifyWebReady() {
        activity.onWebAppReady()
    }

    @JavascriptInterface
    fun setSystemBars(isDark: Boolean) {
        activity.runOnUiThread {
            activity.applySystemBars(isDark)
        }
    }

    @JavascriptInterface
    fun saveAudioFile(base64Data: String, filename: String, mimeType: String): String {
        return try {
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            val safeName = filename.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1f]"), "_").ifBlank { "silkwave_output.mp3" }
            val ext = safeName.substringAfterLast('.', "").lowercase()
            val isMusicAudio = ext in setOf("mp3", "wav", "m4a", "ogg", "flac")
            val effectiveMime = mimeType.ifBlank {
                when (ext) {
                    "mp3" -> "audio/mpeg"
                    "wav" -> "audio/wav"
                    "m4a" -> "audio/mp4"
                    "zip" -> "application/zip"
                    else -> "application/octet-stream"
                }
            }

            val location = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val resolver = activity.contentResolver
                val collection = if (isMusicAudio) {
                    MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                } else {
                    MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                }
                val relDir = if (isMusicAudio) {
                    "${Environment.DIRECTORY_MUSIC}/SilkWave"
                } else {
                    "${Environment.DIRECTORY_DOWNLOADS}/SilkWave"
                }

                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                    put(MediaStore.MediaColumns.MIME_TYPE, effectiveMime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, relDir)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }

                val uri = resolver.insert(collection, values)
                    ?: throw IllegalStateException("无法创建系统媒体文件")

                resolver.openOutputStream(uri)?.use { it.write(bytes) }
                    ?: throw IllegalStateException("无法写入文件流")

                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, doneValues, null, null)
                "$relDir/$safeName"
            } else {
                val baseDir = activity.getExternalFilesDir(
                    if (isMusicAudio) Environment.DIRECTORY_MUSIC else Environment.DIRECTORY_DOWNLOADS
                ) ?: activity.filesDir
                val outDir = File(baseDir, "SilkWave").apply { mkdirs() }
                val target = File(outDir, safeName)
                target.writeBytes(bytes)
                target.absolutePath
            }

            JSONObject().apply {
                put("ok", true)
                put("location", location)
            }.toString()
        } catch (e: Exception) {
            JSONObject().apply {
                put("ok", false)
                put("error", e.message ?: "保存失败")
            }.toString()
        }
    }

    @JavascriptInterface
    fun shareAudioFile(base64Data: String, filename: String, mimeType: String): String {
        return try {
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            val safeName = filename.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1f]"), "_").ifBlank { "silkwave_share.mp3" }
            val shareDir = File(activity.cacheDir, "shared").apply { mkdirs() }
            // Keep cache tidy by pruning old shared files (> 20 files)
            shareDir.listFiles()?.sortedBy { it.lastModified() }?.dropLast(20)?.forEach { runCatching { it.delete() } }

            val outFile = File(shareDir, safeName)
            outFile.writeBytes(bytes)

            val uri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.fileprovider",
                outFile
            )

            val effectiveMime = mimeType.ifBlank { "*/*" }
            activity.runOnUiThread {
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = effectiveMime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_SUBJECT, safeName)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                activity.startActivity(Intent.createChooser(intent, "分享 $safeName"))
            }

            JSONObject().apply { put("ok", true) }.toString()
        } catch (e: Exception) {
            JSONObject().apply {
                put("ok", false)
                put("error", e.message ?: "分享失败")
            }.toString()
        }
    }

    @JavascriptInterface
    fun encodePcmToM4a(pcmBase64: String, sampleRate: Int, channels: Int, bitrate: Int): String {
        return try {
            val pcm = Base64.decode(pcmBase64, Base64.DEFAULT)
            val m4a = NativeAudioCodec.encodePcmToM4a(activity.cacheDir, pcm, sampleRate, channels, bitrate)
            JSONObject().apply {
                put("ok", true)
                put("dataBase64", Base64.encodeToString(m4a, Base64.NO_WRAP))
            }.toString()
        } catch (e: Exception) {
            JSONObject().apply {
                put("ok", false)
                put("error", e.message ?: "M4A 硬件编码失败")
            }.toString()
        }
    }

    @JavascriptInterface
    fun decodeNativeAudioToPcm(audioBase64: String, filename: String, targetSampleRate: Int): String {
        return try {
            val input = Base64.decode(audioBase64, Base64.DEFAULT)
            val pcm = NativeAudioCodec.decodeAudioToPcm(activity.cacheDir, input, filename, targetSampleRate)
            JSONObject().apply {
                put("ok", true)
                put("pcmBase64", Base64.encodeToString(pcm, Base64.NO_WRAP))
            }.toString()
        } catch (e: Exception) {
            JSONObject().apply {
                put("ok", false)
                put("error", e.message ?: "原生解码失败")
            }.toString()
        }
    }

    @JavascriptInterface
    fun startDirectoryScan(preset: String, forceRepick: Boolean) {
        activity.runOnUiThread {
            activity.startDirectoryScan(preset, forceRepick)
        }
    }

    @JavascriptInterface
    fun getFolderGrantStatus(): String {
        return activity.directoryScanner.getGrantStatusJson().toString()
    }

    @JavascriptInterface
    fun clearFolderGrant(preset: String): String {
        activity.directoryScanner.clearGrantedTreeUri(preset)
        return activity.directoryScanner.getGrantStatusJson().toString()
    }

    @JavascriptInterface
    fun readNativeTrackBase64(trackId: String): String {
        return try {
            val b64 = activity.directoryScanner.readTrackBytesBase64(trackId)
            JSONObject().apply {
                put("ok", true)
                put("base64", b64)
            }.toString()
        } catch (e: Exception) {
            JSONObject().apply {
                put("ok", false)
                put("error", e.message ?: "读取文件失败")
            }.toString()
        }
    }

    @JavascriptInterface
    fun removeNativeTrack(trackId: String) {
        activity.directoryScanner.removeTrack(trackId)
    }

    @JavascriptInterface
    fun clearNativeScanIndex() {
        activity.directoryScanner.clearSessionIndex()
    }
}
