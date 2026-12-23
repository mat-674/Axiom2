package dev.axiom2.desktop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder

// Android freezes the entire process group (including the native proxy) when
// Axiom2 becomes cached behind the browser. Rust still owns the listener and
// its lifetime; this service never launches or restarts a proxy on its own.
class ProxyService : Service() {
  override fun onCreate() {
    super.onCreate()
    val channel = "cliproxy"
    checkNotNull(getSystemService(NotificationManager::class.java)).createNotificationChannel(
      NotificationChannel(channel, "CLIProxyAPI", NotificationManager.IMPORTANCE_LOW)
    )
    val open = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
    )
    val notification = Notification.Builder(this, channel)
      .setSmallIcon(android.R.drawable.ic_menu_manage)
      .setContentTitle("CLIProxyAPI включён")
      .setContentText("Нажмите, чтобы вернуться в Axiom2")
      .setContentIntent(open)
      .setOngoing(true)
      .build()
    startForeground(1, notification)
  }

  override fun onBind(intent: Intent?): IBinder? = null
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_NOT_STICKY
}
