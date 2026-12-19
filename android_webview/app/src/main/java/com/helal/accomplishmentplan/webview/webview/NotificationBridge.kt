package com.helal.accomplishmentplan.webview.webview

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.helal.accomplishmentplan.webview.MainActivity
import com.helal.accomplishmentplan.webview.R
import org.json.JSONObject

/**
 * Native JavaScript bridge allowing the embedded Accomplishment Plan DB Web App
 * to display Android system notifications for Advance Settlement reminders
 * without requiring paid push infrastructure or exposing sensitive permissions.
 */
class NotificationBridge(
    private val context: Context,
    private val onRequestPermission: () -> Unit,
    private val onPermissionDeniedFallback: (title: String, body: String) -> Unit = { _, _ -> }
) {
    private val mainHandler = Handler(Looper.getMainLooper())

    companion object {
        const val CHANNEL_ID = "advance_settlement_reminders"
        private const val JS_PREFS_NAME = "apdb_notif_prefs"
        private const val KEY_PERMISSION_REQUESTED = "post_notifications_requested"
    }

    init {
        ensureNotificationChannel()
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return

            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = context.getString(R.string.notification_channel_description)
                enableLights(true)
                lightColor = Color.RED
                enableVibration(true)
            }
            manager.createNotificationChannel(channel)
        }
    }

    @JavascriptInterface
    fun isSupported(): Boolean = true

    @JavascriptInterface
    fun getPermissionStatus(): String {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            // On Android 13+ before first prompt, distinguish "default" vs "denied"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) {
                    val requested = context.getSharedPreferences(JS_PREFS_NAME, Context.MODE_PRIVATE)
                        .getBoolean(KEY_PERMISSION_REQUESTED, false)
                    return if (requested) "denied" else "default"
                }
            }
            return "denied"
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                val requested = context.getSharedPreferences(JS_PREFS_NAME, Context.MODE_PRIVATE)
                    .getBoolean(KEY_PERMISSION_REQUESTED, false)
                return if (requested) "denied" else "default"
            }
        }

        return "granted"
    }

    @JavascriptInterface
    fun requestPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.getSharedPreferences(JS_PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_PERMISSION_REQUESTED, true)
                .apply()
            mainHandler.post { onRequestPermission() }
        } else {
            mainHandler.post { onRequestPermission() }
        }
    }

    @JavascriptInterface
    fun showNotification(payloadJson: String): Boolean {
        return try {
            val json = JSONObject(payloadJson)
            val taskId = json.optString("id", "default").ifBlank { "default" }
            val title = json.optString("title", context.getString(R.string.app_name))
                .ifBlank { context.getString(R.string.app_name) }
            val body = json.optString("body", "")
            val isUrgent = json.optBoolean("urgent", false) || json.optBoolean("overdue", false)

            if (getPermissionStatus() != "granted") {
                mainHandler.post { onPermissionDeniedFallback(title, body) }
                return false
            }

            ensureNotificationChannel()

            val launchIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntentFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                taskId.hashCode(),
                launchIntent,
                pendingIntentFlags
            )

            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_notification_alert)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(
                    if (isUrgent) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT
                )
                .setCategory(
                    if (isUrgent) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_REMINDER
                )
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setContentIntent(pendingIntent)

            if (isUrgent) {
                builder.setColor(Color.parseColor("#DC2626"))
            } else {
                builder.setColor(Color.parseColor("#1976D2"))
            }

            val notificationId = ("apdb_adv_$taskId").hashCode()
            NotificationManagerCompat.from(context).notify(notificationId, builder.build())
            true
        } catch (_: Throwable) {
            false
        }
    }
}
