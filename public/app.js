// Commute Check front end. Talks to /api/commute and renders the decision.

const $ = (id) => document.getElementById(id);
// In the Android app the pages load from inside the APK, so API calls need the server's address.
const API = (window.COMMUTE_API_BASE || '').replace(/\/$/, '');
const native = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.Commute ?? null : null;
const REFRESH_MS = 30_000;
const FETCH_TIMEOUT_MS = 12_000;
const FIX_MAX_AGE_MS = 3 * 60 * 1000;
const PICK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const LAST_PLACE_MAX_AGE_MS = 90 * 60 * 1000;

const LEVEL_WORD = { ok: 'Good', warn: 'Watch', bad: 'Problem', unknown: 'No data yet' };

async function fetchJson(url, { timeoutMs = FETCH_TIMEOUT_MS, signal } = {}) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } catch (err) {
    if (timedOut) throw new Error('timed out waiting for server');
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`commute.${key}`);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`commute.${key}`, JSON.stringify(value));
    } catch {
      /* storage blocked: fine, settings just won't stick */
    }
  },
};

const state = {
  period: null, // null = automatic (morning before noon)
  periodPickedAt: 0,
  train: null, // null = automatic
  trainPickedAt: 0,
  demo: store.get('demo', { on: false, at: '07:50', scenario: 'normal' }),
  last: null,
  timer: null,
  loadCtrl: null,
  loadSeq: 0,
  loc: { on: store.get('locOn', false), fix: null, watch: null, sentAt: 0, sentFix: null, error: '' },
  demoPlace: store.get('demoPlace', ''),
  meta: null,
};

function clearStalePicks() {
  const now = Date.now();
  if (state.period && now - state.periodPickedAt > PICK_MAX_AGE_MS) {
    state.period = null;
    state.periodPickedAt = 0;
  }
  if (state.train && now - state.trainPickedAt > PICK_MAX_AGE_MS) {
    state.train = null;
    state.trainPickedAt = 0;
  }
}

// ---------- location ----------

const metres = (a, b) => {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
};

/** The last station the phone saw you at, so we can tell "on the train from X". */
const lastPlace = {
  get() {
    const v = store.get('lastPlace', null);
    return v && Date.now() - v.ts < LAST_PLACE_MAX_AGE_MS ? v : null;
  },
  set(id) {
    store.set('lastPlace', { id, ts: Date.now() });
  },
  clear() {
    try {
      localStorage.removeItem('commute.lastPlace');
    } catch {
      /* ignore */
    }
  },
};

function onFix(p, { forceLoad = false } = {}) {
  state.loc.fix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, ts: Date.now() };
  state.loc.error = '';
  // Re-check when you've moved 150 m, it's been 30 s, or this was a fresh resume fix.
  const moved = state.loc.sentFix ? metres(state.loc.sentFix, state.loc.fix) : Infinity;
  if (forceLoad || moved > 150 || Date.now() - state.loc.sentAt > REFRESH_MS) load({ quiet: true });
}

function startLocation() {
  if (!('geolocation' in navigator)) {
    state.loc.error = "This browser can't share location.";
    return renderWhere();
  }
  if (!window.isSecureContext) {
    state.loc.error = 'Location only works over HTTPS (or on localhost). See the README for using it on your phone.';
    return renderWhere();
  }
  state.loc.error = '';
  stopLocation();
  state.loc.watch = navigator.geolocation.watchPosition(
    (p) => onFix(p),
    (err) => {
      state.loc.error = err.code === 1 ? 'Location permission was refused. Allow it in your browser settings.' : `Couldn't get your location (${err.message}).`;
      renderWhere();
    },
    { enableHighAccuracy: true, maximumAge: 15_000, timeout: 30_000 },
  );
}

