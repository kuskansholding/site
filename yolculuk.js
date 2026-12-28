// Secilen geminin yolculugu: son gunlerdeki izi (Open Waters), nereden geldigi, nereye gittigi.
const motor = require('./rota-motoru');
const DAYS = 7, TTL = 5 * 60 * 1000, cache = new Map();

async function get(url, key) {
  const headers = { 'User-Agent': 'RotaDalga/2.0' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(r.status === 429 ? 'iz servisi istek sınırı doldu' : 'iz servisi hata verdi (' + r.status + ')');
  return r.json();
}

// GeoJSON iz -> [{lat, lon, t, sog, nav, gap}]
function points(f) {
  const g = f?.geometry, p = f?.properties || {};
  const coords = g?.type === 'LineString' ? g.coordinates : g?.type === 'Point' ? [g.coordinates] : [];
  const gaps = new Set(p.breaks || []);
  return coords.map(([lon, lat], i) => ({ lat, lon, t: p.times?.[i] || null, sog: p.sog?.[i] ?? null, nav: p.nav_status?.[i] ?? null, gap: gaps.has(i) }));
}

// Izde geriye dogru: geminin en son durdugu (ve sonra ayrildigi) liman
function lastStop(track, here, destination) {
  for (let i = track.length - 1; i >= 0; i--) {
    const p = track[i];
    const stopped = p.nav === 1 || p.nav === 5 || (p.sog != null && p.sog < 0.5);
    if (!stopped || motor.dist([p.lon, p.lat], [here.lon, here.lat]) < 8) continue;
    const port = motor.nearestPort(p, 10);
    if (port && port.code !== destination?.code) return { ...port, leftAt: p.t };
  }
  return null;
}

async function load(rest, key, mmsi) {
  const hit = cache.get(mmsi);
  if (hit && Date.now() - hit.at < TTL) return hit;
  const from = new Date(Date.now() - DAYS * 86400000).toISOString().slice(0, 19) + 'Z';
  const [detail, track] = await Promise.allSettled([get(`${rest}/${mmsi}`, key), get(`${rest}/${mmsi}/track?from=${from}`, key)]);
  const out = {
    at: Date.now(),
    props: detail.status === 'fulfilled' ? detail.value.properties || {} : {},
    track: track.status === 'fulfilled' ? points(track.value) : [],
    error: track.status === 'rejected' ? track.reason.message : '',
  };
  if (!out.error) {
    cache.set(mmsi, out);
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }
  return out;
}

// here: {lat, lon}; dest: AIS'e murettebatin yazdigi varis yeri
async function voyage(rest, key, mmsi, here, dest) {
  const d = await load(rest, key, mmsi);
  const text = String(d.props.destination || dest || '').replace(/@+/g, '').trim();
  const { from, to } = motor.parseDestination(text, here);
  const origin = from ? { ...from, source: 'ais' } : (() => { const s = lastStop(d.track, here, to); return s && { ...s, source: 'iz' }; })();
  let route = null;
  if (to && motor.dist([here.lon, here.lat], [to.lon, to.lat]) > 3) {
    const r = motor.route([here, to]);
    if (!r.error) route = { nm: r.nm, pts: r.legs[0].pts, passed: r.passed };
  }
  return { text, eta: d.props.eta || null, origin: origin || null, destination: to, route, track: d.track, error: d.error };
}
module.exports = { voyage };
