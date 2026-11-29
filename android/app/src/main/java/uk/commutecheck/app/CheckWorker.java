package uk.commutecheck.app;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.location.Location;
import android.net.Uri;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import com.google.android.gms.tasks.CancellationTokenSource;
import com.google.android.gms.tasks.Tasks;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

/**
 * Asks the server what to do from where you are and shows it as a notification.
 * Scheduled checks only notify when the advice changes; arriving at or leaving a
 * station always notifies.
 */
public class CheckWorker extends Worker {
    public CheckWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context c = getApplicationContext();
        SharedPreferences prefs = CommuteCheck.prefs(c);
        String reason = getInputData().getString("reason");
        if (reason == null) reason = "periodic";
        boolean periodic = reason.equals("periodic");
        boolean test = reason.equals("test");

        if (!prefs.getBoolean("enabled", false) && !test) return Result.success();
        if (!test && !CommuteCheck.inWindow(c)) return Result.success();

        String apiBase = prefs.getString("apiBase", "");
        if (apiBase.isEmpty()) return Result.success();

        Location loc = location(c);
        double lat = getInputData().getDouble("lat", Double.NaN);
        double lon = getInputData().getDouble("lon", Double.NaN);
        float acc = 50;
        if (loc != null) {
            lat = loc.getLatitude();
            lon = loc.getLongitude();
            acc = loc.getAccuracy();
        }

        Uri.Builder url = Uri.parse(apiBase + "/api/notify").buildUpon();
        if (!Double.isNaN(lat) && !Double.isNaN(lon)) {
            url.appendQueryParameter("lat", String.format(Locale.UK, "%.5f", lat));
            url.appendQueryParameter("lon", String.format(Locale.UK, "%.5f", lon));
            url.appendQueryParameter("acc", String.valueOf(Math.round(acc)));
        }
        String last = prefs.getString("lastPlace", null);
        long lastAt = prefs.getLong("lastPlaceAt", 0);
        if (last != null && lastAt > 0) {
            url.appendQueryParameter("last", last);
            url.appendQueryParameter("lastAge", String.valueOf((System.currentTimeMillis() - lastAt) / 60000));
        }

        try {
            JSONObject n = getJson(url.build().toString());
            String key = n.optString("key");
            String today = CommuteCheck.londonDay();
            boolean changed = !key.equals(prefs.getString("lastKey", "")) || !today.equals(prefs.getString("lastKeyDay", ""));
            if (!periodic || changed) {
                CommuteCheck.notify(c, n.optString("title", "Commute Check"), n.optString("body", ""), n.optString("level", "unknown"));
                prefs.edit().putString("lastKey", key).putString("lastKeyDay", today).apply();
            }
            prefs.edit().putLong("lastCheckAt", System.currentTimeMillis()).putString("lastCheckResult", n.optString("title")).apply();
            return Result.success();
        } catch (Exception e) {
            Log.w(CommuteCheck.TAG, "Check failed (" + reason + ")", e);
            prefs.edit().putString("lastCheckResult", "Couldn't reach the server: " + e.getMessage()).apply();
            // Arrivals/departures are worth a retry (bad signal in a cutting); scheduled checks will come round again.
            return periodic || getRunAttemptCount() >= 2 ? Result.success() : Result.retry();
        }
    }

    @SuppressLint("MissingPermission")
    private Location location(Context c) {
        if (!CommuteCheck.hasLocation(c)) return null;
        FusedLocationProviderClient fused = LocationServices.getFusedLocationProviderClient(c);
        try {
            CancellationTokenSource cancel = new CancellationTokenSource();
            Location fresh = Tasks.await(fused.getCurrentLocation(Priority.PRIORITY_BALANCED_POWER_ACCURACY, cancel.getToken()), 20, TimeUnit.SECONDS);
            if (fresh != null) return fresh;
        } catch (Exception e) {
            Log.i(CommuteCheck.TAG, "No fresh location: " + e.getMessage());
        }
        try {
            return Tasks.await(fused.getLastLocation(), 5, TimeUnit.SECONDS);
        } catch (Exception e) {
            return null;
        }
    }

    private static JSONObject getJson(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        // The server may be waking up from sleep, so give it a moment.
        conn.setConnectTimeout(20_000);
        conn.setReadTimeout(30_000);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new Exception("HTTP " + code);
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
            }
            return new JSONObject(sb.toString());
        } finally {
            conn.disconnect();
        }
    }
}
