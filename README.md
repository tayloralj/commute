# Commute Check

Should I take my usual route or the backup? A small web app (installable on your
phone as a PWA) that checks live National Rail and TfL data for:

- **Morning:** Woldingham → London Bridge (07:07 or 07:37), then Jubilee → Canary Wharf
- **Evening:** Canary Wharf → Jubilee → London Bridge (17:40 or 18:10) → Woldingham

and recommends the usual route or one of the backups:

| Route | Where you switch |
|---|---|
| London Bridge, walk to Monument/Bank, DLR | London Bridge |
| London Bridge, Thameslink to Farringdon, Elizabeth line | London Bridge |
| Victoria train, District/Circle to Westminster, Jubilee | Woldingham |
| Victoria train to Clapham Junction, SWR to Waterloo, Jubilee | Woldingham |

## Run it

```bash
npm install
npm start          # http://localhost:3000
npm run demo       # all sample data
npm test
```

Without keys, trains come from sample data and the tube is live. Copy
`.env.example` to `.env` and add a National Rail key to make trains live too.

Try a bad day from the page's **Try a bad day** panel, or with a link such as
`/?at=07:55&scenario=sparse` (scenarios: `normal`, `delayed`, `cancelled`,
`sparse`, `severe`, `dlr`).

## Where you are

Tap **Use my location** and the app works out where you are on the journey and
only offers the choices still open to you:

| Where you are | What it tells you |
|---|---|
| At home / the office | When to leave, which train, which route |
| At Woldingham / Canary Wharf | Usual route or backup |
| On the train | Which train you're on, and whether to stay on the Jubilee at London Bridge or change |
| At London Bridge | Jubilee, walk to Monument for the DLR, or Thameslink + Elizabeth line, right now |
| Walking or on the tube | Keep going, with your arrival time |

It knows "on the train from Woldingham" because the phone remembers the last
station you were at. Which line you're on is worked out from where you are
(e.g. near Balham means a Victoria train). Stations and their coordinates are in
`places` in `config/commute.json`, and each leg says where it starts (`at`).

Demo mode has pretend locations, or use a link like
`/?at=07:25&scenario=sparse&place=ecr`.

### On your phone

Browsers only share location with HTTPS sites (or `localhost`), so
`http://192.168.x.x:3000` from your phone won't get a location. Options:

- **Tailscale** (free): install on laptop and phone, then `tailscale serve 3000`
  gives you an HTTPS address that only your devices can reach.
- **Cloudflare quick tunnel**: `cloudflared tunnel --url http://localhost:3000`
  gives a temporary public HTTPS URL.
- **Deploy** to Fly.io or Render so it works without your laptop on.

Then open it on your phone and use "Add to Home Screen". The app only checks
your location while it's open.

## Android app

The `android/` folder wraps the same pages in a native app (Capacitor) and adds
alerts that work with the app closed:

- **Geofences** around Woldingham, East Croydon, London Bridge, Bank and Canary
  Wharf. Arriving or leaving triggers a check and a notification, e.g. leaving
  Woldingham → 3 min later "On the 07:07: change at London Bridge for the DLR".
- **Scheduled checks** every 15 min in your commute windows (weekdays
  06:15–08:45, 16:45–19:00). These only notify when the advice changes.
- The phone asks the server (`/api/notify`), so all the logic stays in one place.

Native code: `android/app/src/main/java/uk/commutecheck/app/`.

### Build and install

Needs Java 21 and the Android SDK (platform 36).

```bash
export JAVA_HOME=~/.sdkman/candidates/java/21.0.8-zulu ANDROID_HOME=~/Android/Sdk
COMMUTE_API=https://<your-app>.fly.dev npm run android:build
# -> android/app/build/outputs/apk/debug/app-debug.apk
```

Copy the APK to your phone and open it (allow "install unknown apps" for your
file manager), or with USB debugging on: `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`.

In the app, open **Alerts as you travel** → **Turn on alerts**, allow location,
then choose **Allow all the time** when Android asks, and allow notifications.

## Deploy the server (Fly.io)

```bash
curl -L https://fly.io/install.sh | sh
fly auth login
fly launch --no-deploy --copy-config --name <unique-name>   # e.g. commute-check-1234
fly secrets set DARWIN_TOKEN=...        # or RDM_API_KEY=... RDM_DEPBOARD_URL=...
fly deploy
```

## Extra TfL data (no keys needed)

- **Station busyness:** live busyness at London Bridge, Westminster, Waterloo
  and Canary Wharf compared with normal for that day and 15-minute slot.
  25%+ busier → watch, 60%+ → problem. Only used when you're within 20 min of
  the platform.
- **Train operator status:** Southern, Thameslink and South Western Railway
  status from TfL. Network-wide, so "Southern: severe delays" may not mean your
  train, but it's a real signal before the National Rail key arrives.
- **Station closures:** a closed station (e.g. London Bridge Underground shut
  for overcrowding) makes that route a problem. A closed entrance is a warning.
  Lift and escalator outages are ignored.
- **Jubilee train logger:** the server polls every 30 s and records each train
  through your platforms (London Bridge, Westminster, Waterloo eastbound and
  Canary Wharf westbound) when it drops off the board. So "trains in the 10 min
  before you arrive" uses trains that really went through plus trains that are
  due, and after 3 weekdays of history it shows what's normal ("usually about 5").
  History is kept for 28 days in `DATA_DIR` (a Fly volume at `/data`).
  Status: `/api/logger`.

## How it decides

Each route is walked leg by leg on a running clock using live data:

- **Train:** cancelled, or 10+ min late → problem. 5–9 min → watch.
- **Tube/DLR/Elizabeth status:** severe delays, suspended or closed → problem.
  Minor delays or part closures → watch.
- **Platform crowding:** counts the Jubilee trains due at your platform in the
  10 minutes before you get there. Fewer than 3 → problem (expect it to be packed).
  TfL only predicts about 27 minutes ahead, so for the morning the count appears
  once you're on the train, around East Croydon. If you're nearly at the platform,
  it counts the next 10 minutes instead, as a measure of frequency.

If the usual route has no problems, take it. Otherwise it picks the backup with
the fewest problems, earliest arrival first. If your planned train is the
problem, it also considers the later planned train. Once you're on the train,
only switches still open to you (at London Bridge) are offered, and a late
train becomes a warning rather than a reason to switch.

Thresholds, walking times and routes are in [`config/commute.json`](config/commute.json).

## Code

- `src/darwin.ts`: National Rail. OpenLDBWS SOAP/XML or Rail Data Marketplace JSON, both normalised the same way.
- `src/tfl.ts`: TfL arrivals and line status.
- `src/planner.ts`: the route simulation and rules.
- `src/mock.ts`: sample data and bad-day scenarios.
- `src/server.ts`: HTTP server with caching (30s rail, 20s arrivals, 60s status).
- `public/`: the PWA.

## Ideas for later

- Push notification at a set time before you leave ("Usual route" / "Take the backup")
- Deploy to Fly.io / Render so it works on your phone away from home
- An always-on logger to record actual Jubilee headways and learn what "packed" looks like on your line
