package com.capsio.mobile

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

class MainActivity : TauriActivity() {
  private var webViewRef: WebView? = null

  companion object {
    private const val MAX_SHARED_PDF_BYTES = 150L * 1024L * 1024L
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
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
    try {
      val dir = File(filesDir, "pending-shares").apply { mkdirs() }
      val fileId = UUID.randomUUID().toString()
      val outFile = File(dir, "$fileId.pdf")
      var total = 0L
      val opened = contentResolver.openInputStream(uri) ?: return
      opened.use { input ->
        FileOutputStream(outFile).use { output ->
          val buffer = ByteArray(64 * 1024)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            total += read
            if (total > MAX_SHARED_PDF_BYTES) {
              outFile.delete()
              return
            }
            output.write(buffer, 0, read)
          }
        }
      }
      if (total == 0L) {
        outFile.delete()
        return
      }
      val displayName = resolveDisplayName(uri)
        ?: subject?.takeIf { it.isNotBlank() }?.let { "$it.pdf" }
        ?: "shared-paper.pdf"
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
