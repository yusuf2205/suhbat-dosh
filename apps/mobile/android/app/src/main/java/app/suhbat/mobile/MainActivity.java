package app.suhbat.mobile;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.JavascriptInterface;

import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    private NearbyBridge nearby;

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == NearbyBridge.REQ_PICK) { if (nearby != null) nearby.onFilePicked(resultCode, data); return; }
        super.onActivityResult(requestCode, resultCode, data);
    }

    static final int REQ_MEDIA = 7101;
    static final int REQ_CONTACTS = 7103;

    private void contactsResult(String json, String reason) {
        final String js = "(function(){try{window.__contactsLoaded&&window.__contactsLoaded(" + (json == null ? "null" : json) + "," + org.json.JSONObject.quote(reason) + ")}catch(e){}})()";
        runOnUiThread(() -> getBridge().getWebView().evaluateJavascript(js, null));
    }

    /** The phone book as [{name, phones: [...]}], grouped by contact. Read on a worker thread; the number is as the person typed it. */
    private void loadContacts() {
        new Thread(() -> {
            try {
                java.util.LinkedHashMap<String, org.json.JSONObject> byId = new java.util.LinkedHashMap<>();
                String[] cols = { android.provider.ContactsContract.CommonDataKinds.Phone.CONTACT_ID, android.provider.ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, android.provider.ContactsContract.CommonDataKinds.Phone.NUMBER };
                try (android.database.Cursor c = getContentResolver().query(android.provider.ContactsContract.CommonDataKinds.Phone.CONTENT_URI, cols, null, null, null)) {
                    while (c != null && c.moveToNext() && byId.size() < 5000) {
                        String id = c.getString(0);
                        String num = c.getString(2);
                        if (id == null || num == null) continue;
                        org.json.JSONObject o = byId.get(id);
                        if (o == null) { o = new org.json.JSONObject(); o.put("name", c.getString(1) == null ? "" : c.getString(1)); o.put("phones", new org.json.JSONArray()); byId.put(id, o); }
                        o.getJSONArray("phones").put(num);
                    }
                }
                org.json.JSONArray all = new org.json.JSONArray();
                for (org.json.JSONObject o : byId.values()) all.put(o);
                contactsResult(all.toString(), "");
            } catch (Exception e) { contactsResult(null, "failed"); }
        }).start();
    }

    private void galleryResult(String url, boolean ok, String reason) {
        final String js = "(function(){try{window.__gallerySaved&&window.__gallerySaved(" + org.json.JSONObject.quote(url) + "," + ok + "," + org.json.JSONObject.quote(reason) + ")}catch(e){}})()";
        runOnUiThread(() -> getBridge().getWebView().evaluateJavascript(js, null));
    }

    /** Copies a downloaded picture or video into the shared gallery. */
    private boolean saveMedia(java.io.File src, String name, String mime) throws java.io.IOException {
        String safe = (name == null || name.isEmpty() ? "file" : name).replaceAll("[\\\\/:*?\"<>|]", "_");
        String type = (mime != null && !mime.isEmpty()) ? mime : "image/jpeg";
        boolean video = type.startsWith("video/");
        if (Build.VERSION.SDK_INT >= 29) {
            android.content.ContentValues v = new android.content.ContentValues();
            v.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, safe);
            v.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, type);
            v.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, (video ? "Movies/" : "Pictures/") + "Suhbat-dosh");
            v.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1);
            Uri base = video ? android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI : android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
            Uri uri = getContentResolver().insert(base, v);
            if (uri == null) return false;
            try (java.io.InputStream in = new java.io.FileInputStream(src); java.io.OutputStream out = getContentResolver().openOutputStream(uri)) {
                if (out == null) return false;
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            v.clear();
            v.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0);
            getContentResolver().update(uri, v, null, null);
            return true;
        }
        java.io.File dir = new java.io.File(android.os.Environment.getExternalStoragePublicDirectory(video ? android.os.Environment.DIRECTORY_MOVIES : android.os.Environment.DIRECTORY_PICTURES), "Suhbat-dosh");
        if (!dir.isDirectory() && !dir.mkdirs()) return false;
        java.io.File out = new java.io.File(dir, safe);
        try (java.io.InputStream in = new java.io.FileInputStream(src); java.io.FileOutputStream os = new java.io.FileOutputStream(out)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
        }
        android.media.MediaScannerConnection.scanFile(this, new String[] { out.getPath() }, new String[] { type }, null);
        return true;
    }

    private void mediaResult(boolean ok) {
        runOnUiThread(() -> getBridge().getWebView().evaluateJavascript("(function(){try{window.__mediaPerm&&window.__mediaPerm(" + ok + ")}catch(e){}})()", null));
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == REQ_MEDIA) {
            boolean ok = grantResults.length > 0;
            for (int r : grantResults) if (r != PackageManager.PERMISSION_GRANTED) ok = false;
            mediaResult(ok);
            return;
        }
        if (requestCode == REQ_CONTACTS) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) loadContacts(); else contactsResult(null, "permission");
            return;
        }
        if (requestCode == NearbyBridge.REQ_PERM) { if (nearby != null) nearby.onPermissionResult(grantResults); return; }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        nearby = NearbyBridge.get(this);
        nearby.attach(this, getBridge().getWebView());
        getBridge().getWebView().addJavascriptInterface(new NativeBridge(), "SuhbatNative");
        Updater.restore(this);
        applyWebProxy(false);
        // Back: close the topmost thing inside the app (menu, dialog, settings page, chat); at the very top just go to the
        // background, like Telegram, instead of destroying the activity.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                getBridge().getWebView().evaluateJavascript(
                        "(function(){try{return !!(window.__nativeBack&&window.__nativeBack())}catch(e){return false}})()",
                        value -> {
                            if (!"true".equals(value)) moveTaskToBack(true);
                        });
            }
        });
        askNotificationPermission();
        startBackground();
        showOverLockScreen(getIntent());
        getBridge().getWebView().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (openExternally(request.getUrl())) return true;
                return super.shouldOverrideUrlLoading(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (openExternally(Uri.parse(url))) return true;
                return super.shouldOverrideUrlLoading(view, url);
            }

            /** Previews of what came directly, and files handed over by another app (see NearbyBridge). Only our own pages may ask. */
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                String path = u.getPath();
                if (path != null && path.startsWith("/__nb/") && ownHost(u)) return nearby.intercept(u, request.getRequestHeaders());
                return super.shouldInterceptRequest(view, request);
            }

            /** The messenger cannot be loaded and nothing was saved for a start without network yet: the local page still offers "Nearby". */
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request.isForMainFrame() && !"localhost".equals(request.getUrl().getHost())) {
                    view.post(() -> view.loadUrl(getBridge().getLocalUrl() + "/offline.html"));
                }
            }

            /** Android may kill the web renderer while the app waits in the background (e.g. in Telegram): start over, not a white screen. */
            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                runOnUiThread(() -> recreate());
                return true;
            }
        });
    }

    private boolean ownHost(Uri u) {
        String host = u.getHost();
        if ("localhost".equals(host)) return true;
        String origin = getSharedPreferences(PushService.PREFS, MODE_PRIVATE).getString(PushService.KEY_ORIGIN, null);
        return host != null && host.equals(Uri.parse(origin != null ? origin : "https://suhbat-dosh.uz").getHost());
    }

    /** "Share" from another app: the files wait for the page, which asks where to send them. */
    private void takeShareIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
        java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else {
            java.util.ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        intent.setAction(Intent.ACTION_MAIN);
        intent.removeExtra(Intent.EXTRA_STREAM);
        if (!uris.isEmpty() || text != null) nearby.setShared(uris, text);
    }

    /** Back from another app: if the page is empty or stranded on a foreign site, load the messenger again. */
    private void checkPageHealth() {
        try {
            final WebView wv = getBridge().getWebView();
            String saved = getSharedPreferences(PushService.PREFS, MODE_PRIVATE).getString(PushService.KEY_ORIGIN, null);
            final String origin = saved != null ? saved : "https://suhbat-dosh.uz";
            wv.evaluateJavascript(
                    "(function(){return (location.origin||'')+'|'+((document.body&&document.body.children.length)||0)})()",
                    v -> {
                        String s = v == null ? "" : v.replace("\"", "");
                        String[] p = s.split("\\|");
                        boolean local = p.length > 0 && (p[0].equals("https://localhost") || p[0].equals("http://localhost"));
                        boolean sameOrigin = p.length > 0 && (local || p[0].equals(origin));
                        boolean empty = p.length < 2 || "0".equals(p[1]);
                        if (!sameOrigin || empty) wv.loadUrl(origin);
                    });
        } catch (Exception ignored) { /* bridge not ready yet */ }
    }

    /** An incoming-call notification opens the app on top of the lock screen and wakes the display. */
    private void showOverLockScreen(Intent intent) {
        if (intent == null || !intent.getBooleanExtra("incoming_call", false)) return;
        try {
            if (Build.VERSION.SDK_INT >= 27) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } else {
                getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | android.view.WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
            }
            intent.removeExtra("incoming_call");
        } catch (Exception ignored) { /* best effort */ }
    }

    /** Once: ask Android not to put the app to sleep (otherwise the phone may delay messages in Doze). */
    private void askBatteryExemptionOnce() {
        try {
            android.content.SharedPreferences p = getSharedPreferences(PushService.PREFS, MODE_PRIVATE);
            if (p.getBoolean("battery_asked", false)) return;
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null || pm.isIgnoringBatteryOptimizations(getPackageName())) return;
            p.edit().putBoolean("battery_asked", true).apply();
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
            startActivity(i);
        } catch (Exception ignored) { /* the settings row still offers it */ }
    }

    private void startBackground() {
        String o = getSharedPreferences(PushService.PREFS, MODE_PRIVATE).getString(PushService.KEY_ORIGIN, null);
        if (o == null) return;
        try {
            ContextCompat.startForegroundService(this, new Intent(this, PushService.class));
        } catch (Exception ignored) { /* retried on the next start */ }
    }

    private void askNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 71);
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        checkPageHealth();
        PushService.appVisible = true;
        android.app.NotificationManager nm = (android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.cancel(PushService.ID_CALL);
        openChatFromIntent(getIntent());
        takeShareIntent(getIntent());
    }

    @Override
    public void onPause() {
        // keep the sign-in cookie on disk: the app may be killed in the background
        try { android.webkit.CookieManager.getInstance().flush(); } catch (Exception ignored) { /* best effort */ }
        PushService.appVisible = false;
        super.onPause();
        Updater.installIfReady(getApplicationContext());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        showOverLockScreen(intent);
    }

    private void openChatFromIntent(Intent intent) {
        if (intent == null) return;
        if (intent.getBooleanExtra("install_update", false)) {
            intent.removeExtra("install_update");
            Updater.installSession(this, true);
        }
        int id = intent.getIntExtra("chat_id", 0);
        if (id <= 0) return;
        intent.removeExtra("chat_id");
        final String js = "window.__openChat&&window.__openChat(" + id + ")";
        getBridge().getWebView().postDelayed(() -> getBridge().getWebView().evaluateJavascript(js, null), 600);
    }

    /** Methods the web client may call (it runs from the user's own server). */
    /** The page's own requests go through the chosen proxy too (WebView proxy override). */
    void applyWebProxy(boolean reload) {
        try {
            if (!androidx.webkit.WebViewFeature.isFeatureSupported(androidx.webkit.WebViewFeature.PROXY_OVERRIDE)) return;
            String p = ProxyCfg.get(this);
            androidx.webkit.ProxyController pc = androidx.webkit.ProxyController.getInstance();
            java.util.concurrent.Executor ex = ContextCompat.getMainExecutor(this);
            Runnable done = () -> { if (reload) getBridge().getWebView().reload(); };
            if (p == null || p.isEmpty()) pc.clearProxyOverride(ex, done);
            else pc.setProxyOverride(new androidx.webkit.ProxyConfig.Builder().addProxyRule(p).addDirect().build(), ex, done);
        } catch (Throwable ignored) { /* an old WebView: the proxy works for the native parts only */ }
    }

    public class NativeBridge {
        /** The proxy address now in use ("" = direct). */
        @JavascriptInterface
        public String getProxy() { return ProxyCfg.get(MainActivity.this); }

        /** Sets the proxy; returns the normalised address, or "!" when it is not an address. The page is reloaded to use it. */
        @JavascriptInterface
        public String setProxy(String input) {
            String n = ProxyCfg.normalize(input);
            if (n == null) return "!";
            ProxyCfg.set(MainActivity.this, n);
            runOnUiThread(() -> applyWebProxy(true));
            PushService.proxyChanged();
            return n;
        }

        @JavascriptInterface
        public void configure(String origin) {
            if (origin == null || !(origin.startsWith("https://") || origin.startsWith("http://"))) return;
            getSharedPreferences(PushService.PREFS, MODE_PRIVATE).edit().putString(PushService.KEY_ORIGIN, origin).apply();
            runOnUiThread(() -> { startBackground(); askBatteryExemptionOnce(); });
        }

        /** Screenshot protection: no screenshots, no screen recording, a blank preview in the recent-apps list. */
        @JavascriptInterface
        public void setSecure(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().setFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE, android.view.WindowManager.LayoutParams.FLAG_SECURE);
                else getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
            });
        }

        /** Voice and video messages: ask for the microphone (and the camera) now; the answer comes back to window.__mediaPerm(true|false). */
        @JavascriptInterface
        public void requestMedia(boolean video) {
            runOnUiThread(() -> {
                java.util.ArrayList<String> need = new java.util.ArrayList<>();
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.RECORD_AUDIO);
                if (video && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.CAMERA);
                if (need.isEmpty()) { mediaResult(true); return; }
                ActivityCompat.requestPermissions(MainActivity.this, need.toArray(new String[0]), REQ_MEDIA);
            });
        }

        /** The app's own page in the phone settings (Permissions), for a refusal that cannot be asked again. */
        @JavascriptInterface
        public void openAppSettings() {
            runOnUiThread(() -> {
                try { startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } catch (Exception ignored) { /* none */ }
            });
        }

        @JavascriptInterface
        public boolean isBatteryUnrestricted() {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            return pm == null || pm.isIgnoringBatteryOptimizations(getPackageName());
        }

        @JavascriptInterface
        public void openBatterySettings() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
                    startActivity(i);
                } catch (Exception e) {
                    try { startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (Exception ignored) { /* none */ }
                }
            });
        }

        /** Links, phone numbers and e-mail addresses open in the matching app (browser, dialer, mail). */
        @JavascriptInterface
        public void openUrl(String url) {
            if (url == null || !url.matches("(?i)^(https?://|tel:|mailto:|geo:).*")) return;
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                } catch (Exception e) {
                    android.widget.Toast.makeText(MainActivity.this, "Не удалось открыть: " + url, android.widget.Toast.LENGTH_SHORT).show();
                }
            });
        }

        private final java.util.concurrent.ExecutorService prefetchQueue = java.util.concurrent.Executors.newSingleThreadExecutor();

        private String sha1(String v) {
            try {
                byte[] d = java.security.MessageDigest.getInstance("SHA-1").digest(v.getBytes("UTF-8"));
                StringBuilder sb = new StringBuilder();
                for (byte x : d) sb.append(String.format("%02x", x));
                return sb.toString();
            } catch (Exception e) { return Integer.toHexString(v.hashCode()); }
        }

        /** A file id never changes its content, so one download is reused: the second tap (or a prefetch) opens at once. */
        /**
         * The type of a document by its name. MimeTypeMap.getFileExtensionFromUrl gives nothing for a name with Cyrillic letters or spaces ("договор.docx"),
         * and a file without a type is offered to no program: the extension is taken from the name itself, and Office types are known here.
         */
        private String typeFor(String name, String mime) {
            String n = name == null ? "" : name;
            int dot = n.lastIndexOf('.');
            String ext = dot >= 0 && dot < n.length() - 1 ? n.substring(dot + 1).toLowerCase(java.util.Locale.ROOT) : "";
            String t = null;
            switch (ext) {
                case "doc": t = "application/msword"; break;
                case "docx": t = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"; break;
                case "xls": t = "application/vnd.ms-excel"; break;
                case "xlsx": t = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"; break;
                case "ppt": t = "application/vnd.ms-powerpoint"; break;
                case "pptx": t = "application/vnd.openxmlformats-officedocument.presentationml.presentation"; break;
                case "odt": t = "application/vnd.oasis.opendocument.text"; break;
                case "ods": t = "application/vnd.oasis.opendocument.spreadsheet"; break;
                case "odp": t = "application/vnd.oasis.opendocument.presentation"; break;
                case "rtf": t = "application/rtf"; break;
                case "csv": t = "text/csv"; break;
                case "pdf": t = "application/pdf"; break;
                default: break;
            }
            if (t == null && !ext.isEmpty()) t = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (t == null) t = (mime != null && !mime.isEmpty() && !mime.equals("application/octet-stream")) ? mime : "*/*";
            return t;
        }

        private java.io.File cacheTarget(String url, String name) {
            String clean = url.contains("?") ? url.substring(0, url.indexOf('?')) : url;
            java.io.File dir = new java.io.File(new java.io.File(getCacheDir(), "files"), sha1(clean));
            String safe = (name == null || name.isEmpty() ? "file" : name).replaceAll("[\\\\/:*?\"<>|]", "_");
            return new java.io.File(dir, safe);
        }

        private java.io.File download(String origin, String url, String name) throws java.io.IOException {
            java.io.File f = cacheTarget(url, name);
            if (f.isFile() && f.length() > 0) return f;
            synchronized (this) {
                if (f.isFile() && f.length() > 0) return f;
                f.getParentFile().mkdirs();
                String cookie = android.webkit.CookieManager.getInstance().getCookie(origin);
                okhttp3.Request.Builder rb = new okhttp3.Request.Builder().url(url);
                if (cookie != null) rb.header("Cookie", cookie);
                java.io.File part = new java.io.File(f.getPath() + ".part");
                try (okhttp3.Response r = ProxyCfg.client(MainActivity.this).newCall(rb.build()).execute()) {
                    if (!r.isSuccessful() || r.body() == null) throw new java.io.IOException("HTTP " + r.code());
                    try (java.io.InputStream in = r.body().byteStream(); java.io.FileOutputStream out = new java.io.FileOutputStream(part)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                }
                if (!part.renameTo(f)) throw new java.io.IOException("rename");
                trimCache();
                return f;
            }
        }

        /** Keep the opened-files cache below ~400 MB (oldest folders go first). */
        private void trimCache() {
            try {
                java.io.File root = new java.io.File(getCacheDir(), "files");
                java.io.File[] dirs = root.listFiles();
                if (dirs == null) return;
                long total = 0;
                for (java.io.File d : dirs) { java.io.File[] fs = d.listFiles(); if (fs != null) for (java.io.File x : fs) total += x.length(); }
                if (total < 400L * 1024 * 1024) return;
                java.util.Arrays.sort(dirs, (p, q) -> Long.compare(p.lastModified(), q.lastModified()));
                for (java.io.File d : dirs) {
                    java.io.File[] fs = d.listFiles();
                    if (fs != null) for (java.io.File x : fs) { total -= x.length(); x.delete(); }
                    d.delete();
                    if (total < 300L * 1024 * 1024) break;
                }
            } catch (Exception ignored) { /* best effort */ }
        }

        private boolean ownUrl(String url) {
            String origin = getSharedPreferences(PushService.PREFS, MODE_PRIVATE).getString(PushService.KEY_ORIGIN, null);
            return url != null && origin != null && url.startsWith(origin + "/");
        }

        private String originPref() {
            return getSharedPreferences(PushService.PREFS, MODE_PRIVATE).getString(PushService.KEY_ORIGIN, null);
        }

        /** 'wifi' | 'cellular' | 'roaming' | 'none': the auto-download settings are chosen per network. */
        @JavascriptInterface
        public String networkType() {
            try {
                android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                android.net.Network n = cm.getActiveNetwork();
                android.net.NetworkCapabilities c = n == null ? null : cm.getNetworkCapabilities(n);
                if (c == null) return "none";
                if (c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) || c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)) return "wifi";
                if (c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR)) {
                    return c.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING) ? "cellular" : "roaming";
                }
                return "wifi";
            } catch (Exception e) { return "wifi"; }
        }

        /** Quietly fetch a received document in the background so that opening it later is instant. */
        @JavascriptInterface
        public void prefetchFile(String url, String name) {
            if (!ownUrl(url)) return;
            final String origin = originPref();
            prefetchQueue.execute(() -> {
                try { download(origin, url, name); } catch (Exception ignored) { /* it will be fetched on tap */ }
            });
        }

        /** The phone book for "people from your contacts": asks for the permission once; the page hears the answer in window.__contactsLoaded(list, reason). */
        @JavascriptInterface
        public void readContacts() {
            if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> ActivityCompat.requestPermissions(MainActivity.this, new String[] { Manifest.permission.READ_CONTACTS }, REQ_CONTACTS));
                return;
            }
            loadContacts();
        }

        /** A photo or a video into the gallery (Pictures/Suhbat-dosh or Movies/Suhbat-dosh); the page hears the result in window.__gallerySaved(url, ok, reason). */
        @JavascriptInterface
        public void saveToGallery(String url, String name, String mime) {
            if (!ownUrl(url)) return;
            final String origin = originPref();
            if (Build.VERSION.SDK_INT < 29 && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(MainActivity.this, new String[] { Manifest.permission.WRITE_EXTERNAL_STORAGE }, 7102);
                galleryResult(url, false, "permission");
                return;
            }
            new Thread(() -> {
                boolean ok = false;
                try {
                    java.io.File f = download(origin, url, name);
                    ok = saveMedia(f, name, mime);
                } catch (Exception ignored) { /* reported as failed */ }
                galleryResult(url, ok, ok ? "" : "failed");
            }).start();
        }

        /** Open a received file in the matching app (Word, Excel, PDF ...). Already downloaded: at once. */
        @JavascriptInterface
        public void openFile(String url, String name, String mime) {
            if (!ownUrl(url)) return;
            final String origin = originPref();
            final boolean ready = cacheTarget(url, name).isFile();
            if (!ready) runOnUiThread(() -> android.widget.Toast.makeText(MainActivity.this, "Загружаю файл…", android.widget.Toast.LENGTH_SHORT).show());
            new Thread(() -> {
                try {
                    java.io.File f = download(origin, url, name);
                    f.setLastModified(System.currentTimeMillis());
                    String type = typeFor(f.getName(), mime);
                    Uri uri = androidx.core.content.FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", f);
                    Intent i = new Intent(Intent.ACTION_VIEW);
                    i.setDataAndType(uri, type);
                    i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    runOnUiThread(() -> {
                        try { startActivity(Intent.createChooser(i, null)); } catch (ActivityNotFoundException e) {
                            // nobody claims this exact type: offer every program that can open a file at all
                            try {
                                Intent any = new Intent(Intent.ACTION_VIEW);
                                any.setDataAndType(uri, "*/*");
                                any.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                                startActivity(Intent.createChooser(any, null));
                            } catch (ActivityNotFoundException e2) {
                                android.widget.Toast.makeText(MainActivity.this, "Нет приложения для этого файла", android.widget.Toast.LENGTH_LONG).show();
                            }
                        }
                    });
                } catch (Exception e) {
                    runOnUiThread(() -> android.widget.Toast.makeText(MainActivity.this, "Не удалось открыть файл", android.widget.Toast.LENGTH_LONG).show());
                }
            }).start();
        }

        /** Background download of a newer APK; the result is read with updateState(). */
        @JavascriptInterface
        public void downloadUpdate(String url, String version) {
            final String origin = getSharedPreferences(PushService.PREFS, MODE_PRIVATE).getString(PushService.KEY_ORIGIN, null);
            if (url == null || version == null || origin == null || !url.startsWith(origin + "/downloads/")) return;
            Updater.download(getApplicationContext(), origin, url, version);
        }

        /** The real installed version (the user-agent string can be stale). */
        /** Walkie-talkie in the background: on = keep the app awake with a notification (title = the chat); off = let it sleep. */
        @JavascriptInterface
        public void pttBackground(boolean on, String title) {
            if (on) {
                PttService.onStop = () -> runOnUiThread(() -> getBridge().getWebView().evaluateJavascript("(function(){try{window.__pttStop&&window.__pttStop()}catch(e){}})()", null));
                PttService.onKey = () -> runOnUiThread(() -> getBridge().getWebView().evaluateJavascript("(function(){try{window.__pttHeadset&&window.__pttHeadset()}catch(e){}})()", null));
                PttService.show(getApplicationContext(), title == null ? "" : title);
            } else {
                PttService.hide(getApplicationContext());
            }
        }

        /** Call audio routing: on = the call is live (speaker = loudspeaker instead of the earpiece); off = back to normal. */
        @JavascriptInterface
        public void callAudio(boolean on, boolean speaker) {
            runOnUiThread(() -> {
                android.media.AudioManager am = (android.media.AudioManager) getSystemService(Context.AUDIO_SERVICE);
                if (am == null) return;
                if (on) {
                    am.setMode(android.media.AudioManager.MODE_IN_COMMUNICATION);
                    route(am, speaker);
                } else {
                    route(am, false);
                    am.setMode(android.media.AudioManager.MODE_NORMAL);
                }
            });
        }

        @JavascriptInterface
        public void setSpeaker(boolean on) {
            runOnUiThread(() -> {
                android.media.AudioManager am = (android.media.AudioManager) getSystemService(Context.AUDIO_SERVICE);
                if (am != null) route(am, on);
            });
        }

        private void route(android.media.AudioManager am, boolean speaker) {
            try {
                if (Build.VERSION.SDK_INT >= 31) {
                    if (speaker) {
                        for (android.media.AudioDeviceInfo d : am.getAvailableCommunicationDevices()) {
                            if (d.getType() == android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) { am.setCommunicationDevice(d); return; }
                        }
                    } else {
                        am.clearCommunicationDevice();
                        return;
                    }
                }
            } catch (Exception ignored) { /* fall back below */ }
            am.setSpeakerphoneOn(speaker);
        }

        @JavascriptInterface
        public String appVersion() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String updateState() {
            return "{\"state\":\"" + Updater.state + "\",\"version\":\"" + Updater.version + "\",\"percent\":" + Updater.percent + ",\"error\":\"" + Updater.lastError.replace("\\", " ").replace("\"", "'") + "\"}";
        }

        @JavascriptInterface
        public void installUpdate() {
            runOnUiThread(() -> Updater.installSession(MainActivity.this, true));
        }

        // ---- messaging without internet between phones that are near each other (see NearbyBridge / nearby.js)
        @JavascriptInterface public boolean nearbySupported() { return nearby.supported(); }
        @JavascriptInterface public String nearbyDeviceId() { return nearby.deviceId(); }
        @JavascriptInterface public String nearbyKvGet(String k) { return nearby.kvGet(k); }
        @JavascriptInterface public void nearbyKvSet(String k, String v) { nearby.kvSet(k, v); }
        @JavascriptInterface public boolean nearbyHasPermissions() { return nearby.hasPermissions(); }
        @JavascriptInterface public String nearbyRadios() { return nearby.radios(); }
        @JavascriptInterface public String nearbyStart(String name, boolean advertise, boolean discover) { return nearby.start(name, advertise, discover); }
        @JavascriptInterface public void nearbyStopFinding() { nearby.stopFinding(); }
        @JavascriptInterface public void nearbyStopAll() { nearby.stopAll(); }
        @JavascriptInterface public String nearbyState() { return nearby.state(); }
        @JavascriptInterface public void nearbyConnect(String id) { nearby.connect(id); }
        @JavascriptInterface public void nearbyJoinRoom(String id) { nearby.joinRoom(id); }
        @JavascriptInterface public void nearbyAccept(String id) { nearby.accept(id); }
        @JavascriptInterface public void nearbyReject(String id) { nearby.reject(id); }
        @JavascriptInterface public void nearbyDisconnect(String id) { nearby.disconnect(id); }
        @JavascriptInterface public void nearbyTrust(String id) { nearby.trust(id); }
        @JavascriptInterface public void nearbyReady(String id) { nearby.ready(id); }
        @JavascriptInterface public void nearbyLabel(String id, String name) { nearby.label(id, name); }
        @JavascriptInterface public boolean nearbySend(String id, String text) { return nearby.sendBytes(id, text); }
        @JavascriptInterface public void nearbySaveText(String peer, String name, String dir, String text) { nearby.saveText(peer, name, dir, text, 0); }
        @JavascriptInterface public void nearbyPickFiles(String targets, long chatId) { runOnUiThread(() -> nearby.pickFiles(targets, chatId)); }
        @JavascriptInterface public void nearbyAcceptFile(String tid, boolean yes) { nearby.acceptFile(tid, yes); }
        @JavascriptInterface public void nearbyCancel(String tid) { nearby.cancel(tid); }
        @JavascriptInterface public void nearbyRetry(String tid) { nearby.retry(tid); }
        @JavascriptInterface public String nearbyItems(String peer) { return nearby.items(peer); }
        @JavascriptInterface public String nearbyReceived() { return nearby.received(); }
        @JavascriptInterface public String nearbyRecent() { return nearby.recent(); }
        @JavascriptInterface public String nearbyStats() { return nearby.stats(); }
        @JavascriptInterface public void nearbyImportOld(String json) { nearby.importOld(json); }
        @JavascriptInterface public String nearbyImportBegin(String name, String mime, String from) { return nearby.importBegin(name, mime, from); }
        @JavascriptInterface public boolean nearbyImportChunk(String handle, String base64) { return nearby.importChunk(handle, base64); }
        @JavascriptInterface public String nearbyImportEnd(String handle) { return String.valueOf(nearby.importEnd(handle)); }
        @JavascriptInterface public boolean nearbyOpenItem(long id) { return nearby.openItem(id); }
        @JavascriptInterface public boolean nearbyShareItem(long id) { return nearby.shareItem(id); }
        @JavascriptInterface public void nearbySaveItem(long id) { nearby.saveItem(id); }
        @JavascriptInterface public void nearbyDeleteItem(long id) { nearby.deleteItem(id); }
        @JavascriptInterface public String nearbySharedInfo() { return nearby.sharedInfo(); }
        @JavascriptInterface public void nearbySendShared(String targets) { nearby.sendShared(targets); }
        @JavascriptInterface public void nearbyClearShared() { nearby.clearShared(); }
        @JavascriptInterface public void nearbyPickHold(String mime) { runOnUiThread(() -> nearby.pickHold(mime)); }
        @JavascriptInterface public void nearbySharedRemove(int i) { nearby.sharedRemove(i); }
        @JavascriptInterface public void nearbyRoomStart(String name, String endpoint) { runOnUiThread(() -> nearby.roomStart(name, endpoint)); }
        @JavascriptInterface public void nearbyRoomStop() { runOnUiThread(() -> nearby.roomStop()); }
        @JavascriptInterface public String nearbyRoomInfo() { return nearby.roomInfo(); }
        @JavascriptInterface public void nearbyRoomPick() { runOnUiThread(() -> nearby.pickForRoom()); }

        @JavascriptInterface
        public void stopBackground() {
            getSharedPreferences(PushService.PREFS, MODE_PRIVATE).edit().remove(PushService.KEY_ORIGIN).apply();
            runOnUiThread(() -> stopService(new Intent(MainActivity.this, PushService.class)));
        }
    }

    /** tg:, mailto:, tel:, intent: ... are handed to the matching app instead of failing inside the WebView. */
    private boolean openExternally(Uri uri) {
        String s = uri.getScheme();
        if (s == null) return false;
        s = s.toLowerCase();
        if (s.equals("http") || s.equals("https") || s.equals("file") || s.equals("about")
                || s.equals("data") || s.equals("blob") || s.equals("javascript") || s.equals("ws") || s.equals("wss")
                || s.equals("capacitor")) {
            return false;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, uri);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            // Telegram is not installed: open the same bot link on the web instead
            if (s.equals("tg") && "resolve".equals(uri.getHost())) {
                String domain = uri.getQueryParameter("domain");
                String start = uri.getQueryParameter("start");
                if (domain != null) {
                    String web = "https://t.me/" + Uri.encode(domain) + (start != null ? "?start=" + Uri.encode(start) : "");
                    try {
                        Intent w = new Intent(Intent.ACTION_VIEW, Uri.parse(web));
                        w.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(w);
                    } catch (ActivityNotFoundException ignored) { /* no browser either */ }
                }
            }
        }
        return true;
    }
}
