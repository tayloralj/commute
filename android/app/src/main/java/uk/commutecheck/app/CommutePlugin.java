package uk.commutecheck.app;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** What the web UI calls to turn background alerts on and off. */
@CapacitorPlugin(
        name = "Commute",
        permissions = {
                @Permission(alias = "location", strings = {Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}),
                @Permission(alias = "background", strings = {Manifest.permission.ACCESS_BACKGROUND_LOCATION}),
                @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS}),
        })
public class CommutePlugin extends Plugin {

    /** enable({ apiBase, places, windows }): asks for permissions one at a time, then starts. */
    @PluginMethod
    public void enable(PluginCall call) {
        String apiBase = call.getString("apiBase", "");
        JSObject places = call.getObject("places", new JSObject());
        String windows = call.getArray("windows") != null ? call.getArray("windows").toString() : "[]";
        if (apiBase == null || apiBase.isEmpty()) {
            call.reject("No server address configured");
            return;
        }
        CommuteCheck.prefs(getContext()).edit()
                .putString("apiBase", apiBase.replaceAll("/$", ""))
                .putString("places", places.toString())
                .putString("windows", windows)
                .apply();
        continueEnable(call);
    }

    private void continueEnable(PluginCall call) {
        Context c = getContext();
        if (!CommuteCheck.hasLocation(c)) {
            requestPermissionForAlias("location", call, "afterPermission");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !CommuteCheck.hasBackgroundLocation(c) && !call.getData().optBoolean("_askedBackground")) {
            // Android shows a settings page here: choose "Allow all the time".
            call.getData().put("_askedBackground", true);
            requestPermissionForAlias("background", call, "afterPermission");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && !CommuteCheck.hasNotifications(c) && !call.getData().optBoolean("_askedNotifications")) {
            call.getData().put("_askedNotifications", true);
            requestPermissionForAlias("notifications", call, "afterPermission");
            return;
        }
        start(c);
        call.resolve(status(c));
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Location permission is needed for alerts as you travel");
            return;
        }
        continueEnable(call);
    }

    private void start(Context c) {
        CommuteCheck.prefs(c).edit().putBoolean("enabled", true).apply();
        CommuteCheck.ensureChannels(c);
        CommuteCheck.registerGeofences(c);
        CommuteCheck.schedulePeriodic(c);
    }

    @PluginMethod
    public void disable(PluginCall call) {
        Context c = getContext();
        CommuteCheck.prefs(c).edit().putBoolean("enabled", false).apply();
        CommuteCheck.removeGeofences(c);
        CommuteCheck.cancelPeriodic(c);
        call.resolve(status(c));
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(status(getContext()));
    }

    /** Runs a check now and notifies, whatever the time: for trying it out. */
    @PluginMethod
    public void checkNow(PluginCall call) {
        CommuteCheck.enqueueCheck(getContext(), "test", null, null, 0);
        call.resolve();
    }

    /** The web page saw you at a station: share it with the background checks. */
    @PluginMethod
    public void setLastPlace(PluginCall call) {
        String id = call.getString("id");
        if (id != null && !id.isEmpty()) CommuteCheck.setLastPlace(getContext(), id);
        call.resolve();
    }

    private static JSObject status(Context c) {
        SharedPreferences p = CommuteCheck.prefs(c);
        JSObject o = new JSObject();
        o.put("enabled", p.getBoolean("enabled", false));
        o.put("location", CommuteCheck.hasLocation(c));
        o.put("background", CommuteCheck.hasBackgroundLocation(c));
        o.put("notifications", CommuteCheck.hasNotifications(c));
        o.put("lastPlace", p.getString("lastPlace", null));
        o.put("lastPlaceAt", p.getLong("lastPlaceAt", 0));
        o.put("lastCheckAt", p.getLong("lastCheckAt", 0));
        o.put("lastCheckResult", p.getString("lastCheckResult", null));
        return o;
    }
}
