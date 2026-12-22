package com.ryanengine.app

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    OverlayBridge.init(applicationContext, this)
  }

  override fun onResume() {
    super.onResume()
    OverlayBridge.init(applicationContext, this)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    OverlayBridge.attachWebView(webView)
  }
}
