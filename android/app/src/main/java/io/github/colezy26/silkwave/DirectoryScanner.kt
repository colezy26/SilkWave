package io.github.colezy26.silkwave

import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * High-speed recursive WeChat / QQ / arbitrary folder scanner using raw DocumentsContract cursors
 * (50x faster than DocumentFile) + lazy on-demand byte loading to prevent OOM on 2,000+ voice folders.
 */
class DirectoryScanner(private val context: Context) {

    sealed class TrackSource {
        data class ContentUri(val uri: Uri) : TrackSource()
        data class LocalFile(val file: File) : TrackSource()
    }

    private val prefs = context.getSharedPreferences("silkwave_folder_grants", Context.MODE_PRIVATE)
    private val sourceMap = ConcurrentHashMap<String, TrackSource>()
    private val seenKeys = ConcurrentHashMap.newKeySet<String>()

    companion object {
        const val PRESET_WECHAT = "wechat"
        const val PRESET_QQ = "qq"
        const val PRESET_CUSTOM = "custom"
        private const val MAX_SCAN_FILES = 5000

        private val AUDIO_EXTS = setOf(
            "silk", "slk", "amr", "aud", "pcm",
            "mp3", "wav", "m4a", "ogg", "flac", "aac", "opus", "wma", "webm", "mp4"
        )

        // Skip massive non-voice image/video/avatar cache folders when scanning WeChat/QQ root dirs
        private val SKIP_DIRS_WECHAT = setOf(
            "image", "image2", "video", "avatar", "sns", "openapi", "wallet", "emoji",
            "fav", "checkresupdate", "crash", "xlog", "sfs", "webview", "wxacache",
            "finder", "live", "game", "brandicon", "attachment", "bizimg", "package",
            "appbrand", "newyear", "wxa", "cdn", "cache", "temp", "tmp"
        )

        private val SKIP_DIRS_QQ = setOf(
            "diskcache", "photo", "thumb", "head", "shortvideo", "arkapp", "troop",
            "hotpic", "vas", "log", "qzone", "guild", "mini", "file_thumb", "cache",
            "video", "image", "sticker", "emoji", "vip", "theme", "font", "preload"
        )

        private val SILK_MAGIC = "#!SILK_V3".toByteArray(Charsets.US_ASCII)
        private val AMR_NB_MAGIC = "#!AMR\n".toByteArray(Charsets.US_ASCII)
        private val AMR_WB_MAGIC = "#!AMR-WB\n".toByteArray(Charsets.US_ASCII)
    }

