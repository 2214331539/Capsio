package com.capsio.mobile

import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.math.ceil

class MainActivity : TauriActivity() {
  private var webViewRef: WebView? = null
  private var safeTopDp: Int = 0
  private var safeBottomDp: Int = 0
  private val ioExecutor = Executors.newSingleThreadExecutor()

  companion object {
    private const val MAX_SHARED_PDF_BYTES = 150L * 1024L * 1024L
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    val isNight =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    enableEdgeToEdge(
      statusBarStyle = if (isNight) {
        SystemBarStyle.dark(Color.TRANSPARENT)
      } else {
        SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
      },
      navigationBarStyle = if (isNight) {
        SystemBarStyle.dark(Color.TRANSPARENT)
      } else {
        SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
      }
    )
    super.onCreate(savedInstanceState)
    observeSystemInsets()
    handleIncomingIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = webView
    refreshSafeInsets()
    // Re-apply across cold-start ticks so DOM receives exact insets on first paint.
    webView.postDelayed({ refreshSafeInsets() }, 50)
    webView.postDelayed({ refreshSafeInsets() }, 300)
    webView.postDelayed({ refreshSafeInsets() }, 1000)
    webView.postDelayed({ refreshSafeInsets() }, 2000)
  }

  override fun onDestroy() {
    webViewRef = null
    ioExecutor.shutdown()
    super.onDestroy()
  }

  private fun observeSystemInsets() {
    val contentView = findViewById<android.view.View>(android.R.id.content) ?: window.decorView
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { _, insets ->
      updateInsetsFrom(insets)
      insets
    }
    ViewCompat.requestApplyInsets(contentView)
  }

  private fun refreshSafeInsets() {
    val rootInsets = ViewCompat.getRootWindowInsets(window.decorView)
    if (rootInsets != null) {
      updateInsetsFrom(rootInsets)
    } else {
      applySafeInsetsToWebView()
    }
  }

  private fun updateInsetsFrom(insets: WindowInsetsCompat) {
    val bars = insets.getInsets(
      WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
    )
    val density = resources.displayMetrics.density.coerceAtLeast(1f)
    safeTopDp = ceil(bars.top / density).toInt()
    safeBottomDp = ceil(bars.bottom / density).toInt()
    applySafeInsetsToWebView()
  }

  private fun applySafeInsetsToWebView() {
    val top = safeTopDp
    val bottom = safeBottomDp
    runOnUiThread {
      webViewRef?.evaluateJavascript(
        "(function(){var r=document.documentElement;if(r){r.style.setProperty('--cm-safe-top','${top}px');r.style.setProperty('--cm-safe-bottom','${bottom}px');}})();",
        null
      )
    }
  }

  private fun notifyWebView() {
    runOnUiThread {
      webViewRef?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('capsio-mobile-share'));",
        null
      )
    }
  }

  private fun handleIncomingIntent(intent: Intent?) {
    if (intent == null) return
    val action = intent.action ?: return
    val type = intent.type ?: ""

    if (action == Intent.ACTION_SEND && type.startsWith("text/")) {
      val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
      if (sharedText.isEmpty()) return
      val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
      val payload = JSONObject().apply {
        put("kind", "text")
        put("text", sharedText)
        if (subject.isNotEmpty()) put("subject", subject)
        put("createdAt", System.currentTimeMillis())
      }
      writePendingShare(payload)
      notifyWebView()
      return
    }

    if ((action == Intent.ACTION_SEND || action == Intent.ACTION_VIEW) &&
      (type.equals("application/pdf", ignoreCase = true) || type.isEmpty())
    ) {
      val uri: Uri? = if (action == Intent.ACTION_SEND) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
      } else {
        intent.data
      }
      if (uri != null) {
        stageSharedPdf(uri, intent.getStringExtra(Intent.EXTRA_SUBJECT))
      }
    }
  }

  private fun stageSharedPdf(uri: Uri, subject: String?) {
    // Open the URI input stream and display name while the intent grant is active on the UI
    // thread, then offload the potentially multi-100MB byte copy to a background thread to avoid ANR.
    val opened = try {
      contentResolver.openInputStream(uri)
    } catch (_: Exception) {
      null
    } ?: return
    val displayName = resolveDisplayName(uri)
      ?: subject?.takeIf { it.isNotBlank() }?.let { "$it.pdf" }
      ?: "shared-paper.pdf"
    val targetFilesDir = filesDir

    ioExecutor.execute {
      try {
        val dir = File(targetFilesDir, "pending-shares").apply { mkdirs() }
        val fileId = UUID.randomUUID().toString()
        val outFile = File(dir, "$fileId.pdf")
        var total = 0L
        opened.use { input ->
          FileOutputStream(outFile).use { output ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
              val read = input.read(buffer)
              if (read <= 0) break
              total += read
              if (total > MAX_SHARED_PDF_BYTES) {
                outFile.delete()
                return@execute
              }
              output.write(buffer, 0, read)
            }
          }
        }
        if (total == 0L) {
          outFile.delete()
          return@execute
        }
        val payload = JSONObject().apply {
          put("kind", "pdf")
          put("fileId", fileId)
          put("filename", displayName)
          put("sizeBytes", total)
          if (!subject.isNullOrBlank()) put("subject", subject.trim())
          put("createdAt", System.currentTimeMillis())
        }
        writePendingShare(payload)
        notifyWebView()
      } catch (_: Exception) {
        // Ignore unreadable third-party URIs safely.
      }
    }
  }

  private fun resolveDisplayName(uri: Uri): String? {
    return try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (index >= 0) cursor.getString(index)?.takeIf { it.isNotBlank() } else null
        } else {
          null
        }
      }
    } catch (_: Exception) {
      uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
    }
  }

  private fun writePendingShare(payload: JSONObject) {
    val dir = File(filesDir, "pending-shares").apply { mkdirs() }
    val temp = File(dir, "latest.json.tmp")
    val target = File(dir, "latest.json")
    temp.writeText(payload.toString(), Charsets.UTF_8)
    temp.renameTo(target)
  }
}
