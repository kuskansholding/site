// RotaDalga - yerel sunucu. Bagimlilik yok, Node 22+ yeterli.
const http = require('http'), fs = require('fs'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const motor = require('./rota-motoru');
const { voyage } = require('./yolculuk');
const PORT = +process.env.PORT || 3000;
const AIS_URL = process.env.AIS_URL || 'wss://ais.openwaters.io/v0/stream';
const KEY_FILE = path.join(__dirname, 'anahtar.txt');
const DB_FILE = path.join(__dirname, 'gemi-katalog.sqlite');
// Internette yayin modu: SITE_SIFRE tanimliysa sifre sorar ve disariya acilir
const PASS = process.env.SITE_SIFRE || '';
const PUBLIC = !!(PASS || process.env.RENDER);
if (PUBLIC && PASS.length < 8) { console.error('SITE_SIFRE en az 8 karakter olmalı'); process.exit(1); }
const digest = (s) => require('crypto').createHash('sha256').update(s).digest();
const fails = [];
function allowed(req) {
  const given = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
  const pass = given.slice(given.indexOf(':') + 1);
  const now = Date.now();
  while (fails.length && now - fails[0] > 600000) fails.shift();
  if (fails.length >= 50) return false; // sifre deneme saldirisina karsi 10 dk bekleme
  if (pass && require('crypto').timingSafeEqual(digest(pass), digest(PASS))) return true;
  if (pass) fails.push(now);
  return false;
}
const STALE_MS = 20 * 60 * 1000, MAX_SHIPS = 4000;

// Open-Meteo Marine proxy onbellek ve 429 korumasi
const MARINE_TTL_MS = 30 * 60 * 1000;
const MARINE_BACKOFF_MS = 5 * 60 * 1000;
const marineCache = new Map();
const marineInflight = new Map();
let marineBackoffUntil = 0;

function snapCoordList(raw) {
  return String(raw || '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && Math.abs(n) <= 180)
    .slice(0, 30)
    .map((n) => (Math.round(n * 4) / 4).toFixed(2));
}

async function fetchMarineCached(lats, lons, hourly) {
  const key = `${lats.join(',')}|${lons.join(',')}|${hourly}`;
  const now = Date.now();
  const hit = marineCache.get(key);
  if (hit && now - hit.ts < MARINE_TTL_MS) return { status: 200, data: hit.data, cached: true };

  if (now < marineBackoffUntil) {
    if (hit) return { status: 200, data: hit.data, cached: true, stale: true };
    return { status: 429, error: 'Hava servisi istek sınırı doldu, biraz bekle.', retryAfterSec: Math.ceil((marineBackoffUntil - now) / 1000) };
  }

  if (marineInflight.has(key)) return marineInflight.get(key);

  const task = (async () => {
    try {
      const qs = new URLSearchParams({
        latitude: lats.join(','),
        longitude: lons.join(','),
        hourly,
        timezone: 'UTC',
      });
      const r = await fetch(`https://marine-api.open-meteo.com/v1/marine?${qs}`, { signal: AbortSignal.timeout(15000) });
      if (r.status === 429) {
        marineBackoffUntil = Date.now() + MARINE_BACKOFF_MS;
        if (hit) return { status: 200, data: hit.data, cached: true, stale: true };
        return { status: 429, error: 'Hava servisi istek sınırı doldu, biraz bekle.', retryAfterSec: Math.ceil(MARINE_BACKOFF_MS / 1000) };
      }
      if (!r.ok) {
        if (hit) return { status: 200, data: hit.data, cached: true, stale: true };
        return { status: r.status, error: `Marine API hatası (${r.status})` };
      }
      const data = await r.json();
      marineCache.set(key, { ts: Date.now(), data });
      if (marineCache.size > 300) marineCache.delete(marineCache.keys().next().value);
      return { status: 200, data, cached: false };
    } catch {
      if (hit) return { status: 200, data: hit.data, cached: true, stale: true };
      return { status: 502, error: 'Marine API erişilemiyor.' };
    } finally {
      marineInflight.delete(key);
    }
  })();

  marineInflight.set(key, task);
  return task;
}

const normSearch = (s) => String(s || '')
  .replace(/İ/g, 'i').replace(/I/g, 'i').replace(/ı/g, 'i')
  .replace(/Ğ/g, 'g').replace(/ğ/g, 'g')
  .replace(/Ü/g, 'u').replace(/ü/g, 'u')
  .replace(/Ş/g, 's').replace(/ş/g, 's')
  .replace(/Ö/g, 'o').replace(/ö/g, 'o')
  .replace(/Ç/g, 'c').replace(/ç/g, 'c')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/\s+/g, ' ').trim();

// Kalici gemi katalogu (SQLite)
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 10000;
  CREATE TABLE IF NOT EXISTS vessel_catalog (
    mmsi INTEGER PRIMARY KEY,
    imo INTEGER,
    call_sign TEXT,
    name TEXT,
    name_norm TEXT,
    type INTEGER,
    length INTEGER,
    beam INTEGER,
    draught REAL,
    dest TEXT,
    eta TEXT,
    lat REAL,
    lon REAL,
    seen INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_vessel_name_norm ON vessel_catalog(name_norm);
  CREATE INDEX IF NOT EXISTS idx_vessel_imo ON vessel_catalog(imo);
  CREATE INDEX IF NOT EXISTS idx_vessel_call_sign ON vessel_catalog(call_sign);
`);
const stmtUpsert = db.prepare(`
  INSERT INTO vessel_catalog (
    mmsi, imo, call_sign, name, name_norm, type, length, beam, draught, dest, eta, lat, lon, seen
  ) VALUES (
    @mmsi, @imo, @call_sign, @name, @name_norm, @type, @length, @beam, @draught, @dest, @eta, @lat, @lon, @seen
  )
  ON CONFLICT(mmsi) DO UPDATE SET
    imo = COALESCE(excluded.imo, vessel_catalog.imo),
    call_sign = COALESCE(excluded.call_sign, vessel_catalog.call_sign),
    name = CASE WHEN excluded.name != '' THEN excluded.name ELSE vessel_catalog.name END,
    name_norm = CASE WHEN excluded.name_norm != '' THEN excluded.name_norm ELSE vessel_catalog.name_norm END,
    type = COALESCE(excluded.type, vessel_catalog.type),
    length = COALESCE(excluded.length, vessel_catalog.length),
    beam = COALESCE(excluded.beam, vessel_catalog.beam),
    draught = COALESCE(excluded.draught, vessel_catalog.draught),
    lat = COALESCE(excluded.lat, vessel_catalog.lat),
    lon = COALESCE(excluded.lon, vessel_catalog.lon),
    seen = MAX(COALESCE(excluded.seen, 0), COALESCE(vessel_catalog.seen, 0))
`);
const stmtFindCatalog = db.prepare(`
  SELECT mmsi, imo, call_sign AS call, name, type, length, beam, draught, dest, eta, lat, lon, seen
  FROM vessel_catalog
  WHERE (@exact_num IS NOT NULL AND (mmsi = @exact_num OR imo = @exact_num))
     OR (@exact_call != '' AND UPPER(call_sign) = @exact_call)
     OR (@like_q != '' AND name_norm LIKE @like_q)
  ORDER BY
    CASE
      WHEN @exact_num IS NOT NULL AND (mmsi = @exact_num OR imo = @exact_num) THEN 0
      WHEN @exact_call != '' AND UPPER(call_sign) = @exact_call THEN 0
      WHEN name_norm = @exact_q THEN 1
      WHEN name_norm LIKE @prefix_q THEN 2
      ELSE 3
    END,
    seen DESC,
    LENGTH(name) ASC
  LIMIT @limit
`);

async function fetchSingleShip(mmsiStr) {
  const mmsi = String(mmsiStr || '').replace(/\D/g, '');
  if (!/^\d{5,9}$/.test(mmsi)) return null;
  const headers = { 'User-Agent': 'RotaDalga/2.0' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  try {
    const r = await fetch(`${REST_URL}/${mmsi.padStart(9, '0')}`, { headers, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const f = await r.json();
    const p = f.properties || {}, c = f.geometry?.coordinates;
    const id = Number(p.mmsi ?? f.id ?? mmsi);
    const old = ships.get(id) || { mmsi: id };
    const seen = typeof p.seen === 'number'
      ? (p.seen > 1e12 ? p.seen : p.seen * 1000)
      : Date.parse(p.last_seen || p.seen || '') || Date.now();
    const next = {
      ...old,
      mmsi: id,
      imo: p.imo ? Number(p.imo) : old.imo,
      call: (p.callsign || p.call_sign || old.call || '').trim() || undefined,
      name: (p.name || old.name || '').trim(),
      flag: (p.flag || old.flag || '').trim() || undefined,
      type: typeof p.type === 'number' ? p.type : old.type,
      length: p.length ?? old.length,
      beam: p.beam ?? old.beam,
      draught: p.draught ?? old.draught,
      dest: String(p.destination || old.dest || '').replace(/@+/g, '').trim() || undefined,
      eta: p.eta || old.eta || undefined,
      sog: p.sog != null && p.sog < 102.3 ? p.sog : old.sog,
      cog: p.cog != null && p.cog < 360 ? p.cog : old.cog,
      hdg: p.heading != null && p.heading < 360 ? p.heading : old.hdg,
      nav: p.nav_status ?? old.nav,
      lon: Array.isArray(c) ? c[0] : old.lon,
      lat: Array.isArray(c) ? c[1] : old.lat,
      seen,
      t: Date.now(),
    };
    if (next.lat != null && next.lon != null) ships.set(id, next);
    saveCatalog(next);
    return { ...next, source: 'live', age: Math.round((Date.now() - seen) / 1000) };
  } catch {
    return null;
  }
}

function saveCatalog(s) {
  if (!s?.mmsi) return;
  const cleanName = (s.name || '').trim();
  try {
    stmtUpsert.run({
      mmsi: Number(s.mmsi),
      imo: s.imo ? Number(s.imo) : null,
      call_sign: s.call || null,
      name: cleanName,
      name_norm: normSearch(cleanName),
      type: typeof s.type === 'number' ? s.type : null,
      length: s.length ?? null,
      beam: s.beam ?? null,
      draught: s.draught ?? null,
      dest: s.dest || null,
      eta: s.eta || null,
      lat: typeof s.lat === 'number' ? s.lat : null,
      lon: typeof s.lon === 'number' ? s.lon : null,
      seen: s.seen || s.t || Date.now(),
    });
  } catch { /* katalog yazim hatasi akisi bozmasin */ }
}

const readline = require('readline');

function parseCsvLine(line) {
  const out = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const toCsvNum = (v) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const pickCsvCol = (headers, candidates) => {
  const lower = headers.map((h) => h.toLowerCase().trim());
  for (const c of candidates) {
    const i = lower.indexOf(c);
    if (i !== -1) return i;
  }
  return -1;
};

// Sunucu baslarken katalog eksikse (<50.000) vessels.csv'yi ayni DB baglantisiyla (kilitsiz) yukle
async function ensureCatalogSeeded() {
  try {
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM vessel_catalog').get()?.n || 0;
    const csvPath = path.join(__dirname, 'vessels.csv');
    if (cnt >= 50000 || !fs.existsSync(csvPath)) {
      console.log(`Katalog hazir: ${cnt} gemi.`);
      return;
    }
    console.log(`Katalogda ${cnt} gemi var, vessels.csv yukleniyor...`);
    const rl = readline.createInterface({ input: fs.createReadStream(csvPath, { encoding: 'utf8' }), crlfDelay: Infinity });
    let headers = null, idx = null, batch = [], imported = 0;
    const flush = () => {
      if (!batch.length) return;
      db.exec('BEGIN');
      try {
        for (const row of batch) stmtUpsert.run(row);
        db.exec('COMMIT');
        imported += batch.length;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      batch = [];
    };
    for await (const line of rl) {
      if (!line.trim()) continue;
      const cols = parseCsvLine(line);
      if (!headers) {
        headers = cols;
        idx = {
          mmsi: pickCsvCol(headers, ['mmsi', 'ship_mmsi', 'vessel_mmsi']),
          imo: pickCsvCol(headers, ['imo', 'ship_imo', 'vessel_imo']),
          call: pickCsvCol(headers, ['call_sign', 'callsign', 'call']),
          name: pickCsvCol(headers, ['name', 'ship_name', 'vessel_name', 'shipname']),
          type: pickCsvCol(headers, ['ais_vessel_type_code', 'type', 'ship_type', 'vessel_type', 'ais_type']),
          length: pickCsvCol(headers, ['length', 'length_m', 'loa']),
          beam: pickCsvCol(headers, ['beam', 'beam_m', 'width', 'breadth']),
          draught: pickCsvCol(headers, ['ship_draught', 'draught', 'draft']),
          lat: pickCsvCol(headers, ['lat', 'latitude']),
          lon: pickCsvCol(headers, ['lon', 'lng', 'longitude']),
        };
        continue;
      }
      const mmsiRaw = idx.mmsi >= 0 ? toCsvNum(cols[idx.mmsi]) : null;
      const mmsi = mmsiRaw && mmsiRaw >= 100000 && mmsiRaw <= 999999999 ? Math.trunc(mmsiRaw) : null;
      if (!mmsi) continue;
      const imoRaw = idx.imo >= 0 ? toCsvNum(cols[idx.imo]) : null;
      const name = idx.name >= 0 ? String(cols[idx.name] || '').trim() : '';
      const lat = idx.lat >= 0 ? toCsvNum(cols[idx.lat]) : null;
      const lon = idx.lon >= 0 ? toCsvNum(cols[idx.lon]) : null;
      const typeNum = idx.type >= 0 ? toCsvNum(cols[idx.type]) : null;
      batch.push({
        mmsi,
        imo: imoRaw ? Math.trunc(imoRaw) : null,
        call_sign: idx.call >= 0 ? (cols[idx.call] || '').trim() || null : null,
        name,
        name_norm: normSearch(name),
        type: typeNum != null ? Math.trunc(typeNum) : null,
        length: idx.length >= 0 ? toCsvNum(cols[idx.length]) : null,
        beam: idx.beam >= 0 ? toCsvNum(cols[idx.beam]) : null,
        draught: idx.draught >= 0 ? toCsvNum(cols[idx.draught]) : null,
        dest: null,
        eta: null,
        lat: lat != null && Math.abs(lat) <= 90 ? lat : null,
        lon: lon != null && Math.abs(lon) <= 180 ? lon : null,
        seen: 0,
      });
      if (batch.length >= 2000) { flush(); await new Promise((r) => setImmediate(r)); }
    }
    flush();
    const after = db.prepare('SELECT COUNT(*) AS n FROM vessel_catalog').get()?.n || 0;
    console.log(`Katalog tamamlandi: ${after} gemi (eklenen satir: ${imported}).`);
  } catch (e) { console.error('Katalog yukleme hatasi:', e.message); }
}

// Ucretsiz ve anahtarsiz Digitraffic Finland acik AIS kaynagi (metadata + canli konum)
async function syncDigitraffic() {
  const headers = { 'Digitraffic-User': 'RotaDalga/2.0' };
  try {
    const [metaRes, locRes] = await Promise.all([
      fetch('https://meri.digitraffic.fi/api/ais/v1/vessels', { headers, signal: AbortSignal.timeout(15000) }),
      fetch('https://meri.digitraffic.fi/api/ais/v1/locations', { headers, signal: AbortSignal.timeout(15000) }),
    ]);
    if (!metaRes.ok) return;
    const metaList = await metaRes.json();
    const locMap = new Map();
    if (locRes.ok) {
      const locJson = await locRes.json();
      for (const f of locJson.features || []) {
        const c = f.geometry?.coordinates, p = f.properties || {};
        if (f.mmsi && c) locMap.set(Number(f.mmsi), { lon: c[0], lat: c[1], sog: p.sog, cog: p.cog, hdg: p.heading < 360 ? p.heading : null, nav: p.navStat, seen: p.timestampExternal || Date.now() });
      }
    }
    let added = 0;
    db.exec('BEGIN');
    try {
      for (const v of Array.isArray(metaList) ? metaList : []) {
        const mmsi = Number(v.mmsi);
        if (!mmsi) continue;
        const loc = locMap.get(mmsi);
        const length = (v.referencePointA || 0) + (v.referencePointB || 0) || null;
        const beam = (v.referencePointC || 0) + (v.referencePointD || 0) || null;
        const rec = {
          mmsi,
          imo: v.imo ? Number(v.imo) : null,
          call: v.callSign || null,
          name: (v.name || '').trim(),
          type: typeof v.shipType === 'number' ? v.shipType : null,
          length,
          beam,
          draught: v.draught ? v.draught / 10 : null,
          dest: (v.destination || '').trim() || null,
          eta: null,
          lat: loc?.lat ?? null,
          lon: loc?.lon ?? null,
          seen: loc?.seen || v.timestamp || Date.now(),
        };
        saveCatalog(rec);
        if (loc) {
          const old = ships.get(mmsi) || { mmsi };
          if (!old.seen || old.seen < rec.seen) {
            ships.set(mmsi, { ...old, ...rec, sog: loc.sog, cog: loc.cog, hdg: loc.hdg, nav: loc.nav, t: Date.now() });
          }
        }
        added++;
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    console.log(`Digitraffic senkron tamam: ${added} gemi kataloğa işlendi.`);
  } catch (e) { console.warn('Digitraffic senkron atlandi:', e.message); }
}

ensureCatalogSeeded().then(() => {
  syncDigitraffic();
  setInterval(syncDigitraffic, 15 * 60 * 1000);
});

let apiKey = process.env.AIS_KEY || (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim() : '');
const ships = new Map();
const REST_URL = process.env.AIS_REST || 'https://ais.openwaters.io/v1/vessels';
const snaps = new Map();
let lastSub = 0;

// Anlik liste: yeni bolgeye gidince gemilerin sinyalini beklemeden gosterir
async function snapshot() {
  const key = JSON.stringify(bbox), now = Date.now();
  if (!apiKey || !bbox || now - (snaps.get(key) || 0) < 45000) return;
  snaps.set(key, now);
  if (snaps.size > 50) snaps.delete(snaps.keys().next().value);
  try {
    const q = [bbox[0][0], bbox[0][1], bbox[1][0], bbox[1][1]].map((v) => v.toFixed(3)).join(',');
    const r = await fetch(`${REST_URL}?bbox=${q}`, { headers: { Authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) { aisError = r.status === 401 || r.status === 403 ? 'anahtar kabul edilmedi' : 'liste alınamadı (' + r.status + ')'; return; }
    aisError = '';
    for (const f of (await r.json()).features || []) {
      const p = f.properties || {}, c = f.geometry?.coordinates, mmsi = +(p.mmsi ?? f.id);
      if (!mmsi || !c || /aton|base|sar/i.test(p.kind || '')) continue;
      const old = ships.get(mmsi) || { mmsi };
      const seen = typeof p.seen === 'number' ? (p.seen > 1e12 ? p.seen : p.seen * 1000) : Date.parse(p.seen) || Date.now();
      if (old.seen && old.seen > seen) { old.t = Date.now(); saveCatalog(old); continue; }
      const next = { ...old, lon: c[0], lat: c[1], t: Date.now(), seen, name: (p.name || old.name || '').trim(),
        type: typeof p.type === 'number' ? p.type : old.type, sog: p.sog < 102.3 ? p.sog : null, cog: p.cog < 360 ? p.cog : null,
        hdg: p.heading < 360 ? p.heading : null, nav: p.nav_status ?? old.nav };
      ships.set(mmsi, next);
      saveCatalog(next);
    }
  } catch { aisError = 'anlık gemi listesine ulaşılamadı'; }
}
let ws = null, bbox = null, subTimer = null, retry = 2000, aisError = '', lastMsg = 0;

function subscribe() {
  if (!ws || ws.readyState !== 1 || !bbox) return;
  ws.send(JSON.stringify({ APIKey: apiKey, BoundingBoxes: [bbox], FilterMessageTypes: [
    'PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'ShipStaticData'] }));
}
function connect() {
  if (!apiKey || !bbox || ws) return;
  const sock = new WebSocket(AIS_URL);
  ws = sock; sock.binaryType = 'arraybuffer';
  sock.onopen = () => { aisError = ''; subscribe(); };
  sock.onmessage = (e) => {
    try {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8'));
      if (m.error) { aisError = String(m.error); return; }
      lastMsg = Date.now(); retry = 2000; handle(m);
    } catch { /* bozuk mesaji atla */ }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null; setTimeout(connect, retry); retry = Math.min(retry * 2, 60000);
  };
  sock.onerror = () => { aisError = 'AIS servisine bağlanılamadı'; };
}
function handle(m) {
  const meta = m.MetaData || {}, body = (m.Message || {})[m.MessageType];
  if (!meta.MMSI || !body) return;
  const s = ships.get(meta.MMSI) || { mmsi: meta.MMSI };
  const name = (meta.ShipName || body.Name || '').trim();
  if (name) s.name = name;
  if (m.MessageType === 'ShipStaticData') {
    const d = body.Dimension || {}, eta = body.Eta || {};
    s.dest = (body.Destination || '').trim();
    s.type = body.Type;
    s.imo = body.ImoNumber || undefined;
    s.call = (body.CallSign || '').trim() || undefined;
    s.beam = (d.C || 0) + (d.D || 0) || undefined;
    s.length = (d.A || 0) + (d.B || 0) || undefined;
    s.draught = body.MaximumStaticDraught || undefined;
    if (eta.Month && eta.Day) {
      const p = (n) => String(n).padStart(2, '0');
      s.eta = `${p(eta.Day)}.${p(eta.Month)} ${eta.Hour < 24 ? p(eta.Hour) : '--'}:${eta.Minute < 60 ? p(eta.Minute) : '--'} UTC`;
    }
  } else {
    const lat = body.Latitude ?? meta.latitude, lon = body.Longitude ?? meta.longitude;
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return;
    s.lat = lat; s.lon = lon; s.t = s.seen = Date.now();
    s.sog = body.Sog < 102.3 ? body.Sog : null;
    s.cog = body.Cog < 360 ? body.Cog : null;
    s.nav = body.NavigationalStatus;
    s.hdg = body.TrueHeading < 360 ? body.TrueHeading : null;
  }
  ships.delete(s.mmsi); ships.set(s.mmsi, s);
  saveCatalog(s);
  if (ships.size > MAX_SHIPS * 2) ships.delete(ships.keys().next().value);
}
function setView(s, w, n, e) {
  const next = [[Math.max(-90, s), Math.max(-180, w)], [Math.min(90, n), Math.min(180, e)]];
  if (JSON.stringify(next) === JSON.stringify(bbox)) return;
  bbox = next;
  clearTimeout(subTimer);
  // iki kisi farkli yere bakarsa abonelik surekli degismesin
  const wait = Math.max(1500, lastSub + 10000 - Date.now());
  subTimer = setTimeout(() => { lastSub = Date.now(); if (ws) subscribe(); else connect(); }, wait);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const host = req.headers.host || '';
  if (!PUBLIC && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) { res.writeHead(403); return res.end(); }
  if (PUBLIC && !allowed(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="RotaDalga", charset="UTF-8"' });
    return res.end('Sifre gerekli');
  }
  const url = new URL(req.url, 'http://' + host);
  if (url.pathname === '/api/ports') return json(res, 200, { ports: motor.ports((url.searchParams.get('q') || '').slice(0, 60)) });
  if (url.pathname === '/api/gates') return json(res, 200, { gates: motor.gateList() });
  if (url.pathname === '/api/marine') {
    const lats = snapCoordList(url.searchParams.get('latitude'));
    const lons = snapCoordList(url.searchParams.get('longitude'));
    const hourly = (url.searchParams.get('hourly') || 'wave_height').replace(/[^a-z_,]/g, '').slice(0, 80) || 'wave_height';
    if (!lats.length || lats.length !== lons.length) return json(res, 400, { error: 'Geçersiz koordinat.' });
    fetchMarineCached(lats, lons, hourly)
      .then((out) => {
        if (out.status !== 200) return json(res, out.status, { error: out.error, retryAfterSec: out.retryAfterSec });
        return json(res, 200, out.data);
      })
      .catch(() => json(res, 502, { error: 'Marine API erişilemiyor.' }));
    return;
  }
  if (url.pathname === '/api/route') {
    const stops = (url.searchParams.get('pts') || '').split(';').map((x) => { const [lat, lon] = x.split(',').map(Number); return { lat, lon }; });
    if (stops.length < 2 || stops.length > 12 || !stops.every((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 1000)) return json(res, 400, { error: 'Geçersiz nokta.' });
    const closed = url.searchParams.has('kapali') ? url.searchParams.get('kapali').split(',') : undefined;
    return json(res, 200, motor.route(stops, closed, url.searchParams.get('eca') || 'izin'));
  }
  if (url.pathname === '/api/voyage') {
    const q = url.searchParams, mmsi = q.get('mmsi') || '', here = { lat: +q.get('lat'), lon: +q.get('lon') };
    if (!/^\d{9}$/.test(mmsi) || !(Math.abs(here.lat) <= 90 && Math.abs(here.lon) <= 180)) return json(res, 400, { error: 'gemi' });
    voyage(REST_URL, apiKey, mmsi, here, (q.get('dest') || '').slice(0, 40))
      .then((v) => json(res, 200, v))
      .catch((e) => { console.error('yolculuk:', e.message); json(res, 500, { error: 'Yolculuk bilgisi alınamadı.' }); });
    return;
  }
  if (url.pathname === '/api/ships') {
    const q = ['s', 'w', 'n', 'e'].map((k) => parseFloat(url.searchParams.get(k)));
    if (q.some(Number.isNaN)) return json(res, 400, { error: 'bbox' });
    const [s, w, n, e] = q;
    setView(s, w, n, e);
    snapshot();
    const now = Date.now(), out = [];
    for (const [id, v] of ships) {
      if (v.t && now - v.t > STALE_MS) { ships.delete(id); continue; }
      if (v.t && v.lat >= s && v.lat <= n && v.lon >= w && v.lon <= e) out.push({ ...v, age: Math.round((now - (v.seen || v.t)) / 1000) });
    }
    return json(res, 200, { hasKey: !!apiKey, public: PUBLIC, connected: !!ws && ws.readyState === 1, error: aisError,
      silent: lastMsg ? Math.round((now - lastMsg) / 1000) : null, ships: out.slice(-MAX_SHIPS) });
  }
  if (url.pathname === '/api/ship') {
    const mmsi = String(url.searchParams.get('mmsi') || '').replace(/\D/g, '');
    if (!/^\d{5,9}$/.test(mmsi)) return json(res, 400, { error: 'Geçersiz MMSI' });
    fetchSingleShip(mmsi)
      .then((ship) => json(res, 200, { ship }))
      .catch(() => json(res, 200, { ship: null }));
    return;
  }
  if (url.pathname === '/api/find') {
    const raw = (url.searchParams.get('q') || '').trim();
    const q = normSearch(raw);
    const upperCall = /^[A-Za-z0-9]{3,8}$/.test(raw) ? raw.toUpperCase() : '';
    const exactNum = /^\d{5,9}$/.test(raw) ? Number(raw) : null;
    const now = Date.now();
    const rankLive = (v) => {
      if (exactNum && (Number(v.mmsi) === exactNum || Number(v.imo) === exactNum)) return 0;
      if (upperCall && String(v.call || '').toUpperCase() === upperCall) return 0;
      const n = normSearch(v.name);
      if (n === q) return 1;
      if (n.startsWith(q)) return 2;
      return 3;
    };
    const liveHit = q ? [...ships.values()]
      .filter((v) => v.t && (
        (exactNum && (Number(v.mmsi) === exactNum || Number(v.imo) === exactNum)) ||
        (upperCall && String(v.call || '').toUpperCase() === upperCall) ||
        normSearch(v.name).includes(q)
      ))
      .sort((a, b) => rankLive(a) - rankLive(b) || (b.seen || 0) - (a.seen || 0))
      .slice(0, 10) : [];
    const seenMmsi = new Set(liveHit.map((v) => Number(v.mmsi)));
    const need = Math.max(0, 10 - liveHit.length);
    const catHit = q && need ? stmtFindCatalog.all({
      exact_num: exactNum,
      exact_call: upperCall,
      exact_q: q,
      prefix_q: q ? `${q}%` : '',
      like_q: q ? `%${q}%` : '',
      limit: need + liveHit.length,
    }).filter((r) => !seenMmsi.has(Number(r.mmsi))).slice(0, need) : [];
    const merged = [
      ...liveHit.map((v) => ({ ...v, source: 'live', age: Math.round((now - (v.seen || v.t)) / 1000) })),
      ...catHit.map((r) => ({ ...r, source: 'catalog', age: r.seen ? Math.round((now - r.seen) / 1000) : null })),
    ];
    // 9 haneli MMSI yazildiysa ve katalogda/canlida yoksa aninda Open Waters'tan cek
    if (/^\d{9}$/.test(raw) && !merged.some((x) => Number(x.mmsi) === Number(raw))) {
      fetchSingleShip(raw)
        .then((ship) => json(res, 200, { ships: ship ? [ship, ...merged] : merged }))
        .catch(() => json(res, 200, { ships: merged }));
      return;
    }
    return json(res, 200, { ships: merged });
  }
  if (!PUBLIC && url.pathname === '/api/key' && req.method === 'POST') {
    if (!(req.headers['content-type'] || '').startsWith('application/json') ||
        (req.headers.origin && req.headers.origin !== 'http://' + host)) return json(res, 403, {});
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1000) req.destroy(); });
    req.on('end', () => {
      try {
        apiKey = String(JSON.parse(data).key || '').trim();
        fs.writeFileSync(KEY_FILE, apiKey);
        aisError = ''; if (ws) { const old = ws; ws = null; old.close(); } connect();
        json(res, 200, { ok: true });
      } catch { json(res, 400, {}); }
    });
    return;
  }
  const files = { '/': 'index.html', '/app.js': 'app.js', '/geo.js': 'geo.js', '/weather.js': 'weather.js', '/tss.js': 'tss.js', '/rota.js': 'rota.js', '/iz.js': 'iz.js', '/style.css': 'style.css' };
  const f = files[url.pathname];
  if (!f) { res.writeHead(404); return res.end('yok'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] });
  fs.createReadStream(path.join(__dirname, 'public', f)).pipe(res);
}).listen(PORT, PUBLIC ? '0.0.0.0' : '127.0.0.1', () => console.log(`RotaDalga hazır: http://localhost:${PORT}`));