/** Mobile browsers often pause watchPosition in the background; nudge GPS when returning or refreshing. */
function refreshLocation() {
  if (!state.loc.on || state.demo.on || !('geolocation' in navigator) || !window.isSecureContext) return;
  const age = state.loc.fix ? Date.now() - state.loc.fix.ts : Infinity;
  if (age > 60_000 || state.loc.watch == null) startLocation();
  navigator.geolocation.getCurrentPosition(
    (p) => onFix(p, { forceLoad: age > 60_000 }),
    () => {
      /* watchPosition handles persistent errors */
    },
    { enableHighAccuracy: true, maximumAge: 15_000, timeout: 10_000 },
  );
}

function stopLocation() {
  if (state.loc.watch != null) navigator.geolocation.clearWatch(state.loc.watch);
  state.loc.watch = null;
}

/** Location to send: a demo place in demo mode, otherwise a fresh real fix. */
function currentPosition() {
  if (state.demo.on && state.demoPlace) {
    const period = Number(state.demo.at.slice(0, 2)) < 12 ? 'morning' : 'evening';
    const p = (state.meta?.demoPlaces?.[period] ?? []).find((x) => x.id === state.demoPlace);
    if (p) return { lat: p.lat, lon: p.lon, acc: 10, last: p.last, lastAge: p.last ? 10 : undefined };
  }
  if (!state.demo.on && state.loc.on && state.loc.fix && Date.now() - state.loc.fix.ts <= FIX_MAX_AGE_MS) {
    // The background geofences may have seen you at a station more recently than this page.
    let lp = lastPlace.get();
    const ns = state.nativeStatus;
    if (ns?.lastPlace && ns.lastPlaceAt > (lp?.ts ?? 0) && Date.now() - ns.lastPlaceAt < LAST_PLACE_MAX_AGE_MS) lp = { id: ns.lastPlace, ts: ns.lastPlaceAt };
    return { ...state.loc.fix, last: lp?.id, lastAge: lp ? Math.round((Date.now() - lp.ts) / 60000) : undefined };
  }
  return null;
}

// Links like /?at=07:55&scenario=sparse open straight into demo mode.
{
  const qs = new URLSearchParams(location.search);
  if (qs.has('at')) state.demo = { on: true, at: qs.get('at'), scenario: qs.get('scenario') || 'normal' };
}

const hhmm = (mins) => {
  if (mins == null || !Number.isFinite(mins)) return '--:--';
  const t = Math.round(mins);
  return `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(((t % 60) + 60) % 60).padStart(2, '0')}`;
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- data ----------

async function load({ quiet = false } = {}) {
  clearStalePicks();
  const params = new URLSearchParams();
  if (state.period) params.set('period', state.period);
  if (state.train) params.set('train', state.train);
  if (state.demo.on) {
    params.set('demo', '1');
    params.set('at', state.demo.at);
    params.set('scenario', state.demo.scenario);
  }
  const pos = currentPosition();
  if (pos) {
    params.set('lat', pos.lat.toFixed(5));
    params.set('lon', pos.lon.toFixed(5));
    if (pos.acc != null) params.set('acc', String(Math.round(pos.acc)));
    if (pos.last) params.set('last', pos.last);
    if (pos.lastAge != null) params.set('lastAge', String(pos.lastAge));
    state.loc.sentAt = Date.now();
    state.loc.sentFix = { lat: pos.lat, lon: pos.lon };
  }

  state.loadCtrl?.abort();
  const ctrl = new AbortController();
  state.loadCtrl = ctrl;
  const seq = ++state.loadSeq;

  const btn = $('refresh');
  btn.classList.add('spinning');
  if (!quiet) $('status-line').textContent = 'Checking live data…';
  try {
    const data = await fetchJson(`${API}/api/commute?${params}`, { signal: ctrl.signal });
    if (seq !== state.loadSeq) return;
    state.last = data;
    // If a manually tapped train was dropped by the server (e.g. already left), clear the lock.
    if (state.train && data.anchorTime && data.anchorTime !== state.train) {
      state.train = null;
      state.trainPickedAt = 0;
    }
    // Remember stations you've been at (real location only).
    const p = data.position;
    if (p?.place && !state.demo.on && ['origin', 'at', 'arrived'].includes(p.kind)) {
      lastPlace.set(p.place);
      native?.setLastPlace({ id: p.place }).catch(() => {});
    }
    render(data);
  } catch (err) {
    if (seq !== state.loadSeq || err?.name === 'AbortError') return;
    $('status-line').textContent = `Couldn't reach the server (${err.message}). Showing the last result.`;
  } finally {
    if (seq === state.loadSeq) btn.classList.remove('spinning');
  }
}

function schedule() {
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (document.visibilityState === 'visible' && !state.demo.on) load({ quiet: true });
  }, REFRESH_MS);
}

