package uk.commutecheck.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import com.google.android.gms.location.Geofence;
import com.google.android.gms.location.GeofencingClient;
import com.google.android.gms.location.GeofencingRequest;
import com.google.android.gms.location.LocationServices;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;

/** Shared plumbing: settings, geofences, background checks and notifications. */
final class CommuteCheck {
    static final String TAG = "CommuteCheck";
    static final String PREFS = "commute";
    static final String CHANNEL_ADVICE = "commute-advice";
    static final String CHANNEL_PROBLEM = "commute-problem";
    static final String PERIODIC_WORK = "commute-periodic";
    static final String CHECK_WORK = "commute-check";

    private CommuteCheck() {}

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean hasLocation(Context c) {
        return ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasBackgroundLocation(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return hasLocation(c);
        return ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean hasNotifications(Context c) {
        if (Build.VERSION.SDK_INT < 33) return true;
        return ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    // ---------- places ----------

    static final class Place {
        final String id;
        final String name;
        final double lat;
        final double lon;
        final float radius;
        final boolean waypoint;

        Place(String id, JSONObject o) {
            this.id = id;
            this.name = o.optString("name", id);
            this.lat = o.optDouble("lat");
            this.lon = o.optDouble("lon");
            this.radius = (float) o.optDouble("radiusM", 300);
            this.waypoint = o.optBoolean("waypoint", false);
        }
    }

    static List<Place> places(Context c) {
        List<Place> out = new ArrayList<>();
        try {
            JSONObject obj = new JSONObject(prefs(c).getString("places", "{}"));
            JSONArray names = obj.names();
            if (names == null) return out;
            for (int i = 0; i < names.length(); i++) {
                String id = names.getString(i);
                out.add(new Place(id, obj.getJSONObject(id)));
            }
        } catch (Exception e) {
            Log.w(TAG, "Bad places config", e);
        }
        return out;
    }

    static Place place(Context c, String id) {
        for (Place p : places(c)) if (p.id.equals(id)) return p;
        return null;
    }

    static void setLastPlace(Context c, String id) {
        prefs(c).edit().putString("lastPlace", id).putLong("lastPlaceAt", System.currentTimeMillis()).apply();
    }

    // ---------- geofences ----------

    static PendingIntent geofenceIntent(Context c) {
        Intent i = new Intent(c, GeofenceReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        // Geofencing fills in the event details, so this intent has to be mutable.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
        return PendingIntent.getBroadcast(c, 0, i, flags);
    }

    @SuppressLint("MissingPermission")
    static void registerGeofences(Context c) {
        if (!hasLocation(c)) {
            Log.w(TAG, "No location permission; geofences not registered");
            return;
        }
        List<Geofence> fences = new ArrayList<>();
        for (Place p : places(c)) {
            fences.add(new Geofence.Builder()
                    .setRequestId(p.id)
                    .setCircularRegion(p.lat, p.lon, Math.max(150f, p.radius))
                    .setExpirationDuration(Geofence.NEVER_EXPIRE)
                    .setTransitionTypes(p.waypoint
                            ? Geofence.GEOFENCE_TRANSITION_ENTER
                            : Geofence.GEOFENCE_TRANSITION_ENTER | Geofence.GEOFENCE_TRANSITION_EXIT)
                    .setNotificationResponsiveness(30_000)
                    .build());
        }
        if (fences.isEmpty()) return;
        GeofencingClient client = LocationServices.getGeofencingClient(c);
        GeofencingRequest req = new GeofencingRequest.Builder()
                .setInitialTrigger(0) // don't fire just because you're already somewhere
                .addGeofences(fences)
                .build();
        client.removeGeofences(geofenceIntent(c)).addOnCompleteListener(t ->
                client.addGeofences(req, geofenceIntent(c))
                        .addOnSuccessListener(v -> Log.i(TAG, "Registered " + fences.size() + " geofences"))
                        .addOnFailureListener(e -> Log.w(TAG, "Geofence registration failed", e)));
    }

    static void removeGeofences(Context c) {
        LocationServices.getGeofencingClient(c).removeGeofences(geofenceIntent(c));
    }

    // ---------- background checks ----------

    static void schedulePeriodic(Context c) {
        PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(CheckWorker.class, 15, TimeUnit.MINUTES)
                .setInputData(new Data.Builder().putString("reason", "periodic").build())
                .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build();
        WorkManager.getInstance(c).enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, req);
    }

    static void cancelPeriodic(Context c) {
        WorkManager.getInstance(c).cancelUniqueWork(PERIODIC_WORK);
    }

    static void enqueueCheck(Context c, String reason, Double lat, Double lon, long delaySeconds) {
        Data.Builder data = new Data.Builder().putString("reason", reason);
        if (lat != null && lon != null) data.putDouble("lat", lat).putDouble("lon", lon);
        OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(CheckWorker.class)
                .setInputData(data.build())
                .setInitialDelay(delaySeconds, TimeUnit.SECONDS)
                .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build();
        // A newer event replaces a pending one (e.g. leaving a station right after arriving).
        WorkManager.getInstance(c).enqueueUniqueWork(CHECK_WORK, ExistingWorkPolicy.REPLACE, req);
    }

    /** Weekday commute windows in London time, e.g. [{"from":"06:15","to":"08:45"}]. */
    static boolean inWindow(Context c) {
        Calendar now = Calendar.getInstance(TimeZone.getTimeZone("Europe/London"));
        int dow = now.get(Calendar.DAY_OF_WEEK);
        if (dow == Calendar.SATURDAY || dow == Calendar.SUNDAY) return false;
        int mins = now.get(Calendar.HOUR_OF_DAY) * 60 + now.get(Calendar.MINUTE);
        try {
            JSONArray windows = new JSONArray(prefs(c).getString("windows", "[]"));
            for (int i = 0; i < windows.length(); i++) {
                JSONObject w = windows.getJSONObject(i);
                if (mins >= hhmm(w.getString("from")) && mins <= hhmm(w.getString("to"))) return true;
            }
        } catch (Exception e) {
            Log.w(TAG, "Bad windows config", e);
        }
        return false;
    }

    static String londonDay() {
        Calendar now = Calendar.getInstance(TimeZone.getTimeZone("Europe/London"));
        return now.get(Calendar.YEAR) + "-" + now.get(Calendar.DAY_OF_YEAR);
    }

    private static int hhmm(String s) {
        String[] p = s.split(":");
        return Integer.parseInt(p[0]) * 60 + Integer.parseInt(p[1]);
    }

    // ---------- notifications ----------

    static void ensureChannels(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel advice = new NotificationChannel(CHANNEL_ADVICE, "Commute updates", NotificationManager.IMPORTANCE_DEFAULT);
        advice.setDescription("Usual route or backup, as you travel");
        NotificationChannel problem = new NotificationChannel(CHANNEL_PROBLEM, "Commute problems", NotificationManager.IMPORTANCE_HIGH);
        problem.setDescription("When you should change route");
        nm.createNotificationChannel(advice);
        nm.createNotificationChannel(problem);
    }

    @SuppressLint("MissingPermission")
    static void notify(Context c, String title, String body, String level) {
        if (!hasNotifications(c)) return;
        ensureChannels(c);
        Intent open = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(c, 1, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        boolean problem = "bad".equals(level);
        int color = problem ? 0xFFB3261E : "warn".equals(level) ? 0xFF9A6200 : 0xFF1F7A4D;
        NotificationCompat.Builder b = new NotificationCompat.Builder(c, problem ? CHANNEL_PROBLEM : CHANNEL_ADVICE)
                .setSmallIcon(R.drawable.ic_stat_commute)
                .setColor(color)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(problem ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
                .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                .setContentIntent(tap)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false);
        // One notification that updates in place, rather than a pile.
        NotificationManagerCompat.from(c).notify(1001, b.build());
    }
}
