package io.github.colezy26.silkwave

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.util.Base64
import android.view.ViewGroup
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingMicRequest: PermissionRequest? = null
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val pendingSharedUris = mutableListOf<Uri>()
    @Volatile
    private var webReady = false

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileChooserCallback
        fileChooserCallback = null
        if (callback == null) return@registerForActivityResult

        if (result.resultCode != RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }

        val data = result.data!!
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val audioPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val req = pendingMicRequest
        pendingMicRequest = null
        if (req != null) {
            if (granted) req.grant(req.resources) else req.deny()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySystemBars(isDark = true)

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0C0E12"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0C0E12"))
        }
        root.addView(webView)
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        configureWebView()
        registerBackHandler()

        // Capture any files passed via "Open with SilkWave" or "Share to SilkWave"
        collectIntentUris(intent)

        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        collectIntentUris(intent)
        if (webReady) flushPendingUris()
    }

    fun applySystemBars(isDark: Boolean) {
        val style = if (isDark) {
            SystemBarStyle.dark(Color.TRANSPARENT)
        } else {
            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        }
        enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
        val bgColor = if (isDark) Color.parseColor("#0C0E12") else Color.parseColor("#F1EEE8")
        if (::webView.isInitialized) {
            (webView.parent as? FrameLayout)?.setBackgroundColor(bgColor)
            webView.setBackgroundColor(bgColor)
        }
    }

    fun onWebAppReady() {
        webReady = true
        flushPendingUris()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val baseAssetsHandler = WebViewAssetLoader.AssetsPathHandler(this)
        val wasmSafeAssetsHandler = WebViewAssetLoader.PathHandler { path ->
            val response = baseAssetsHandler.handle(path) ?: return@PathHandler null
            val fixedMime = when {
                path.endsWith(".wasm", ignoreCase = true) -> "application/wasm"
                path.endsWith(".mjs", ignoreCase = true) -> "application/javascript"
                path.endsWith(".js", ignoreCase = true) -> "application/javascript"
                path.endsWith(".css", ignoreCase = true) -> "text/css"
                path.endsWith(".html", ignoreCase = true) -> "text/html"
                else -> response.mimeType
            }
            if (fixedMime != response.mimeType) {
                WebResourceResponse(fixedMime, response.encoding, response.data)
            } else {
                response
            }
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", wasmSafeAssetsHandler)
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        webView.addJavascriptInterface(SilkWaveBridge(this), "SilkWaveAndroid")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") {
                    return assetLoader.shouldInterceptRequest(url)
                }
                // Fully offline app: block unexpected external requests gracefully
                if (url.scheme == "http" || url.scheme == "https") {
                    return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                }
                return null
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback

                val pickIntent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    // Use */* so WeChat/QQ .slk, .aud, .amr and extensionless voice files are all selectable
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    filePickerLauncher.launch(Intent.createChooser(pickIntent, "选择语音或音频文件"))
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                val needsAudio = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                if (!needsAudio) {
                    request.deny()
                    return
                }
                val granted = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.RECORD_AUDIO
                ) == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    request.grant(request.resources)
                } else {
                    pendingMicRequest = request
                    audioPermLauncher.launch(Manifest.permission.RECORD_AUDIO)
                }
            }
        }
    }

    private fun registerBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.__handleBackPress ? window.__handleBackPress() : false") { res ->
                    if (res != "true") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })
    }

    @Suppress("DEPRECATION")
    private fun collectIntentUris(intent: Intent?) {
        if (intent == null) return
        val incoming = mutableListOf<Uri>()
        when (intent.action) {
            Intent.ACTION_VIEW -> {
                intent.data?.let { incoming.add(it) }
            }
            Intent.ACTION_SEND -> {
                val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                uri?.let { incoming.add(it) }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                if (list != null) incoming.addAll(list)
            }
        }
        if (incoming.isNotEmpty()) {
            synchronized(pendingSharedUris) {
                pendingSharedUris.addAll(incoming)
            }
        }
    }

    private fun flushPendingUris() {
        val batch: List<Uri>
        synchronized(pendingSharedUris) {
            if (pendingSharedUris.isEmpty()) return
            batch = pendingSharedUris.toList()
            pendingSharedUris.clear()
        }

        ioExecutor.execute {
            val payload = JSONArray()
            for (uri in batch) {
                try {
                    val name = queryDisplayName(uri)
                    val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: continue
                    if (bytes.isEmpty() || bytes.size > 64 * 1024 * 1024) continue
                    val obj = JSONObject().apply {
                        put("name", name)
                        put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        put("lastModified", System.currentTimeMillis())
                    }
                    payload.put(obj)
                } catch (_: Exception) {
                    // skip unreadable content URIs
                }
            }

            if (payload.length() > 0) {
                val jsonLiteral = JSONObject.quote(payload.toString())
                runOnUiThread {
                    webView.evaluateJavascript(
                        "window.__onNativeFilesReceived && window.__onNativeFilesReceived(JSON.parse($jsonLiteral));",
                        null
                    )
                }
            }
        }
    }

    private fun queryDisplayName(uri: Uri): String {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    val name = cursor.getString(idx)
                    if (!name.isNullOrBlank()) return name
                }
            }
        }
        return uri.lastPathSegment?.substringAfterLast('/')?.ifBlank { "shared_voice.amr" } ?: "shared_voice.amr"
    }

    override fun onDestroy() {
        ioExecutor.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }
}