// ---------- render ----------

function render(d) {
  const clock = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('status-line').innerHTML =
    `${esc(d.periodLabel)} · ${d.demo ? `demo time ${hhmm(d.now)}` : `updated ${clock}`}` +
    (d.demo ? `<span class="demo-tag">Demo: ${esc(d.scenario)}</span>` : '');

  for (const p of ['morning', 'evening']) $(`p-${p}`).setAttribute('aria-pressed', String(d.period === p));

  renderWhere(d);
  renderVerdict(d);
  renderAnchors(d);
  renderPlatform(d);
  renderRoutes(d);
  renderLines(d);

  $('sources').textContent = `Trains: ${d.sources.rail}. Tube: ${d.sources.tfl}.`;
  $('errors').innerHTML = d.errors.map((e) => `<li>${esc(e)}</li>`).join('');
}

function renderVerdict(d) {
  const r = d.recommendation;
  const el = $('verdict');
  el.className = `verdict level-${r.level}`;
  const pos = d.position;
  const eyebrow = pos?.kind === 'onboard' && pos.train
    ? `On the ${pos.train} from ${placeName(pos.from)}`
    : pos && pos.kind !== 'before'
      ? pos.description
      : d.notice
    ? 'Nothing to plan'
    : d.enRoute
      ? `On the ${d.anchorTime}`
      : d.anchorTime
        ? `For the ${d.anchorTime}`
        : '';
  $('verdict-eyebrow').textContent = eyebrow;
  $('verdict-headline').textContent = r.headline;
  $('verdict-detail').textContent = d.notice || r.detail;
}

function placeName(id) {
  return { WOH: 'Woldingham', LBG: 'London Bridge', CWF: 'Canary Wharf', VIC: 'Victoria', CLJ: 'Clapham Junction', WAT: 'Waterloo', ZFD: 'Farringdon', BANK: 'Bank', WSM: 'Westminster' }[id] ?? id;
}

function renderWhere(d = state.last) {
  const btn = $('loc-btn');
  const sel = $('demo-place');
  const demo = state.demo.on;
  btn.hidden = demo;
  sel.hidden = !demo;
  btn.setAttribute('aria-pressed', String(state.loc.on));
  btn.textContent = state.loc.on ? 'Location on' : 'Use my location';

  const desc = $('where-desc');
  const pos = d?.position;
  if (state.loc.error && !demo) {
    desc.innerHTML = `${esc(state.loc.error)}`;
  } else if (pos) {
    const sub =
      pos.kind === 'before' && pos.leaveBy ? `Leave by ${pos.leaveBy}` :
      pos.kind === 'onboard' && pos.train ? `Looks like the ${pos.train} from ${placeName(pos.from)}` :
      pos.kind === 'transit' ? 'Between stations' : '';
    desc.innerHTML = `${esc(pos.description)}${sub ? `<small>${esc(sub)}</small>` : ''}`;
  } else if (demo) {
    desc.textContent = 'Pick a pretend location to see advice from there.';
  } else if (state.loc.on) {
    desc.textContent = state.loc.fix ? 'Refreshing your location…' : 'Finding you…';
  } else {
    desc.textContent = 'Turn on location to get advice for where you are right now.';
  }
}

