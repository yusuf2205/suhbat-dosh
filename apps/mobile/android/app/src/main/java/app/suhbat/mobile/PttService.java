package app.suhbat.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * The walkie-talkie in the background: while it is on, the app stays in the air (the voice keeps playing with the screen off or
 * another app in front, the position keeps being sent). The page does the work; this service only keeps the process awake and
 * shows a notification with a button to switch it off. Talking itself needs the app open (the microphone is taken on the press).
 */
public class PttService extends Service {
    private static final String CHANNEL = "ptt";
    private static final int ID = 7400;
    static final String ACT_STOP = "app.suhbat.mobile.PTT_STOP";
    private static volatile boolean running = false;
    /** Called when the person presses "Switch off" in the notification: the page leaves the air. */
    static volatile Runnable onStop;
    /** Called when a button of a headset is clicked (play/pause, the hook): the page starts or ends the transmission. */
    static volatile Runnable onKey;
    private PowerManager.WakeLock wake;
    private android.media.session.MediaSession session;

    static void show(Context c, String title) {
        Intent i = new Intent(c, PttService.class).putExtra("title", title);
        try {
            if (running) c.startService(i);
            else ContextCompat.startForegroundService(c, i);
        } catch (Exception ignored) { /* a start from the background may be refused: it goes on while the window is open */ }
    }

    static void hide(Context c) {
        if (!running) return;
        try { c.stopService(new Intent(c, PttService.class)); } catch (Exception ignored) { /* already gone */ }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACT_STOP.equals(intent.getAction())) {
            Runnable r = onStop;
            if (r != null) { try { r.run(); } catch (Exception ignored) { /* the page may be gone */ } }
            stopSelf();
            return START_NOT_STICKY;
        }
        String title = intent == null ? null : intent.getStringExtra("title");
        Notification n = build(title == null ? "" : title);
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
                // the position is only kept while the service is of the location type (needs the permission already granted)
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                        || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
                }
                // the microphone type lets the transmission start from the headset with the screen off (needs the permission already granted)
                if (Build.VERSION.SDK_INT >= 30 && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                }
                startForeground(ID, n, type);
            } else {
                startForeground(ID, n);
            }
            running = true;
        } catch (Exception e) {
            stopSelf();
            return START_NOT_STICKY;
        }
        lock();
        takeButtons();
        return START_NOT_STICKY;
    }

    /** While the walkie-talkie is on, the clicks of the headset button are ours (and only then). */
    private void takeButtons() {
        try {
            if (session != null) return;
            session = new android.media.session.MediaSession(this, "suhbat-ptt");
            session.setCallback(new android.media.session.MediaSession.Callback() {
                @Override
                public boolean onMediaButtonEvent(Intent i) {
                    android.view.KeyEvent e = i == null ? null : i.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                    if (e == null) return false;
                    int k = e.getKeyCode();
                    boolean ours = k == android.view.KeyEvent.KEYCODE_HEADSETHOOK || k == android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                            || k == android.view.KeyEvent.KEYCODE_MEDIA_PLAY || k == android.view.KeyEvent.KEYCODE_MEDIA_PAUSE;
                    if (!ours) return false;
                    if (e.getAction() == android.view.KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0) {
                        Runnable r = onKey;
                        if (r != null) { try { r.run(); } catch (Exception ignored) { /* the page may be gone */ } }
                    }
                    return true;
                }
            });
            session.setPlaybackState(new android.media.session.PlaybackState.Builder()
                    .setActions(android.media.session.PlaybackState.ACTION_PLAY | android.media.session.PlaybackState.ACTION_PAUSE | android.media.session.PlaybackState.ACTION_PLAY_PAUSE)
                    .setState(android.media.session.PlaybackState.STATE_PLAYING, 0, 1f).build());
            session.setActive(true);
        } catch (Exception ignored) { /* the headset button just does nothing */ }
    }

    private Notification build(String chat) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Рация", NotificationManager.IMPORTANCE_LOW);
            nm.createNotificationChannel(ch);
        }
        int flags = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this, 7401, new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags);
        PendingIntent stop = PendingIntent.getService(this, 7402, new Intent(this, PttService.class).setAction(ACT_STOP), flags);
        return new NotificationCompat.Builder(this, CHANNEL)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Рация включена")
                .setContentText(chat)
                .setContentIntent(open)
                .addAction(0, "Открыть", open)
                .addAction(0, "Выключить", stop)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .build();
    }

    private void lock() {
        try {
            if (wake == null) {
                wake = ((PowerManager) getSystemService(Context.POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "suhbat:ptt");
                wake.setReferenceCounted(false);
                wake.acquire(6 * 3600_000L);
            }
        } catch (Exception ignored) { /* the voice may just come with delays */ }
    }

    @Override
    public void onDestroy() {
        running = false;
        try { if (session != null) { session.setActive(false); session.release(); session = null; } } catch (Exception ignored) { /* released */ }
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (Exception ignored) { /* released */ }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
