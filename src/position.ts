// Works out where you are in the journey from a GPS fix plus the last station
// you were seen at.

import type { CommuteConfig, PeriodConfig, Place, PositionInput, PositionResult } from './types.ts';

const R = 6371_000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Rough door-to-station time: walk if close, otherwise drive (plus parking). */
export function travelMins(metres: number): number {
  const km = metres / 1000;
  if (km <= 2.5) return Math.ceil(((km * 1.3) / 5) * 60);
  return Math.ceil(((km * 1.4) / 30) * 60 + 5);
}

/** How long a "last seen at" station stays relevant. */
const LAST_PLACE_MAX_AGE_MINS = 90;

/** You need to be this far from the last station before we assume you're on a train. */
const ONBOARD_MIN_DISTANCE_M = 1200;

export function nearestPlace(
  places: Record<string, Place>, pos: { lat: number; lon: number }, accuracyM = 0,
): { id: string; distance: number } | null {
  let best: { id: string; distance: number } | null = null;
  for (const [id, p] of Object.entries(places)) {
    if (p.waypoint) continue;
    const d = distanceM(pos, p);
    // Be a little generous when the fix is fuzzy (up to 200 m extra).
    if (d <= p.radiusM + Math.min(accuracyM, 200) && (!best || d < best.distance)) best = { id, distance: d };
  }
  return best;
}

/** Rail legs that leave from `placeId`, main route first. */
function railLegsFrom(pc: PeriodConfig, placeId: string): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const r of pc.routes)
    for (const l of r.legs)
      if (l.type === 'rail' && l.at === placeId && !out.some((o) => o.to === l.to)) out.push({ from: l.from, to: l.to });
  return out;
}

export function resolvePosition(config: CommuteConfig, pc: PeriodConfig, pos: PositionInput): PositionResult {
  const places = config.places;
  const name = (id: string) => places[id]?.name ?? id;
  const here = nearestPlace(places, pos, pos.accuracyM);

  if (here) {
    if (here.id === pc.destination) return { kind: 'arrived', place: here.id, description: `At ${name(here.id)}` };
    if (here.id === pc.origin) return { kind: 'origin', place: here.id, description: `At ${name(here.id)}`, travelMins: 0 };
    return { kind: 'at', place: here.id, description: `At ${name(here.id)}` };
  }

  const last =
    pos.lastPlace && places[pos.lastPlace] && (pos.lastPlaceAgeMins ?? Infinity) <= LAST_PLACE_MAX_AGE_MINS && pos.lastPlace !== pc.destination
      ? pos.lastPlace
      : null;

  if (last) {
    const distFromLast = distanceM(pos, places[last]);
    // Close to the last station you're probably walking (or on the tube), not on a train.
    const legs = distFromLast > ONBOARD_MIN_DISTANCE_M ? railLegsFrom(pc, last) : [];
    if (legs.length) {
      // Which line are you on? You must actually be making progress along the
      // corridor towards `to` (closer to `to` than `from` is, and not a huge detour).
      const scored = legs
        .filter((l) => places[l.to])
        .map((l) => {
          const span = distanceM(places[last], places[l.to]);
          const distTo = distanceM(pos, places[l.to]);
          const detour = distFromLast + distTo - span;
          return { ...l, d: detour, span, distTo };
        })
        .filter((s) => s.distTo < s.span - 500 && s.d <= Math.max(3000, s.span * 0.25));
      if (scored.length) {
        const min = Math.min(...scored.map((s) => s.d));
        // Ties (e.g. near East Croydon, where lines share track) go to the main route.
        const pick = scored.find((s) => s.d <= min + 1500) ?? scored[0];
        if (pick) {
          return {
            kind: 'onboard', from: pick.from, to: pick.to,
            description: `On the train from ${name(pick.from)} towards ${name(pick.to)}`,
          };
        }
      }
    }
    // If you've moved away from the origin station in the opposite direction
    // (e.g. went back home from Woldingham), don't get stuck in "transit".
    const dest = places[pc.destination];
    const headedAway = last === pc.origin && dest && distFromLast > ONBOARD_MIN_DISTANCE_M && distanceM(pos, dest) >= distanceM(places[last], dest);
    if (!headedAway) {
      return { kind: 'transit', from: last, description: `On your way from ${name(last)}` };
    }
  }

  const origin = places[pc.origin];
  const d = origin ? distanceM(pos, origin) : 0;
  const mins = travelMins(d);
  return {
    kind: 'before',
    distanceM: Math.round(d),
    travelMins: mins,
    description: `${d < 1000 ? `${Math.round(d / 10) * 10} m` : `${(d / 1000).toFixed(1)} km`} from ${name(pc.origin)}, about ${mins} min away`,
  };
}