function fillDemoPlaces() {
  const sel = $('demo-place');
  const period = Number(state.demo.at.slice(0, 2)) < 12 ? 'morning' : 'evening';
  const places = state.meta?.demoPlaces?.[period] ?? [];
  sel.innerHTML = `<option value="">No location</option>` +
    places.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
  if (!places.some((p) => p.id === state.demoPlace)) state.demoPlace = '';
  sel.value = state.demoPlace;
}

function anchorStatus(a, now) {
  if (!a.found) {
    const [h, m] = a.std.split(':').map(Number);
    return h * 60 + m < now
      ? { text: 'Already left', sub: '' }
      : { text: 'Not on the board yet', sub: 'Boards show about 2 hours ahead' };
  }
  if (a.cancelled) return { text: 'Cancelled', sub: a.reason || '' };
  if (a.etd === 'On time') return { text: 'On time', sub: a.platform ? `Platform ${a.platform}` : '' };
  if (a.etd === 'Delayed') return { text: 'Delayed', sub: a.reason || 'No estimate yet' };
  return {
    text: `Expected ${a.etd}`,
    sub: [a.delayMins ? `${a.delayMins} min late` : '', a.platform ? `Platform ${a.platform}` : '', a.reason || '']
      .filter(Boolean)
      .join(' · '),
  };
}

function renderAnchors(d) {
  $('anchors').closest('section').hidden = d.anchors.length === 0;
  $('trains-hint').textContent = state.train ? 'Picked by you, tap again for automatic' : 'Tap to plan for a specific train';
  $('anchors').innerHTML = d.anchors
    .map((a) => {
      const st = anchorStatus(a, d.now);
      return `<li><button type="button" class="anchor level-${a.level}" data-train="${esc(a.std)}" aria-pressed="${a.selected}">
        <span class="time">${esc(a.std)}</span>
        <span class="anchor-info"><strong>${esc(st.text)}</strong>${st.sub ? `<small>${esc(st.sub)}</small>` : ''}</span>
        ${st.text === 'Already left' ? '' : `<span class="pill">${LEVEL_WORD[a.level]}</span>`}
      </button></li>`;
    })
    .join('');
}

function renderPlatform(d) {
  // Crowding on the route we're recommending (falls back to the usual route).
  const rec = d.routes.find((r) => r.id === d.recommendation.routeId);
  const leg = rec?.legs.find((l) => l.window) ?? d.routes[0]?.legs.find((l) => l.window);
  const box = $('platform');
  if (!leg) {
    $('platform-where').textContent = '';
    box.innerHTML = `<p class="empty">No platform to check right now.</p>`;
    return;
  }
  $('platform-where').textContent = leg.label;
  const w = leg.window;
  if (w.count == null) {
    const note = leg.notes.find((n) => n.startsWith('Train count')) ?? '';
    box.innerHTML = `<p class="empty">You'd reach the platform at <span class="time">${hhmm(w.platformEta)}</span>. ${esc(note)}.</p>`;
    return;
  }
  const busyBad = leg.busy && leg.busy.ratio >= 1.6;
  const level = w.count < w.minRequired || busyBad ? 'bad' : leg.busy && leg.busy.ratio >= 1.25 ? 'warn' : 'ok';
  const seen = w.observed?.length ?? 0;
  const when = w.estimated
    ? `in the next ${w.windowMins} min (you're nearly there, so this is based on how often trains are coming)`
    : `in the ${w.windowMins} min before you reach the platform at ${hhmm(w.platformEta)}${seen ? ` (${seen} already through, ${w.count - seen} due)` : ''}`;
  const extras = [];
  if (w.typical != null) extras.push(`Usually about ${w.typical} at this time.`);
  if (w.biggestGapMins != null) extras.push(`Biggest gap ${w.biggestGapMins} min.`);
  const busyLine = leg.busy
    ? `<p class="busy-line level-${leg.busy.ratio >= 1.6 ? 'bad' : leg.busy.ratio >= 1.25 ? 'warn' : 'ok'}"><span class="dot" aria-hidden="true"></span>${esc(busyText(leg.busy))}</p>`
    : '';
  box.innerHTML = `<div class="crowd level-${level}">
      <span class="crowd-num">${w.count}</span>
      <p class="crowd-text"><strong>${level === 'ok' ? 'Should be room' : level === 'warn' ? 'Could be busy' : 'Likely to be packed'}</strong>
        <span>Trains ${esc(when)}. Want ${w.minRequired} or more. ${esc(extras.join(' '))}</span></p>
      <div class="timeline">${timelineSvg(w, d.now)}</div>
      ${busyLine}
    </div>`;
}

