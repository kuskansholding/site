// RotaDalga rota motoru: liman -> liman en kisa deniz yolu.
// Ag verisi: Eurostat searoute (EUPL-1.2), limanlar: marchah/sea-ports (MIT). Bkz. data/LISANS.txt
const fs = require('fs'), path = require('path');
const load = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'data', f), 'utf8'));

const R_NM = 3440.065, rad = (d) => d * Math.PI / 180;
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
function dist(a, b) { // [lon, lat] -> deniz mili
  const s = Math.sin(rad(b[1] - a[1]) / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(s)));
}

// Secilebilir kanal ve bogazlar. box: [bati, guney, dogu, kuzey] (agda etiketi olmayanlar icin)
const GATES = {
  suez: { ad: 'Süveyş Kanalı', acik: true },
  panama: { ad: 'Panama Kanalı', acik: true },
  kiel: { ad: 'Kiel Kanalı', acik: true },
  corinth: { ad: 'Korint Kanalı', acik: false },
  messina: { ad: 'Messina Boğazı', acik: true, box: [15.45, 38.0, 15.75, 38.35] },
  oresund: { ad: 'Öresund', acik: true, box: [12.3, 55.45, 13.05, 56.15] },
  malacca: { ad: 'Malakka Boğazı', acik: true },
  magellan: { ad: 'Macellan Boğazı', acik: true },
  drake: { ad: 'Drake Geçidi', acik: true, box: [-69, -63, -63, -55.7] },
  northeast: { ad: 'Kuzeydoğu Geçidi', acik: false },
  northwest: { ad: 'Kuzeybatı Geçidi', acik: false },
};
// Kapatilamayan ama rotada gecilince bildirilenler
const NAMES = { gibraltar: 'Cebelitarık Boğazı', babelmandeb: 'Babülmendep', dover: 'Dover Boğazı', bering: 'Bering Boğazı' };
const EXTRA = { bosphorus: ['İstanbul Boğazı', [28.95, 40.98, 29.2, 41.25]], dardanelles: ['Çanakkale Boğazı', [26.15, 40.0, 26.75, 40.45]], hormuz: ['Hürmüz Boğazı', [56.0, 25.9, 57.0, 27.0]] };

// ECA / SECA bolgeleri (MARPOL Ek VI) - YAKLASIK dikdortgenler
const ECA = [
  [12.0, 53.6, 30.5, 66.0], [10.5, 55.3, 13.0, 58.2], // Baltik
  [-2.0, 51.0, 9.0, 62.0], [-5.5, 48.5, 2.0, 51.2], // Kuzey Denizi ve Mans
  [-6.0, 30.0, 26.0, 46.0], [22.0, 30.0, 26.2, 41.0], [26.2, 30.0, 37.0, 40.0], // Akdeniz
  [-130.0, 30.0, -116.0, 49.5], [-77.0, 25.0, -60.0, 47.0], [-98.0, 24.0, -80.0, 31.0], // Kuzey Amerika
  [-68.5, 16.5, -63.5, 20.0], // ABD Karayip
];
const inBox = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];

/* ---------- Ag ---------- */
const nodes = [], adj = [], index = new Map();
function node(c) {
  const k = c[0] + ',' + c[1];
  let i = index.get(k);
  if (i === undefined) { i = nodes.push(c) - 1; index.set(k, i); adj.push([]); }
  return i;
}
for (const [line, pass] of load('deniz-agi.json')) {
  for (let i = 1; i < line.length; i++) {
    const a = node(line[i - 1]), b = node(line[i]);
    if (a === b) continue;
    const p = line[i - 1], q = line[i];
    const mid = [wrap(p[0] + wrap(q[0] - p[0]) / 2), (p[1] + q[1]) / 2];
    const gates = new Set(pass ? [pass] : []);
    for (const [id, g] of Object.entries(GATES)) if (g.box && inBox(mid, g.box)) gates.add(id);
    for (const [id, [, box]] of Object.entries(EXTRA)) if (inBox(mid, box)) gates.add(id);
    const e = { d: dist(p, q), eca: ECA.some((z) => inBox(mid, z)), gates: [...gates] };
    adj[a].push([b, e]); adj[b].push([a, e]);
  }
}
// Ana bagli parca: kopuk kucuk parcalara baglanmayalim
const main = new Uint8Array(nodes.length);
{
  const seen = new Uint8Array(nodes.length);
  let best = [];
  for (let s = 0; s < nodes.length; s++) {
    if (seen[s]) continue;
    const comp = [s]; seen[s] = 1;
    for (let k = 0; k < comp.length; k++) for (const [n] of adj[comp[k]]) if (!seen[n]) { seen[n] = 1; comp.push(n); }
    if (comp.length > best.length) best = comp;
  }
  for (const i of best) main[i] = 1;
}

