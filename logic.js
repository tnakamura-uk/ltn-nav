// London 規制回避ナビ — routing & restriction logic (no UI).
(function (root) {
  'use strict';
  const ORS = 'https://api.openrouteservice.org';
  const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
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
  function square(c, halfM) {
    const dy = halfM / KY, dx = halfM / KX, lat = c[0], lng = c[1];
    return [[[lng - dx, lat - dy], [lng + dx, lat - dy], [lng + dx, lat + dy], [lng - dx, lat + dy], [lng - dx, lat - dy]]];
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
    const parts = [];
    Object.keys(tags).filter(k => /:conditional$/.test(k)).forEach(k => {
      parseConditional(tags[k]).forEach(e => {
        if (RESTRICTIVE.has(e.val)) parts.push(e.cond.replace(/\bMo\b/g, '月').replace(/\bTu\b/g, '火').replace(/\bWe\b/g, '水').replace(/\bTh\b/g, '木').replace(/\bFr\b/g, '金').replace(/\bSa\b/g, '土').replace(/\bSu\b/g, '日').replace(/\bSH off\b/g, '学校休暇中は除く').replace(/\bPH off\b/g, '祝日は除く'));
      });
    });
    return [...new Set(parts)].join(' / ') || '時間帯規制';
  }

  // ---------- network ----------
  async function orsFetch(key, path, body) {
    const res = await fetch(ORS + path, {
      method: body ? 'POST' : 'GET',
      headers: Object.assign({ Authorization: key, Accept: 'application/json, application/geo+json' }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (j.error && (j.error.message || j.error)) || j.message || res.statusText;
      if (res.status === 401 || res.status === 403) throw new Error('API キーが正しくありません（設定を確認してください）');
      if (res.status === 429) throw new Error('openrouteservice の利用上限に達しました。しばらく待ってから再試行してください');
      throw new Error('ルート計算エラー: ' + msg);
    }
    return j;
  }
  async function geocode(key, text, near) {
    const p = new URLSearchParams({ api_key: key, text, 'boundary.country': 'GB', size: '6' });
    if (near) { p.set('focus.point.lat', near[0]); p.set('focus.point.lon', near[1]); }
    const res = await fetch(ORS + '/geocode/search?' + p);
    if (!res.ok) throw new Error('検索に失敗しました（API キーを確認してください）');
    const j = await res.json();
    return (j.features || []).map(f => ({ label: f.properties.label, lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] }));
  }
  async function route(key, from, to, avoidSquares, vehicle) {
    const body = { coordinates: [[from[1], from[0]], [to[1], to[0]]], instructions: false, preference: 'recommended' };
    if (avoidSquares && avoidSquares.length) body.options = { avoid_polygons: { type: 'MultiPolygon', coordinates: avoidSquares } };
    const j = await orsFetch(key, '/v2/directions/driving-car/geojson', body);
    const f = j.features && j.features[0];
    if (!f) throw new Error('ルートが見つかりませんでした');
    return { coords: f.geometry.coordinates.map(c => [c[1], c[0]]), distance: f.properties.summary.distance || 0, duration: f.properties.summary.duration || 0 };
  }
  async function overpass(b) {
    const q = `[out:json][timeout:60];way["highway"][~"^(access|vehicle|motor_vehicle|motorcar|goods|taxi)(:forward|:backward)?:conditional$"~"."](${b.s},${b.w},${b.n},${b.e});out tags geom;`;
    let lastErr;
    for (const url of OVERPASS) {
      try {
        const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const j = await res.json();
        return (j.elements || []).filter(e => e.geometry && e.geometry.length > 1).map(e => ({
          id: e.id, tags: e.tags || {}, line: e.geometry.map(g => [g.lat, g.lon]),
          name: (e.tags && (e.tags.name || e.tags.ref)) || '名称のない道路'
        }));
      } catch (e) { lastErr = e; }
    }
    throw new Error('規制データ（OpenStreetMap）を取得できませんでした: ' + (lastErr && lastErr.message));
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
  async function planRoute({ key, vehicle, from, to, depart, onProgress }) {
    const say = onProgress || (() => {});
    say('最短ルートを計算中…');
    const baseRoute = await route(key, from, to, null, vehicle);
    const winFrom = depart, winTo = new Date(depart.getTime() + baseRoute.duration * 1000 * 1.5 + WINDOW_PAD_MS);

    let fetched = bounds(baseRoute.coords, 0.012);
    say('時間帯の通行規制を取得中…');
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

    let cur = baseRoute, avoid = new Map(), stillHit = hits(baseRoute);
    for (let iter = 0; iter < 5 && stillHit.length; iter++) {
      stillHit.forEach(x => avoid.set(x.id, avoid.has(x.id) ? 14 : 7)); // grow the box if it was ignored once
      // also pre-emptively avoid active restrictions near the current route
      all().filter(x => x.active && !avoid.has(x.id) && distToLine(x.mid, cur.coords) < 1500).slice(0, 200).forEach(x => avoid.set(x.id, 7));
      say(`規制 ${avoid.size} か所を避けて再計算中…（${iter + 1}回目）`);
      cur = await route(key, from, to, [...avoid].map(([id, h]) => square(seen.get(id).mid, h)), vehicle);
      const nb = bounds(cur.coords, 0.006);
      if (!inside(fetched, nb)) {
        fetched = { s: Math.min(fetched.s, nb.s), w: Math.min(fetched.w, nb.w), n: Math.max(fetched.n, nb.n), e: Math.max(fetched.e, nb.e) };
        say('規制データを追加取得中…');
        ingest(await overpass(fetched));
      }
      stillHit = hits(cur);
    }
    const avoidedIds = new Set(hits(baseRoute).map(x => x.id));
    all().forEach(x => { x.nearRoute = distToLine(x.mid, cur.coords) < 300; });
    return {
      baseRoute, route: cur, restrictions: all(),
      avoided: all().filter(x => avoidedIds.has(x.id) && !stillHit.includes(x)),
      stillHit,
      waypoints: avoidedIds.size ? divergenceWaypoints(baseRoute.coords, cur.coords, 3) : []
    };
  }

  const api = { planRoute, geocode, googleMapsUrl, assess, parseConditional, evalCondition, divergenceWaypoints, distToLine, midpoint, summarise };
  root.Logic = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
