# Keep WebView JavaScript download bridge intact under R8 minification
-keepclassmembers class com.helal.accomplishmentplan.webview.webview.DownloadBridge {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep WebView JavaScript notification bridge intact under R8 minification
-keepclassmembers class com.helal.accomplishmentplan.webview.webview.NotificationBridge {
    @android.webkit.JavascriptInterface <methods>;
}