// Noktaya yakin dugumler (liman -> ag baglantisi)
function near(p) {
  const found = [];
  for (let i = 0; i < nodes.length; i++) if (main[i]) found.push([dist(p, nodes[i]), i]);
  found.sort((a, b) => a[0] - b[0]);
  const limit = found[0][0] * 1.5 + 5;
  return found.slice(0, 6).filter((x) => x[0] <= limit);
}

class Heap {
  constructor() { this.a = []; }
  push(x) {
    const a = this.a;
    let i = a.push(x) - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= x[0]) break; a[i] = a[p]; i = p; }
    a[i] = x;
  }
  pop() {
    const a = this.a, top = a[0], x = a.pop();
    if (a.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= a.length) break;
        if (c + 1 < a.length && a[c + 1][0] < a[c][0]) c++;
        if (a[c][0] >= x[0]) break;
        a[i] = a[c]; i = c;
      }
      a[i] = x;
    }
    return top;
  }
}

// Tek bacak (Dijkstra). eca: 'izin' | 'az' | 'yok'
function leg(from, to, closed, eca) {
  const cost = new Float64Array(nodes.length).fill(Infinity), prev = new Int32Array(nodes.length).fill(-1), used = [];
  const heap = new Heap(), END = 3; // agin disinda kalan baglanti parcasi pahali: kestirmeden karaya girmesin
  for (const [d, i] of near(from)) { cost[i] = d * END; heap.push([cost[i], i]); }
  const goal = new Map(near(to).map(([d, i]) => [i, d * END]));
  let best = Infinity, last = -1;
  while (heap.a.length) {
    const [c, u] = heap.pop();
    if (c >= best) break;
    if (c > cost[u]) continue;
    if (goal.has(u) && c + goal.get(u) < best) { best = c + goal.get(u); last = u; }
    for (const [v, e] of adj[u]) {
      if (e.gates.some((g) => closed.has(g)) || (eca === 'yok' && e.eca)) continue;
      const next = c + e.d * (eca === 'az' && e.eca ? 1.6 : 1);
      if (next < cost[v]) { cost[v] = next; prev[v] = u; used[v] = e; heap.push([next, v]); }
    }
  }
  if (last < 0) return null;
  const path_ = [], passed = new Set();
  let nm = 0, ecaNm = 0;
  for (let u = last; u >= 0; u = prev[u]) {
    path_.push(nodes[u]);
    if (prev[u] >= 0) {
      const e = used[u];
      nm += e.d; if (e.eca) ecaNm += e.d;
      for (const g of e.gates) passed.add(g);
    }
  }
  path_.reverse();
  for (const [a, b] of [[from, path_[0]], [path_.at(-1), to]]) {
    const d = dist(a, b);
    nm += d; if (ECA.some((z) => inBox(a, z) && inBox(b, z))) ecaNm += d;
  }
  return { coords: [from, ...path_, to], nm, ecaNm, passed };
}

/* stops: [{lat, lon}], closed: kapali gecit kimlikleri */
function route(stops, closed = defaultClosed(), eca = 'izin') {
  const shut = new Set(closed), legs = [], passed = new Set();
  let nm = 0, ecaNm = 0, lastLon = null;
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i];
    const l = leg([wrap(a.lon), a.lat], [wrap(b.lon), b.lat], shut, eca);
    if (!l) return { error: `${i}. bacak için yol bulunamadı. Kapalı kanal/boğazları veya ECA ayarını değiştir.` };
    // boylami surekli tut (180 derece cizgisinde harita boyunca cizgi cikmasin)
    const pts = l.coords.map(([lon, lat]) => {
      lastLon = lastLon === null ? lon : lastLon + wrap(lon - lastLon);
      return { lat, lon: Math.round(lastLon * 1e5) / 1e5 };
    }).filter((p, k, all) => !k || p.lat !== all[k - 1].lat || p.lon !== all[k - 1].lon);
    legs.push({ pts, nm: l.nm, ecaNm: l.ecaNm });
    nm += l.nm; ecaNm += l.ecaNm;
    for (const g of l.passed) passed.add(g);
  }
  return { nm, ecaNm, legs, passed: [...passed].map((g) => GATES[g]?.ad || NAMES[g] || EXTRA[g]?.[0] || g) };
}
const defaultClosed = () => Object.keys(GATES).filter((g) => !GATES[g].acik);
const gateList = () => Object.entries(GATES).map(([id, g]) => ({ id, ad: g.ad, acik: g.acik }));

