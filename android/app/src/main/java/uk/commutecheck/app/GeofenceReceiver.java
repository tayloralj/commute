package uk.commutecheck.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.location.Location;
import android.util.Log;

import com.google.android.gms.location.Geofence;
import com.google.android.gms.location.GeofencingEvent;

/** Android tells us when you arrive at or leave one of your stations. */
public class GeofenceReceiver extends BroadcastReceiver {
    /** After leaving a station, wait until you're properly on your way before checking. */
    private static final long EXIT_DELAY_SECONDS = 180;

    @Override
    public void onReceive(Context context, Intent intent) {
        GeofencingEvent event = GeofencingEvent.fromIntent(intent);
        if (event == null || event.hasError() || event.getTriggeringGeofences() == null) return;
        int transition = event.getGeofenceTransition();
        Location loc = event.getTriggeringLocation();

        for (Geofence g : event.getTriggeringGeofences()) {
            String id = g.getRequestId();
            CommuteCheck.Place place = CommuteCheck.place(context, id);
            boolean waypoint = place != null && place.waypoint;
            Log.i(CommuteCheck.TAG, "Geofence " + id + " transition " + transition);

            if (transition == Geofence.GEOFENCE_TRANSITION_ENTER) {
                // Remember real stops so the server knows "on the train from X" later.
                if (!waypoint) CommuteCheck.setLastPlace(context, id);
                if (!CommuteCheck.inWindow(context)) continue;
                CommuteCheck.enqueueCheck(context, "enter:" + id,
                        loc != null ? loc.getLatitude() : null, loc != null ? loc.getLongitude() : null, 0);
            } else if (transition == Geofence.GEOFENCE_TRANSITION_EXIT) {
                if (!CommuteCheck.inWindow(context)) continue;
                CommuteCheck.enqueueCheck(context, "exit:" + id, null, null, EXIT_DELAY_SECONDS);
            }
        }
    }
}
