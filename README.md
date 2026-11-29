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