/* ---------- Liman arama ---------- */
const plain = (s) => String(s || '')
  .replace(/İ/g, 'i').replace(/I/g, 'i').replace(/ı/g, 'i')
  .replace(/Ğ/g, 'g').replace(/ğ/g, 'g')
  .replace(/Ü/g, 'u').replace(/ü/g, 'u')
  .replace(/Ş/g, 's').replace(/ş/g, 's')
  .replace(/Ö/g, 'o').replace(/ö/g, 'o')
  .replace(/Ç/g, 'c').replace(/ç/g, 'c')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().trim();
const PORTS = load('limanlar.json').map(([code, name, country, lat, lon]) => ({ code, name, country, lat, lon, key: plain(name), ckey: plain(code) }));
function ports(q) {
  const k = plain(q);
  if (k.length < 2) return [];
  const score = (p) => {
    if (p.ckey === k || p.key === k) return 0;
    if (p.ckey.startsWith(k)) return 1;
    if (p.key.startsWith(k)) return 2;
    if (p.ckey.includes(k)) return 3;
    if (p.key.includes(k)) return 4;
    return 9;
  };
  // Yazim hatasi toleransi: Levenshtein mesafesi (isim, ismin on eki ve her kelime icin)
  const maxErr = k.length <= 3 ? 0 : k.length <= 5 ? 1 : k.length <= 8 ? 2 : 3;
  const lev = (a, b) => {
    if (Math.abs(a.length - b.length) > maxErr) return 99;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      let min = i;
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (cur[j] < min) min = cur[j];
      }
      if (min > maxErr) return 99;
      prev = cur;
    }
    return prev[b.length];
  };
  const fuzzy = (p) => {
    let d = Math.min(lev(k, p.key), lev(k, p.key.slice(0, k.length)));
    for (const w of p.key.split(/[^a-z0-9]+/)) if (w.length >= 3) d = Math.min(d, lev(k, w));
    return d;
  };
  const hits = PORTS.map((p) => [score(p), p]).filter((x) => x[0] < 9)
    .sort((a, b) => a[0] - b[0] || (b[1].code.startsWith('TR') - a[1].code.startsWith('TR')) || a[1].name.localeCompare(b[1].name));
  if (maxErr > 0 && !hits.some((h) => h[1].key === k)) {
    const fuzz = PORTS.filter((p) => score(p) === 9).map((p) => [5 + fuzzy(p), p]).filter((x) => x[0] <= 5 + maxErr)
      .sort((a, b) => a[0] - b[0] || (b[1].code.startsWith('TR') - a[1].code.startsWith('TR')) || a[1].name.localeCompare(b[1].name));
    hits.push(...fuzz);
  }
  return hits.slice(0, 12).map(([, { key, ckey, ...p }]) => p);
}
/* ---------- AIS varis yeri metni ("TRIST", "TR IZM", "IZMIR", "GRPIR>TRMER") ---------- */
const BY_CODE = new Map(PORTS.map((p) => [p.code, p]));
const clean = ({ key, ...p }) => p;
function matchPort(text, here) {
  const t = text.toUpperCase().replace(/İ/g, 'I').replace(/[^A-Z0-9 ]/g, ' ').replace(/\b(PORT|ANCH|ANCHORAGE|ROADS|OPL|OFF)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length < 3) return null;
  const code = t.match(/^([A-Z]{2}) ?([A-Z0-9]{3})$/);
  if (code && BY_CODE.has(code[1] + code[2])) return clean(BY_CODE.get(code[1] + code[2]));
  // "TR IZMIR" gibi ulke onekli yazimlar
  const prefixed = t.match(/^([A-Z]{2}) (.{3,})$/);
  const name = plain(prefixed ? prefixed[2] : t), country = prefixed?.[1];
  let list = PORTS.filter((p) => p.key === name);
  if (!list.length && name.length >= 5) list = PORTS.filter((p) => p.key.startsWith(name));
  if (country && list.some((p) => p.code.startsWith(country))) list = list.filter((p) => p.code.startsWith(country));
  if (!list.length) return null;
  const d = (p) => (here ? dist([here.lon, here.lat], [p.lon, p.lat]) : 0); // ayni adli limanlarda yakin olan
  return clean(list.sort((a, b) => d(a) - d(b))[0]);
}
function parseDestination(text, here) {
  const parts = String(text || '').split(/\s*(?:<>|->|=>|>+| - |\/| TO )\s*/i).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return { from: null, to: null };
  return { from: parts.length > 1 ? matchPort(parts[0], here) : null, to: matchPort(parts.at(-1), here) };
}
function nearestPort(p, maxNm) {
  let best = null, bd = maxNm;
  for (const port of PORTS) {
    const d = dist([p.lon, p.lat], [port.lon, port.lat]);
    if (d <= bd) { bd = d; best = port; }
  }
  return best && clean(best);
}
module.exports = { route, ports, gateList, defaultClosed, dist, parseDestination, nearestPort };
