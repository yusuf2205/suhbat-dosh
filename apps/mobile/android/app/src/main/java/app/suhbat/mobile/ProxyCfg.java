package app.suhbat.mobile;

import android.content.Context;

import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URI;

import okhttp3.OkHttpClient;

/** The proxy the person chose in the settings ("socks5://host:1080", "http://host:3128"); empty = connect directly. */
final class ProxyCfg {
    static final String KEY = "proxy";
    private ProxyCfg() {}

    /** Normalised "scheme://host:port", or null when the text is not a usable proxy address. Empty input gives "". */
    static String normalize(String input) {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) return "";
        try {
            URI u = new URI(s.matches("^[A-Za-z0-9]+://.*") ? s : "http://" + s);
            String sc = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
            if (!(sc.equals("http") || sc.equals("https") || sc.equals("socks5") || sc.equals("socks4"))) return null;
            if (u.getHost() == null || u.getPort() <= 0) return null;
            return sc + "://" + u.getHost() + ":" + u.getPort();
        } catch (Exception e) { return null; }
    }

    static String get(Context c) {
        return c.getSharedPreferences(PushService.PREFS, Context.MODE_PRIVATE).getString(KEY, "");
    }

    static void set(Context c, String v) {
        c.getSharedPreferences(PushService.PREFS, Context.MODE_PRIVATE).edit().putString(KEY, v).apply();
    }

    /** For the native connections (push, downloads, updates). */
    static Proxy javaProxy(Context c) {
        String p = get(c);
        if (p == null || p.isEmpty()) return null;
        try {
            URI u = new URI(p);
            Proxy.Type t = u.getScheme().startsWith("socks") ? Proxy.Type.SOCKS : Proxy.Type.HTTP;
            return new Proxy(t, InetSocketAddress.createUnresolved(u.getHost(), u.getPort()));
        } catch (Exception e) { return null; }
    }

    static OkHttpClient.Builder builder(Context c) {
        OkHttpClient.Builder b = new OkHttpClient.Builder();
        Proxy p = javaProxy(c);
        if (p != null) b.proxy(p);
        return b;
    }

    static OkHttpClient client(Context c) { return builder(c).build(); }
}
