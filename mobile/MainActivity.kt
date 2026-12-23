package dev.axiom2.desktop

import android.content.Intent
import android.graphics.Color
import android.graphics.Rect
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Bundle
import android.system.Os
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.annotation.Keep
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnAttach
import java.io.File
import java.net.Inet4Address

class MainActivity : TauriActivity() {
  @Keep
  private external fun setAppPaths(files: String, libraries: String, apk: String, dns: String)

  override fun onCreate(savedInstanceState: Bundle?) {
    // rustls-native-certs otherwise looks for a Termux-specific CA bundle.
    val roots = listOf("/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts")
      .firstOrNull { File(it).isDirectory }
    if (roots != null) Os.setenv("SSL_CERT_DIR", roots, true)
    // Initialise the same library as Wry before it creates any IPC channels.
    // Java and translated ARM libraries need not share a libc environment.
    System.loadLibrary("axiom2_lib")
    updateAppPaths()
    // The WebView host is always dark, even when Android uses light mode.
    val bars = SystemBarStyle.dark(Color.TRANSPARENT)
    enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
    super.onCreate(savedInstanceState)
  }

  override fun onResume() {
    super.onResume()
    updateAppPaths()
  }

  private fun updateAppPaths() {
    // Android has no /etc/resolv.conf for libslirp to read. Pass the current
    // network's IPv4 resolvers, never a hard-coded third-party DNS service.
    val dns = runCatching {
      val cm = getSystemService(ConnectivityManager::class.java) ?: return@runCatching ""
      cm.getLinkProperties(cm.activeNetwork)?.dnsServers.orEmpty()
        .filterIsInstance<Inet4Address>().take(3).joinToString(",") { it.hostAddress.orEmpty() }
    }.getOrDefault("")
    setAppPaths(filesDir.absolutePath, applicationInfo.nativeLibraryDir, applicationInfo.sourceDir, dns)
  }

  // The old process's EOF can arrive after a stop + restart. Only release
  // the service belonging to that process. Wry runs both calls on the UI thread.
  private var proxyPid = 0

  @Keep
  fun setProxyService(pid: Int, running: Boolean): Boolean = runCatching {
    val service = Intent(this, ProxyService::class.java)
    if (running) {
      check(!isFinishing && !isDestroyed && startForegroundService(service) != null)
      proxyPid = pid
    } else if (pid == proxyPid) {
      stopService(service)
      proxyPid = 0
    }
    true
  }.getOrDefault(false)

  override fun onDestroy() {
    if (isFinishing && proxyPid != 0) setProxyService(proxyPid, false)
    super.onDestroy()
  }

  // Invoked via JNI, not an unrestricted JavascriptInterface.
  @Keep
  fun openWebLink(url: String): Boolean = runCatching {
    val uri = Uri.parse(url)
    require(uri.scheme in listOf("https", "http") && !uri.host.isNullOrBlank())
    startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
    true
  }.getOrDefault(false)

  // Wry installs the WebView with Activity.setContentView(View). Own the
  // container instead of changing AppCompat's internal content-frame padding.
  private var reportViewport: (() -> Unit)? = null

  override fun onWebViewHistoryChanged(webView: WebView) {
    super.onWebViewHistoryChanged(webView)
    // The first layout may have run against about:blank. Publish again for
    // the actual page, including a WebView reload with unchanged dimensions.
    webView.post { reportViewport?.invoke() }
  }

  override fun setContentView(view: View?) {
    if (view !is WebView) return super.setContentView(view)
    val host = FrameLayout(this)
    host.setBackgroundColor(0xff191122.toInt())
    host.addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
    val visible = Rect()
    val xy = IntArray(2)
    var lastBounds = ""
    fun fit(delivered: WindowInsetsCompat? = null) {
      if (host.width == 0 || host.height == 0) return
      // Read the original insets even when an ancestor already consumed them.
      val root = host.rootView
      val insets = ViewCompat.getRootWindowInsets(host) ?: delivered
      val bars = insets?.getInsetsIgnoringVisibility(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0
      host.getLocationInWindow(xy)
      val left = xy[0]
      val top = xy[1]
      val right = root.width - left - host.width
      val bottom = root.height - top - host.height
      // Some OEMs/API levels change only the visible frame for adjustResize.
      // Intersect in screen coordinates; never add the keyboard to the nav bar
      // or subtract an area which the window manager has removed already.
      host.getLocationOnScreen(xy)
      host.getWindowVisibleDisplayFrame(visible)
      val x = xy[0]
      val y = xy[1]
      if (!visible.intersect(x, y, x + host.width, y + host.height))
        visible.set(x, y, x + host.width, y + host.height)
      val l = maxOf(visible.left - x, (bars?.left ?: 0) - left)
      val t = maxOf(visible.top - y, (bars?.top ?: 0) - top)
      val r = maxOf(x + host.width - visible.right, (bars?.right ?: 0) - right)
      val b = maxOf(y + host.height - visible.bottom, maxOf(ime, bars?.bottom ?: 0) - bottom)
      val width = host.width - l - r
      val height = host.height - t - b
      if (width <= 0 || height <= 0) return
      val params = view.layoutParams as FrameLayout.LayoutParams
      if (params.leftMargin != l || params.topMargin != t || params.rightMargin != r || params.bottomMargin != b) {
        params.setMargins(l, t, r, b)
        view.layoutParams = params
      }
      // Report only pixel geometry. No JS interface to Android or file access.
      val bounds = "[$width,$height,$t,$b,$ime]"
      if (bounds != lastBounds) {
        lastBounds = bounds
        view.post {
          if (view.isAttachedToWindow && bounds == lastBounds)
            view.evaluateJavascript("window.__axiomBounds=$bounds;window.dispatchEvent(new Event('axiom-viewport'))", null)
        }
      }
    }
    reportViewport = {
      lastBounds = ""
      fit()
    }
    ViewCompat.setOnApplyWindowInsetsListener(host) { _, insets ->
      fit(insets)
      WindowInsetsCompat.CONSUMED
    }
    host.doOnAttach {
      host.viewTreeObserver.addOnGlobalLayoutListener { fit() }
      ViewCompat.requestApplyInsets(host)
    }
    super.setContentView(host)
  }
}