    fun getInitialUriForPreset(preset: String): Uri? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        val docId = when (preset) {
            PRESET_WECHAT -> "primary:Android/data/com.tencent.mm/MicroMsg"
            PRESET_QQ -> "primary:Android/data/com.tencent.mobileqq/Tencent/MobileQQ"
            else -> "primary:Download"
        }
        return DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", docId)
    }

    fun saveGrantedTreeUri(preset: String, uri: Uri) {
        prefs.edit().putString("tree_$preset", uri.toString()).apply()
    }

    fun getGrantedTreeUri(preset: String): Uri? {
        val raw = prefs.getString("tree_$preset", null) ?: return null
        val uri = Uri.parse(raw)
        val stillValid = context.contentResolver.persistedUriPermissions.any {
            it.uri == uri && it.isReadPermission
        }
        if (!stillValid) {
            prefs.edit().remove("tree_$preset").apply()
            return null
        }
        return uri
    }

    fun clearGrantedTreeUri(preset: String?) {
        if (preset.isNullOrBlank() || preset == "all") {
            prefs.edit().clear().apply()
        } else {
            prefs.edit().remove("tree_$preset").apply()
        }
    }

    fun getGrantStatusJson(): JSONObject {
        return JSONObject().apply {
            put("wechat", getGrantedTreeUri(PRESET_WECHAT) != null)
            put("qq", getGrantedTreeUri(PRESET_QQ) != null)
            put("custom", getGrantedTreeUri(PRESET_CUSTOM) != null)
            put("sdkInt", Build.VERSION.SDK_INT)
        }
    }

    fun clearSessionIndex() {
        sourceMap.clear()
        seenKeys.clear()
    }

    fun removeTrack(trackId: String) {
        sourceMap.remove(trackId)
    }

    fun readTrackBytesBase64(trackId: String): String {
        val src = sourceMap[trackId] ?: throw IllegalArgumentException("文件句柄已失效，请重新扫描目录")
        val bytes = when (src) {
            is TrackSource.ContentUri -> {
                context.contentResolver.openInputStream(src.uri)?.use { it.readBytes() }
                    ?: throw IllegalStateException("无法读取该文件（权限可能已撤销）")
            }
            is TrackSource.LocalFile -> {
                if (!src.file.exists()) throw IllegalStateException("文件不存在: ${src.file.name}")
                src.file.readBytes()
            }
        }
        return Base64.encodeToString(bytes, Base64.NO_WRAP)
    }

    /**
     * Try direct filesystem scan on legacy WeChat/QQ paths (works on Android 7-10 or older /sdcard/tencent folders).
     */
    fun scanLegacyPathsIfAccessible(preset: String): JSONObject? {
        val extRoot = Environment.getExternalStorageDirectory() ?: return null
        val candidateDirs = when (preset) {
            PRESET_WECHAT -> listOf(
                File(extRoot, "Android/data/com.tencent.mm/MicroMsg"),
                File(extRoot, "tencent/MicroMsg")
            )
            PRESET_QQ -> listOf(
                File(extRoot, "Android/data/com.tencent.mobileqq/Tencent/MobileQQ"),
                File(extRoot, "tencent/MobileQQ")
            )
            else -> emptyList()
        }

        val readable = candidateDirs.filter { it.exists() && it.isDirectory && it.canRead() && (it.listFiles()?.isNotEmpty() == true) }
        if (readable.isEmpty()) return null

        val added = JSONArray()
        var skippedDup = 0
        var skippedEmpty = 0
        val skipDirs = skipDirSetFor(preset)

        fun walk(dir: File, relPrefix: String, depth: Int) {
            if (depth > 8 || added.length() >= MAX_SCAN_FILES) return
            val children = dir.listFiles() ?: return
            children.sortBy { it.name.lowercase() }
            for (child in children) {
                if (added.length() >= MAX_SCAN_FILES) return
                val name = child.name
                val rel = if (relPrefix.isEmpty()) name else "$relPrefix/$name"
                if (child.isDirectory) {
                    if (name.startsWith(".") || skipDirs.contains(name.lowercase())) continue
                    walk(child, rel, depth + 1)
                } else if (child.isFile) {
                    if (!isCandidateFilename(name, preset, relPrefix)) continue
                    val size = child.length()
                    if (size <= 0L) {
                        skippedEmpty++
                        continue
                    }
                    val dedupKey = "file:${child.absolutePath.lowercase()}"
                    if (!seenKeys.add(dedupKey)) {
                        skippedDup++
                        continue
                    }
                    val info = inspectFileFast(child) ?: continue
                    val id = UUID.randomUUID().toString().replace("-", "").take(12)
                    sourceMap[id] = TrackSource.LocalFile(child)
                    added.put(JSONObject().apply {
                        put("id", id)
                        put("filename", name)
                        put("relativePath", rel)
                        put("size", size)
                        put("mtimeMs", child.lastModified())
                        put("sourceInfo", info)
                    })
                }
            }
        }

        for (dir in readable) {
            walk(dir, dir.name, 0)
        }

        if (added.length() == 0 && skippedDup == 0) return null
        return JSONObject().apply {
            put("ok", true)
            put("preset", preset)
            put("mode", "legacy")
            put("count", added.length())
            put("skippedDuplicates", skippedDup)
            put("skippedEmpty", skippedEmpty)
            put("tracks", added)
        }
    }

    /**
     * Fast recursive SAF directory scan using raw DocumentsContract cursor queries.
     */
    fun scanTreeUri(treeUri: Uri, preset: String): JSONObject {
        val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
        val resolver = context.contentResolver
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        )

        val added = JSONArray()
        var skippedDup = 0
        var skippedEmpty = 0
        var scannedDirs = 0
        val skipDirs = skipDirSetFor(preset)

        fun walkDoc(parentDocId: String, relPrefix: String, depth: Int) {
            if (depth > 8 || added.length() >= MAX_SCAN_FILES) return
            scannedDirs++
            val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
            val subDirs = mutableListOf<Pair<String, String>>()

            resolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
                val idxId = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                val idxName = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val idxMime = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
                val idxSize = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                val idxMod = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)

                while (cursor.moveToNext() && added.length() < MAX_SCAN_FILES) {
                    val docId = if (idxId >= 0) cursor.getString(idxId) ?: continue else continue
                    val name = if (idxName >= 0) cursor.getString(idxName) ?: "unknown" else "unknown"
                    val mime = if (idxMime >= 0) cursor.getString(idxMime) ?: "" else ""
                    val size = if (idxSize >= 0 && !cursor.isNull(idxSize)) cursor.getLong(idxSize) else -1L
                    val mtime = if (idxMod >= 0 && !cursor.isNull(idxMod)) cursor.getLong(idxMod) else System.currentTimeMillis()
                    val rel = if (relPrefix.isEmpty()) name else "$relPrefix/$name"

                    if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                        if (name.startsWith(".") || skipDirs.contains(name.lowercase())) continue
                        subDirs.add(docId to rel)
                    } else {
                        if (!isCandidateFilename(name, preset, relPrefix)) continue
                        if (size == 0L) {
                            skippedEmpty++
                            continue
                        }
                        val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
                        val dedupKey = "uri:$docUri"
                        if (!seenKeys.add(dedupKey)) {
                            skippedDup++
                            continue
                        }
                        val info = inspectUriFast(docUri, name, size) ?: continue
                        val actualSize = info.optLong("size", if (size > 0) size else 0L)
                        if (actualSize <= 0L) {
                            skippedEmpty++
                            continue
                        }
                        val id = UUID.randomUUID().toString().replace("-", "").take(12)
                        sourceMap[id] = TrackSource.ContentUri(docUri)
                        added.put(JSONObject().apply {
                            put("id", id)
                            put("filename", name)
                            put("relativePath", rel)
                            put("size", actualSize)
                            put("mtimeMs", mtime)
                            put("sourceInfo", info)
                        })
                    }
                }
            }

            // Prioritize voice2 / ptt directories first for instant voice discovery!
            subDirs.sortWith(compareByDescending<Pair<String, String>> { (_, rel) ->
                val lower = rel.lowercase()
                when {
                    lower.endsWith("/voice2") || lower == "voice2" || lower.endsWith("/ptt") || lower == "ptt" -> 3
                    lower.contains("voice") || lower.contains("ptt") -> 2
                    else -> 1
                }
            }.thenBy { it.second.lowercase() })

            for ((subId, subRel) in subDirs) {
                if (added.length() >= MAX_SCAN_FILES) break
                walkDoc(subId, subRel, depth + 1)
            }
        }

        walkDoc(rootDocId, "", 0)

        return JSONObject().apply {
            put("ok", true)
            put("preset", preset)
            put("mode", "saf")
            put("count", added.length())
            put("scannedDirs", scannedDirs)
            put("skippedDuplicates", skippedDup)
            put("skippedEmpty", skippedEmpty)
            put("tracks", added)
        }
    }

    private fun skipDirSetFor(preset: String): Set<String> {
        return when (preset) {
            PRESET_WECHAT -> SKIP_DIRS_WECHAT
            PRESET_QQ -> SKIP_DIRS_QQ
            else -> emptySet()
        }
    }

    private fun isCandidateFilename(name: String, preset: String, relPrefix: String): Boolean {
        if (name.startsWith(".")) return false
        val dot = name.lastIndexOf('.')
        val ext = if (dot > 0) name.substring(dot + 1).lowercase() else ""
        if (ext.isNotEmpty()) {
            return AUDIO_EXTS.contains(ext)
        }
        // Only inspect extensionless files inside voice2 / ptt / custom folders (WeChat/QQ sometimes store extensionless silk)
        val lowerPath = relPrefix.lowercase()
        return preset == PRESET_CUSTOM || lowerPath.contains("voice") || lowerPath.contains("ptt")
    }

    private fun inspectFileFast(file: File): JSONObject? {
        return try {
            val size = file.length()
            if (size <= 0L) return null
            val head = ByteArray(minOf(size, 64L).toInt())
            file.inputStream().use { it.read(head) }
            val ext = file.extension.lowercase()
            val silkOffset = findSilkOffset(head)
            if (silkOffset >= 0 && size <= 2 * 1024 * 1024) {
                val full = file.readBytes()
                return buildSilkInfo(full, silkOffset, ext)
            }
            if (ext.isEmpty() && silkOffset < 0) return null
            buildNonSilkInfo(head, ext, size)
        } catch (_: Exception) {
            null
        }
    }

    private fun inspectUriFast(uri: Uri, filename: String, reportedSize: Long): JSONObject? {
        return try {
            val dot = filename.lastIndexOf('.')
            val ext = if (dot > 0) filename.substring(dot + 1).lowercase() else ""
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val head = ByteArray(64)
                val n = stream.read(head)
                if (n <= 0) return null
                val headSlice = if (n < 64) head.copyOf(n) else head
                val silkOffset = findSilkOffset(headSlice)
                if (silkOffset >= 0) {
                    // Read remaining bytes for exact SILK frame duration if voice file (< 2MB)
                    if (reportedSize in 1..(2 * 1024 * 1024)) {
                        val rest = stream.readBytes()
                        val full = ByteArray(headSlice.size + rest.size)
                        System.arraycopy(headSlice, 0, full, 0, headSlice.size)
                        System.arraycopy(rest, 0, full, headSlice.size, rest.size)
                        return buildSilkInfo(full, silkOffset, ext)
                    }
                    val isTencent = silkOffset == 1 && headSlice[0].toInt() == 0x02
                    return JSONObject().apply {
                        put("kind", if (isTencent) "tencent-silk" else "standard-silk")
                        put("isSilk", true)
                        put("isTencent", isTencent)
                        put("label", if (isTencent) "微信/QQ SILK" else "标准 SILK v3")
                        put("ext", ext)
                        put("size", if (reportedSize > 0) reportedSize else headSlice.size.toLong())
                        put("durationMs", JSONObject.NULL)
                    }
                }
                if (ext.isEmpty()) return null
                buildNonSilkInfo(headSlice, ext, if (reportedSize > 0) reportedSize else headSlice.size.toLong())
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun findSilkOffset(buf: ByteArray): Int {
        val limit = minOf(buf.size, 64) - SILK_MAGIC.size
        if (limit < 0) return -1
        for (i in 0..limit) {
            var match = true
            for (j in SILK_MAGIC.indices) {
                if (buf[i + j] != SILK_MAGIC[j]) {
                    match = false
                    break
                }
            }
            if (match) return i
        }
        return -1
    }

    private fun buildSilkInfo(full: ByteArray, magicOffset: Int, ext: String): JSONObject {
        val isTencent = magicOffset == 1 && full.isNotEmpty() && full[0].toInt() == 0x02
        var offset = magicOffset + SILK_MAGIC.size
        var frames = 0
        while (offset + 2 <= full.size) {
            val lo = full[offset].toInt() and 0xff
            val hi = full[offset + 1].toInt()
            val nBytes = (hi shl 8) or lo
            if (nBytes < 0) break
            if (nBytes == 0) {
                frames++
                offset += 2
                continue
            }
            if (offset + 2 + nBytes > full.size) break
            frames++
            offset += 2 + nBytes
        }
        return JSONObject().apply {
            put("kind", if (isTencent) "tencent-silk" else "standard-silk")
            put("isSilk", true)
            put("isTencent", isTencent)
            put("frames", frames)
            put("durationMs", frames * 20)
            put("label", if (isTencent) "微信/QQ SILK" else "标准 SILK v3")
            put("ext", ext)
            put("size", full.size.toLong())
        }
    }

    private fun buildNonSilkInfo(head: ByteArray, ext: String, size: Long): JSONObject {
        fun startsWith(m: ByteArray): Boolean {
            if (head.size < m.size) return false
            for (i in m.indices) if (head[i] != m[i]) return false
            return true
        }
        val (kind, label) = when {
            startsWith(AMR_WB_MAGIC) -> "amr-wb" to "标准 AMR-WB"
            startsWith(AMR_NB_MAGIC) -> "amr-nb" to "标准 AMR-NB"
            head.size >= 12 && String(head, 0, 4, Charsets.US_ASCII) == "RIFF" && String(head, 8, 4, Charsets.US_ASCII) == "WAVE" -> "wav" to "WAV"
            head.size >= 4 && String(head, 0, 4, Charsets.US_ASCII) == "fLaC" -> "flac" to "FLAC"
            head.size >= 4 && String(head, 0, 4, Charsets.US_ASCII) == "OggS" -> "ogg" to "OGG"
            head.size >= 12 && String(head, 4, 4, Charsets.US_ASCII) == "ftyp" -> "m4a" to "M4A / MP4"
            head.size >= 3 && String(head, 0, 3, Charsets.US_ASCII) == "ID3" -> "mp3" to "MP3"
            head.size >= 2 && (head[0].toInt() and 0xff) == 0xff && (head[1].toInt() and 0xe0) == 0xe0 -> "mp3" to "MP3"
            else -> (if (ext == "pcm") "pcm" else "unknown") to (if (ext.isNotEmpty()) ext.uppercase() else "未知音频")
        }
        return JSONObject().apply {
            put("kind", kind)
            put("isSilk", false)
            put("label", label)
            put("ext", ext)
            put("size", size)
            put("durationMs", JSONObject.NULL)
        }
    }
}
