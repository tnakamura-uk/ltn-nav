// London 規制回避ナビ — routing & restriction logic (no UI).
(function (root) {
  'use strict';
  // ---------- language ----------
  const TXT = {
    ja: {
      calcBase: '最短ルートを計算中…', loading: '時間帯の通行規制を取得中…', avoiding: '規制 {n} か所を避けて再計算中…（{i}回目）', more: '規制データを追加取得中…',
      searchFail: '検索に失敗しました。少し待ってからもう一度お試しください', noConn: 'ルート計算サーバーに接続できませんでした。電波の良い場所でもう一度お試しください',
      busy: 'ルート計算サーバーが混み合っています。数秒待ってからもう一度お試しください', noRoute: 'ルートが見つかりませんでした',
      osmFail: '規制データ（OpenStreetMap）を取得できませんでした: ', unnamed: '名称のない道路', timed: '時間帯規制',
      days: ['月', '火', '水', '木', '金', '土', '日'], sh: '学校休暇中は除く', ph: '祝日は除く', endAt: '{t} まで', allTimes: '終日'
    },
    en: {
      calcBase: 'Calculating the shortest route…', loading: 'Loading timed restrictions…', avoiding: 'Recalculating to avoid {n} restriction(s)… (pass {i})', more: 'Loading more restriction data…',
      searchFail: 'Search failed. Please try again in a moment', noConn: "Couldn't reach the routing server. Please try again with a better signal",
      busy: 'The routing server is busy. Please try again in a few seconds', noRoute: 'No route found',
      osmFail: "Couldn't load restriction data (OpenStreetMap): ", unnamed: 'Unnamed road', timed: 'Timed restriction',
      days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], sh: 'not in school holidays', ph: 'not on bank holidays', endAt: 'until {t}', allTimes: 'at all times'
    }
  };
  let lang = 'ja';
  const tr = (k, v) => String(TXT[lang][k] !== undefined ? TXT[lang][k] : TXT.ja[k]).replace(/\{(\w+)\}/g, (m, n) => (v && n in v) ? v[n] : m);
  function setLang(l) { lang = TXT[l] ? l : 'en'; }
  const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
  const NOMINATIM_CTX = { lat: 51.5, lon: -0.12, address: { country_code: 'gb', state: 'England' } };
  const RESTRICTIVE = new Set(['no', 'private', 'destination', 'delivery', 'customers', 'permit', 'permissive_no']);
  const ALLOWING = new Set(['yes', 'designated', 'permissive']);
  const VEHICLE_KEYS = {
    car: ['access', 'vehicle', 'motor_vehicle', 'motorcar'],
    taxi: ['access', 'vehicle', 'motor_vehicle', 'motorcar', 'taxi'],
    goods: ['access', 'vehicle', 'motor_vehicle', 'goods']
  };
  const HIT_M = 12;          // route within this distance of a restriction's centre = passes through it
  const WINDOW_PAD_MS = 15 * 60 * 1000;

  // ---------- geometry (local metres; fine at London scale) ----------
  const KX = 111320 * Math.cos(51.5 * Math.PI / 180), KY = 110574;
  const xy = p => [p[1] * KX, p[0] * KY];
  function segDist(p, a, b) {
    const [px, py] = xy(p), [ax, ay] = xy(a), [bx, by] = xy(b);
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }
  function distToLine(p, line) {
    let best = Infinity;
    for (let i = 1; i < line.length; i++) {
      // cheap reject
      const a = line[i - 1], b = line[i];
      const minLat = Math.min(a[0], b[0]) - 0.003, maxLat = Math.max(a[0], b[0]) + 0.003;
      const minLng = Math.min(a[1], b[1]) - 0.005, maxLng = Math.max(a[1], b[1]) + 0.005;
      if (best < 200 && (p[0] < minLat || p[0] > maxLat || p[1] < minLng || p[1] > maxLng)) continue;
      const d = segDist(p, a, b);
      if (d < best) best = d;
    }
    return best;
  }
  const dist = (a, b) => { const [ax, ay] = xy(a), [bx, by] = xy(b); return Math.hypot(ax - bx, ay - by); };
  function midpoint(line) {
    let total = 0; for (let i = 1; i < line.length; i++) total += dist(line[i - 1], line[i]);
    let half = total / 2;
    for (let i = 1; i < line.length; i++) {
      const d = dist(line[i - 1], line[i]);
      if (half <= d && d > 0) { const t = half / d; return [line[i - 1][0] + t * (line[i][0] - line[i - 1][0]), line[i - 1][1] + t * (line[i][1] - line[i - 1][1])]; }
      half -= d;
    }
    return line[0];
  }
  function triangle(c, rM) { // small closed ring of [lon, lat] around a point (4 vertices; Valhalla allows 100 in total)
    const dy = rM / KY, dx = rM / KX, lat = c[0], lng = c[1];
    return [[lng, lat + dy], [lng + dx, lat - dy], [lng - dx, lat - dy], [lng, lat + dy]];
  }
  function bounds(line, padDeg) {
    let s = 90, w = 180, n = -90, e = -180;
    line.forEach(p => { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); });
    return { s: s - padDeg, w: w - padDeg * 1.6, n: n + padDeg, e: e + padDeg * 1.6 };
  }
  const inside = (b, o) => o.s >= b.s && o.n <= b.n && o.w >= b.w && o.e <= b.e;

  // ---------- conditional restrictions ----------
  function splitTop(str, sep) {
    const out = []; let depth = 0, cur = '';
    for (const ch of str) {
      if (ch === '(') depth++; else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === sep && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out.map(s => s.trim()).filter(Boolean);
  }
  function parseConditional(value) {
    return splitTop(value, ';').map(part => {
      const i = part.indexOf('@');
      if (i < 0) return null;
      let cond = part.slice(i + 1).trim();
      if (cond.startsWith('(') && cond.endsWith(')')) cond = cond.slice(1, -1).trim();
      return { val: part.slice(0, i).trim().toLowerCase(), cond };
    }).filter(Boolean);
  }
  // Returns {active:bool, uncertain:bool, applicable:bool}
  function evalCondition(cond, from, to) {
    const OH = root.opening_hours;
    if (/[<>]|\b(wet|snow|stay|weight|length|height|width|axles|occupants|hazmat)\b/i.test(cond)) return { applicable: false };
    // split "AND" combos: keep only time part if any
    let c = cond.replace(/\s+AND\s+.*$/i, '');
    let uncertain = false;
    if (/\bSH\b/.test(c)) { // UK school holidays are not known to the evaluator → treat as term time (conservative)
      c = c.replace(/;?\s*SH\s+off\b/gi, '').replace(/,?\s*SH\b[^;,]{0,}/g, '').trim();
      uncertain = true;
    }
    try {
      const oh = new OH(c, NOMINATIM_CTX, { mode: 0 });
      return { applicable: true, active: oh.getOpenIntervals(from, to).length > 0, uncertain };
    } catch (e) {
      return { applicable: true, active: true, uncertain: true }; // unknown syntax → be safe
    }
  }
  function assess(tags, vehicle, from, to) {
    const keys = VEHICLE_KEYS[vehicle] || VEHICLE_KEYS.car;
    let result = null;
    keys.forEach((k, idx) => {
      const specific = idx >= 3; // motorcar / taxi / goods
      for (const dir of ['', ':forward', ':backward']) {
        const base = tags[k + dir];
        if (specific && base && ALLOWING.has(base.toLowerCase())) result = null; // explicit exemption for this vehicle
        const cv = tags[k + dir + ':conditional'];
        if (!cv) continue;
        for (const ent of parseConditional(cv)) {
          const ev = evalCondition(ent.cond, from, to);
          if (!ev.applicable) continue;
          if (ev.active) {
            if (RESTRICTIVE.has(ent.val)) result = { restricted: true, uncertain: ev.uncertain, cond: ent.cond, val: ent.val, key: k + dir };
            else if (ALLOWING.has(ent.val)) result = null;
          } else if (RESTRICTIVE.has(ent.val) && (!result || !result.restricted)) {
            result = { restricted: false, cond: ent.cond, val: ent.val, key: k + dir };
          }
        }
      }
    });
    return result;
  }
  function summarise(tags) {
    if (tags['dtro:end']) {
      const d = new Date(tags['dtro:end']);
      const t = lang === 'ja' ? `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      return tr('endAt', { t });
    }
    const parts = [];
    Object.keys(tags).filter(k => /:conditional$/.test(k)).forEach(k => {
      parseConditional(tags[k]).forEach(e => {
        if (!RESTRICTIVE.has(e.val)) return;
        let c = e.cond.replace(/\bSH off\b/g, tr('sh')).replace(/\bPH off\b/g, tr('ph'));
        ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].forEach((k, i) => { c = c.replace(new RegExp('\\b' + k + '\\b', 'g'), TXT[lang].days[i]); });
        parts.push(c === '00:00-24:00' ? tr('allTimes') : c);
      });
    });
    return [...new Set(parts)].join(' / ') || tr('timed');
  }

  // ---------- network (no API keys needed) ----------
  // Routing: Valhalla demo server run by FOSSGIS (fair use, max 1 request/second).
  // Search: postcodes.io for UK postcodes, Photon (komoot) for everything else.
  const VALHALLA = 'https://valhalla1.openstreetmap.de/route';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let lastRouteAt = 0;
  function decodePolyline6(str) {
    const out = []; let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (const which of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = (result & 1) ? ~(result >> 1) : (result >> 1);
        if (which === 0) lat += d; else lng += d;
      }
      out.push([lat / 1e6, lng / 1e6]);
    }
    return out;
  }
  const UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
  async function geocode(text, near) {
    const q = text.trim();
    if (UK_POSTCODE.test(q)) {
      const res = await fetch('https://api.postcodes.io/postcodes/' + encodeURIComponent(q));
      if (res.ok) {
        const j = await res.json();
        if (j.result) return [{ label: j.result.postcode + '（' + (j.result.admin_district || '') + '）', lat: j.result.latitude, lng: j.result.longitude }];
      }
    }
    const p = new URLSearchParams({ q, limit: '6', lang: 'en', bbox: '-0.56,51.26,0.33,51.72' });
    if (near) { p.set('lat', near[0]); p.set('lon', near[1]); }
    const res = await fetch('https://photon.komoot.io/api/?' + p);
    if (!res.ok) throw new Error(tr('searchFail'));
    const j = await res.json();
    return (j.features || []).map(f => {
      const pr = f.properties || {};
      const street = [pr.housenumber, pr.street].filter(Boolean).join(' ');
      const label = [pr.name, street, pr.postcode, pr.district || pr.city].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
      return { label: label || q, lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] };
    });
  }
  const MAX_LOCS = 50, MAX_RINGS = 25;
  async function route(from, to, avoid) {
    const wait = 1100 - (Date.now() - lastRouteAt);
    if (wait > 0) await sleep(wait);
    lastRouteAt = Date.now();
    const body = {
      locations: [{ lat: from[0], lon: from[1] }, { lat: to[0], lon: to[1] }],
      costing: 'auto', units: 'kilometers', directions_options: { units: 'kilometers' }, directions_type: 'none'
    };
    if (avoid && avoid.locations.length) body.exclude_locations = avoid.locations.slice(0, MAX_LOCS).map(p => ({ lat: p[0], lon: p[1] }));
    if (avoid && avoid.rings.length) body.exclude_polygons = avoid.rings.slice(0, MAX_RINGS);
    let res;
    try {
      res = await fetch(VALHALLA, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (e) { throw new Error(tr('noConn')); }
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.trip) {
      if (res.status === 429) throw new Error(tr('busy'));
      throw new Error(tr('noRoute') + (j.error ? ' (' + j.error + ')' : ''));
    }
    const coords = [];
    j.trip.legs.forEach(l => decodePolyline6(l.shape).forEach(p => coords.push(p)));
    return { coords, distance: (j.trip.summary.length || 0) * 1000, duration: j.trip.summary.time || 0 };
  }
  // Prebuilt regional data (refreshed nightly by GitHub Actions) - fast and does not depend on busy public servers.
  let regionIds = ['london'], regionsMeta = null, dataDate = null, DATA_BASE = '';
  function setDataBase(url) { DATA_BASE = url || ''; regionsMeta = null; for (const k in fileCache) delete fileCache[k]; }
  const fileCache = {};
  async function loadRegions() {
    if (!regionsMeta) regionsMeta = fetch(DATA_BASE + 'data/regions.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
    const m = await regionsMeta;
    if (!m) { regionsMeta = null; return [{ id: 'london', name: { ja: 'ロンドン', en: 'London' }, file: 'data/london.json', bbox: [51.28, -0.52, 51.70, 0.34] }]; }
    return m.regions;
  }
  function setRegions(ids) { regionIds = ids && ids.length ? ids.slice() : ['london']; areaCache = null; }
  async function fromDataset(b) {
    const hit = (await loadRegions()).filter(r => regionIds.includes(r.id) && !(b.n < r.bbox[0] || b.s > r.bbox[2] || b.e < r.bbox[1] || b.w > r.bbox[3]));
    if (!hit.length) return null; // outside the chosen regions: ask the live server instead
    const ids = new Set(), out = []; let loaded = 0, oldest = null;
    for (const r of hit) {
      if (!fileCache[r.file]) fileCache[r.file] = fetch(DATA_BASE + r.file, { cache: 'no-cache' }).then(x => x.ok ? x.json() : null).catch(() => null);
      const d = await fileCache[r.file];
      if (!d || !Array.isArray(d.ways)) { delete fileCache[r.file]; continue; }
      loaded++;
      if (d.generated && (!oldest || d.generated < oldest)) oldest = d.generated;
      for (const w of d.ways) {
        if (ids.has(w[0]) || !w[3].some(p => p[0] >= b.s && p[0] <= b.n && p[1] >= b.w && p[1] <= b.e)) continue;
        ids.add(w[0]); out.push({ id: w[0], tags: w[2], line: w[3], name: w[1] || tr('unnamed') });
      }
    }
    if (!loaded) return null;
    dataDate = oldest;
    return out;
  }
  async function overpass(b) {
    const pre = await fromDataset(b);
    if (pre) return pre;
    dataDate = null;
    const q = `[out:json][timeout:25];way["highway"][~"^(access|vehicle|motor_vehicle|motorcar|goods|taxi)(:forward|:backward)?:conditional$"~"."](${b.s},${b.w},${b.n},${b.e});out tags geom;`;
    let lastErr;
    for (const url of OVERPASS) {
      try {
        const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const j = JSON.parse(await res.text()); // some mirrors answer errors as HTML with status 200
        return (j.elements || []).filter(e => e.geometry && e.geometry.length > 1).map(e => ({
          id: e.id, tags: e.tags || {}, line: e.geometry.map(g => [g.lat, g.lon]),
          name: (e.tags && (e.tags.name || e.tags.ref)) || tr('unnamed')
        }));
      } catch (e) { lastErr = e; }
    }
    throw new Error(tr('osmFail') + (lastErr && lastErr.message));
  }

  // ---------- divergence → Google Maps waypoints ----------
  function divergenceWaypoints(base, alt, max) {
    const runs = []; let cur = null;
    for (let i = 0; i < alt.length; i++) {
      const d = distToLine(alt[i], base);
      if (d > 35) {
        if (!cur) cur = { start: i, len: 0, best: i, bestD: d };
        else cur.len += dist(alt[i - 1], alt[i]);
        if (d > cur.bestD) { cur.best = i; cur.bestD = d; }
      } else if (cur) { runs.push(cur); cur = null; }
    }
    if (cur) runs.push(cur);
    return runs.filter(r => r.len > 40).sort((a, b) => b.len - a.len).slice(0, max)
      .sort((a, b) => a.best - b.best).map(r => alt[r.best]);
  }
  function googleMapsUrl(from, to, waypoints) {
    const f = p => p[0].toFixed(6) + ',' + p[1].toFixed(6);
    const p = new URLSearchParams({ api: '1', origin: f(from), destination: f(to), travelmode: 'driving' });
    if (waypoints && waypoints.length) p.set('waypoints', waypoints.map(f).join('|'));
    return 'https://www.google.com/maps/dir/?' + p.toString();
  }

  // ---------- main ----------
  async function planRoute({ vehicle, from, to, depart, onProgress }) {
    const say = onProgress || (() => {});
    say(tr('calcBase'));
    const baseRoute = await route(from, to, null);
    const winFrom = depart, winTo = new Date(depart.getTime() + baseRoute.duration * 1000 * 1.5 + WINDOW_PAD_MS);

    let fetched = bounds(baseRoute.coords, 0.012);
    say(tr('loading'));
    let ways = await overpass(fetched);
    const seen = new Map();
    const ingest = list => list.forEach(w => {
      if (seen.has(w.id)) return;
      const a = assess(w.tags, vehicle, winFrom, winTo);
      if (!a) return;
      seen.set(w.id, Object.assign(w, { mid: midpoint(w.line), active: a.restricted, uncertain: !!a.uncertain, summary: summarise(w.tags) }));
    });
    ingest(ways);
    const all = () => [...seen.values()];
    const hits = r => all().filter(x => x.active && distToLine(x.mid, r.coords) < HIT_M);

    // avoid: id -> 'loc' (Valhalla exclude_locations, snaps to that road) or 'ring' (small polygon, if the point alone did not work)
    let cur = baseRoute, avoid = new Map(), stillHit = hits(baseRoute);
    const count = kind => [...avoid.values()].filter(v => v === kind).length;
    for (let iter = 0; iter < 5 && stillHit.length; iter++) {
      stillHit.forEach(x => {
        if (!avoid.has(x.id)) avoid.set(x.id, count('loc') < MAX_LOCS ? 'loc' : 'ring');
        else if (avoid.get(x.id) === 'loc' && count('ring') < MAX_RINGS) avoid.set(x.id, 'ring');
      });
      // also pre-emptively avoid active restrictions close to the current route, nearest first
      all().filter(x => x.active && !avoid.has(x.id))
        .map(x => [x, distToLine(x.mid, cur.coords)]).filter(([, d]) => d < 400).sort((a, b) => a[1] - b[1])
        .forEach(([x]) => { if (count('loc') < 30) avoid.set(x.id, 'loc'); }); // keep room for roads the route actually hits
      say(tr('avoiding', { n: avoid.size, i: iter + 1 }));
      const ids = [...avoid.entries()];
      let next;
      try {
        next = await route(from, to, {
          locations: ids.filter(([, k]) => k === 'loc').map(([id]) => seen.get(id).mid),
          rings: ids.filter(([, k]) => k === 'ring').map(([id]) => triangle(seen.get(id).mid, 9))
        });
      } catch (e) {
        break; // avoiding this many places left no way through: keep the best route found so far and list what it still passes
      }
      cur = next;
      const nb = bounds(cur.coords, 0.006);
      if (!inside(fetched, nb)) {
        fetched = { s: Math.min(fetched.s, nb.s), w: Math.min(fetched.w, nb.w), n: Math.max(fetched.n, nb.n), e: Math.max(fetched.e, nb.e) };
        say(tr('more'));
        ingest(await overpass(fetched));
      }
      stillHit = hits(cur);
    }
    const avoidedIds = new Set(hits(baseRoute).map(x => x.id));
    all().forEach(x => { x.nearRoute = distToLine(x.mid, cur.coords) < 300; });
    return {
      baseRoute, route: cur, restrictions: all(), dataDate,
      avoided: all().filter(x => avoidedIds.has(x.id) && !stillHit.includes(x)),
      stillHit,
      waypoints: avoidedIds.size ? divergenceWaypoints(baseRoute.coords, cur.coords, 3) : []
    };
  }

  // ---------- driving mode: restrictions around the current position ----------
  const RESTRICT_LABEL = {
    ja: { no: '進入禁止', permissive_no: '進入禁止', private: '関係車両以外 進入禁止', permit: '許可車以外 進入禁止',
      destination: '通り抜け禁止（沿道の用事のみ可）', delivery: '配送車以外 進入禁止', customers: '利用者以外 進入禁止' },
    en: { no: 'closed to motor vehicles', permissive_no: 'closed to motor vehicles', private: 'access only', permit: 'permit holders only',
      destination: 'no through traffic', delivery: 'deliveries only', customers: 'customers only' }
  };
  const DTRO_LABEL = { // official orders (D-TRO) say what kind of order it is
    ja: { closure: '通行止め（工事・イベント等）', noentry: '進入禁止', pedestrian: '歩行者専用区域', busgate: 'バスゲート（バス等以外 通行禁止）' },
    en: { closure: 'road closed (works or event)', noentry: 'no entry', pedestrian: 'pedestrian zone', busgate: 'bus gate (buses etc. only)' }
  };
  const labelFor = (tags, val) => (tags.dtro && DTRO_LABEL[lang][tags.dtro]) || RESTRICT_LABEL[lang][val] || tr('timed');
  function closest(p, line) { // nearest point of a polyline to p, with distance in metres
    const [px, py] = xy(p); let best = { d: Infinity, pt: line[0] };
    for (let i = 1; i < line.length; i++) {
      const [ax, ay] = xy(line[i - 1]), [bx, by] = xy(line[i]);
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
      const cx = ax + t * dx, cy = ay + t * dy, d = Math.hypot(px - cx, py - cy);
      if (d < best.d) best = { d, pt: [cy / KY, cx / KX] };
    }
    return best;
  }
  function bearing(a, b) { const [ax, ay] = xy(a), [bx, by] = xy(b); return (Math.atan2(bx - ax, by - ay) * 180 / Math.PI + 360) % 360; }
  function nextChange(tags, now) { // when the restriction next switches on or off (null if unknown)
    let t = null;
    Object.keys(tags).filter(k => /:conditional$/.test(k)).forEach(k => parseConditional(tags[k]).forEach(e => {
      if (!RESTRICTIVE.has(e.val)) return;
      let c = e.cond.replace(/\s+AND\s+.*$/i, '');
      if (/\bSH\b/.test(c)) c = c.replace(/;?\s*SH\s+off\b/gi, '').replace(/,?\s*SH\b[^;,]{0,}/g, '').trim();
      try { const n = new root.opening_hours(c, NOMINATIM_CTX, { mode: 0 }).getNextChange(now); if (n && (!t || n < t)) t = n; } catch (err) { }
    }));
    return t;
  }
  let areaCache = null; // { b, ways } - roads fetched for a 2 km box, reused while we stay inside it
  async function nearby(pos, radiusM, vehicle, now) {
    const box = r => ({ s: pos[0] - r / KY, n: pos[0] + r / KY, w: pos[1] - r / KX, e: pos[1] + r / KX });
    const want = box(radiusM);
    if (!areaCache || !inside(areaCache.b, want)) { const b = box(2000); areaCache = { b, ways: await overpass(b) }; }
    const later = new Date(now.getTime() + 60000), out = [];
    for (const w of areaCache.ways) {
      const c = closest(pos, w.line);
      if (c.d > radiusM) continue;
      const a = assess(w.tags, vehicle, now, later);
      if (!a) continue;
      out.push({ id: w.id, name: w.name, line: w.line, tags: w.tags, active: a.restricted, uncertain: !!a.uncertain,
        label: labelFor(w.tags, a.val), summary: summarise(w.tags), dist: c.d, nearest: c.pt, changeAt: nextChange(w.tags, now) });
    }
    return out.sort((x, y) => x.dist - y.dist);
  }

  const api = { planRoute, geocode, decodePolyline6, googleMapsUrl, assess, parseConditional, evalCondition, divergenceWaypoints, distToLine, midpoint, summarise, nearby, bearing, closest, nextChange, setLang, setRegions, loadRegions, setDataBase };
  root.Logic = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