function busyText(b) {
  const pct = Math.round((b.ratio - 1) * 100);
  if (pct >= 5) return `${b.name} station is ${pct}% busier than usual right now`;
  if (pct <= -5) return `${b.name} station is ${-pct}% quieter than usual right now`;
  return `${b.name} station is about as busy as usual`;
}

/** A to-scale strip: the counting window shaded, each train a dot, your arrival a dashed line. */
function timelineSvg(w, now) {
  const start = w.estimated ? now : w.platformEta - w.windowMins;
  const end = Math.max(w.estimated ? now + w.windowMins : w.platformEta, w.platformEta) + 4;
  const W = 340, H = 58, padL = 6, padR = 6, axisY = 32;
  const x = (m) => padL + ((m - start) / (end - start)) * (W - padL - padR);
  const winEnd = w.estimated ? now + w.windowMins : w.platformEta;
  let ticks = '';
  for (let m = Math.ceil(start); m <= end; m++) {
    const major = m % 5 === 0;
    ticks += `<line class="tl-tick" x1="${x(m)}" x2="${x(m)}" y1="${axisY - (major ? 6 : 3)}" y2="${axisY + (major ? 6 : 3)}"/>`;
    if (major) ticks += `<text class="tl-label" x="${x(m)}" y="${H - 4}" text-anchor="middle">${hhmm(m)}</text>`;
  }
  const seenSet = new Set(w.observed ?? []);
  const trains = w.trainsInWindow
    .map((t) => seenSet.has(t)
      ? `<circle class="tl-train tl-seen" cx="${x(t)}" cy="${axisY}" r="6"><title>Went through at ${hhmm(t)}</title></circle>`
      : `<circle class="tl-train" cx="${x(t)}" cy="${axisY}" r="6"><title>Due ${hhmm(t)}</title></circle>`)
    .join('');
  const nowMark = !w.estimated && now > start && now < w.platformEta
    ? `<line class="tl-now" x1="${x(now)}" x2="${x(now)}" y1="${axisY - 12}" y2="${axisY + 12}"/><text class="tl-label" x="${x(now)}" y="${axisY - 15}" text-anchor="middle">now</text>`
    : '';
  const next = w.nextAfter != null && w.nextAfter <= end
    ? `<circle class="tl-train-out" cx="${x(w.nextAfter)}" cy="${axisY}" r="5"><title>Next after you arrive: ${hhmm(w.nextAfter)}</title></circle>`
    : '';
  const etaX = x(w.platformEta);
  const anchor = etaX > W - 40 ? 'end' : 'middle';
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${w.count} trains in the counting window">
    <rect class="tl-window" x="${x(start)}" y="${axisY - 14}" width="${x(winEnd) - x(start)}" height="28" rx="6"/>
    <line class="tl-axis" x1="${padL}" x2="${W - padR}" y1="${axisY}" y2="${axisY}"/>
    ${ticks}${nowMark}${trains}${next}
    <line class="tl-eta" x1="${etaX}" x2="${etaX}" y1="14" y2="${axisY + 14}"/>
    <text class="tl-eta-label" x="${etaX}" y="11" text-anchor="${anchor}" dx="${anchor === 'end' ? -4 : 0}">You ${hhmm(w.platformEta)}</text>
  </svg>`;
}

function legTime(l) {
  return l.depart != null ? hhmm(l.depart) : '';
}

function legDetail(l) {
  const bits = [];
  if (l.rail) {
    const r = l.rail;
    bits.push(`${r.std} ${r.etd === 'On time' ? 'on time' : r.etd}${r.platform ? ` · plat ${r.platform}` : ''}${r.operator ? ` · ${r.operator}` : ''}`);
    if (r.arrivalAt) bits.push(`arrives ${r.arrivalAt}`);
  } else if (l.arrive != null && l.type !== 'walk') {
    bits.push(`arrive ~${hhmm(l.arrive)}`);
  }
  if (l.window && l.window.count != null) bits.push(`${l.window.count} trains in window`);
  if (l.busy) bits.push(busyText(l.busy));
  return bits.join(' · ');
}

function renderRoutes(d) {
  const recId = d.recommendation.routeId;
  const openIds = new Set([...document.querySelectorAll('.route[open]')].map((e) => e.dataset.id));
  $('routes').innerHTML = d.routes
    .map((r) => {
      const isRec = r.id === recId;
      return `<li><details class="route level-${r.level}${isRec ? ' recommended' : ''}" data-id="${esc(r.id)}" ${openIds.has(r.id) ? 'open' : ''}>
        <summary>
          <span class="dot" aria-hidden="true"></span>
          <span class="route-name">${esc(r.name)}${isRec ? ' <span class="pill">Recommended</span>' : ''}
            ${r.decideAt ? `<small>Switch at ${esc(r.decideAt)}</small>` : ''}</span>
          <span class="route-arrive"><span class="time">${hhmm(r.arriveAt)}</span><small>arrive</small></span>
          ${r.reasons.length ? `<ul class="route-reasons">${[...new Set(r.reasons)].map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        </summary>
        <ol class="legs">${r.legs
          .map(
            (l) => `<li class="leg level-${l.level}">
              <span class="time">${legTime(l)}</span>
              <span class="leg-rail" aria-hidden="true"></span>
              <div class="leg-body"><p>${esc(l.label)}</p>
                ${legDetail(l) ? `<small>${esc(legDetail(l))}</small>` : ''}
                ${l.notes.map((n) => `<small class="note">${esc(n)}</small>`).join('')}
              </div></li>`,
          )
          .join('')}</ol>
      </details></li>`;
    })
    .join('');
}

