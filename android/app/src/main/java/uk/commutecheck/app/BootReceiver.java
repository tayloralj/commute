package uk.commutecheck.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Geofences are cleared when the phone restarts or the app updates; put them back. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!CommuteCheck.prefs(context).getBoolean("enabled", false)) return;
        CommuteCheck.registerGeofences(context);
        CommuteCheck.schedulePeriodic(context);
    }
}