function renderLines(d) {
  const lvl = (sev) => ([10, 18, 19].includes(sev) ? 'ok' : [1, 2, 4, 6, 16, 20].includes(sev) ? 'bad' : 'warn');
  $('lines').innerHTML = d.lines
    .map(
      (l) => `<li class="line-item level-${lvl(l.severity)}" title="${esc(l.reason || '')}">
        <span class="dot" aria-hidden="true"></span>
        <div><strong>${esc(l.name)}</strong><span>${esc(l.description)}</span></div></li>`,
    )
    .join('');
  $('messages').innerHTML = d.messages.map((m) => `<li>${esc(m)}</li>`).join('');
}

// ---------- controls ----------

function populateMeta(meta) {
  state.meta = meta;
  const sel = $('demo-scenario');
  sel.innerHTML = Object.entries(meta.scenarios ?? { normal: 'Normal day' })
    .map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`)
    .join('');
  sel.value = state.demo.scenario;
  if (!sel.value) sel.value = 'normal';
  fillDemoPlaces();
}

function wire(meta) {
  for (const btn of document.querySelectorAll('[data-period]')) {
    btn.addEventListener('click', () => {
      state.period = btn.dataset.period;
      state.periodPickedAt = Date.now();
      state.train = null;
      state.trainPickedAt = 0;
      lastPlace.clear();
      load();
    });
  }
  $('refresh').addEventListener('click', () => {
    refreshLocation();
    load();
  });
  $('loc-btn').addEventListener('click', () => {
    state.loc.on = !state.loc.on;
    store.set('locOn', state.loc.on);
    if (state.loc.on) startLocation();
    else {
      stopLocation();
      state.loc.fix = null;
      lastPlace.clear();
      load();
    }
    renderWhere();
  });
  $('demo-place').addEventListener('change', (e) => {
    state.demoPlace = e.target.value;
    store.set('demoPlace', state.demoPlace);
    load();
  });
  $('anchors').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-train]');
    if (!btn) return;
    if (state.train === btn.dataset.train) {
      state.train = null;
      state.trainPickedAt = 0;
    } else {
      state.train = btn.dataset.train;
      state.trainPickedAt = Date.now();
    }
    load();
  });

  const sel = $('demo-scenario');
  populateMeta(meta);
  $('demo-on').checked = state.demo.on;
  $('demo-at').value = state.demo.at;
  const onDemoChange = () => {
    state.demo = { on: $('demo-on').checked, at: $('demo-at').value || '07:50', scenario: sel.value };
    store.set('demo', state.demo);
    fillDemoPlaces();
    state.period = null;
    state.periodPickedAt = 0;
    state.train = null;
    state.trainPickedAt = 0;
    load();
  };
  for (const el of [$('demo-on'), $('demo-at'), sel]) el.addEventListener('change', onDemoChange);

  const onResume = () => {
    if (state.demo.on) return;
    clearStalePicks();
    refreshLocation();
    load({ quiet: true });
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onResume();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) onResume();
  });
}

// ---------- background alerts (Android app) ----------

function renderAlerts() {
  const st = state.nativeStatus;
  const btn = $('alerts-toggle');
  $('alerts-test').hidden = !st?.enabled;
  btn.textContent = st?.enabled ? 'Turn off alerts' : 'Turn on alerts';
  btn.setAttribute('aria-pressed', String(!!st?.enabled));
  const bits = [];
  if (st?.enabled) {
    bits.push('Alerts are on.');
    if (!st.background) bits.push('Location is only allowed while the app is open, so alerts in your pocket won\'t work. In Android settings for Commute Check, set Location to "Allow all the time".');
    if (!st.notifications) bits.push('Notifications are turned off for this app.');
    if (st.lastCheckAt) bits.push(`Last check ${new Date(st.lastCheckAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}: ${st.lastCheckResult ?? ''}`);
  } else {
    bits.push('Alerts are off.');
  }
  $('alerts-status').textContent = bits.join(' ');
}

async function refreshNativeStatus() {
  try {
    state.nativeStatus = await native.getStatus();
  } catch {
    state.nativeStatus = null;
  }
  renderAlerts();
}

async function setupAlerts(meta) {
  $('alerts').hidden = false;
  $('alerts-toggle').addEventListener('click', async () => {
    try {
      state.nativeStatus = state.nativeStatus?.enabled
        ? await native.disable()
        : await native.enable({ apiBase: API, places: meta.places ?? {}, windows: meta.windows ?? [] });
    } catch (err) {
      $('alerts-status').textContent = err?.message || String(err);
      return;
    }
    renderAlerts();
  });
  $('alerts-test').addEventListener('click', async () => {
    await native.checkNow();
    $('alerts-status').textContent = 'Checking… a notification should arrive in a few seconds.';
    setTimeout(refreshNativeStatus, 8000);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshNativeStatus();
  });
  await refreshNativeStatus();
}

async function start() {
  const defaultMeta = { scenarios: { normal: 'Normal day' } };
  {
    const qs = new URLSearchParams(location.search);
    if (qs.has('place')) state.demoPlace = qs.get('place');
  }
  // Wire controls and start timers immediately so a slow/flaky network never leaves the UI dead.
  wire(defaultMeta);
  if (state.loc.on && !state.demo.on) startLocation();
  schedule();
  if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  const metaPromise = fetchJson(`${API}/api/meta`, { timeoutMs: 8_000 })
    .then((meta) => {
      populateMeta(meta);
      return meta;
    })
    .catch(() => defaultMeta);

  if (state.demo.on && state.demoPlace) {
    // Demo place coordinates live in /api/meta; wait for it first in demo mode only.
    await metaPromise;
  }
  await load();
  if (native) await setupAlerts(await metaPromise);
}

start();
