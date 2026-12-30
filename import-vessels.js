const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = path.join(__dirname, 'gemi-katalog.sqlite');
const csvArg = process.argv[2] || 'vessels.csv';
const CSV_FILE = path.isAbsolute(csvArg) ? csvArg : path.join(__dirname, csvArg);

if (!fs.existsSync(CSV_FILE)) {
  console.error('CSV bulunamadi:', CSV_FILE);
  process.exit(1);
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

const toNum = (v) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const pickCol = (headers, candidates) => {
  const lower = headers.map((h) => h.toLowerCase().trim());
  for (const c of candidates) {
    const idx = lower.indexOf(c);
    if (idx !== -1) return idx;
  }
  return -1;
};

const db = new DatabaseSync(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS vessel_catalog (
    mmsi INTEGER PRIMARY KEY, imo INTEGER, call_sign TEXT, name TEXT, name_norm TEXT,
    type INTEGER, length INTEGER, beam INTEGER, draught REAL, dest TEXT, eta TEXT,
    lat REAL, lon REAL, seen INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_vessel_name_norm ON vessel_catalog(name_norm);
  CREATE INDEX IF NOT EXISTS idx_vessel_imo ON vessel_catalog(imo);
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

(async () => {
  const rl = readline.createInterface({
    input: fs.createReadStream(CSV_FILE, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let headers = null, idx = null, total = 0, imported = 0, skipped = 0, batch = [];
  const flush = () => {
    if (!batch.length) return;
    db.exec('BEGIN');
    try {
      for (const row of batch) stmtUpsert.run(row);
      db.exec('COMMIT');
      imported += batch.length;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    batch = [];
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    const cols = parseCsvLine(line);
    if (!headers) {
      headers = cols;
      idx = {
        mmsi: pickCol(headers, ['mmsi', 'ship_mmsi', 'vessel_mmsi']),
        imo: pickCol(headers, ['imo', 'ship_imo', 'vessel_imo']),
        call: pickCol(headers, ['call_sign', 'callsign', 'call']),
        name: pickCol(headers, ['name', 'ship_name', 'vessel_name', 'shipname']),
        type: pickCol(headers, ['ais_vessel_type_code', 'type', 'ship_type', 'vessel_type', 'ais_type']),
        length: pickCol(headers, ['length', 'length_m', 'loa']),
        beam: pickCol(headers, ['beam', 'beam_m', 'width', 'breadth']),
        draught: pickCol(headers, ['ship_draught', 'draught', 'draft']),
        lat: pickCol(headers, ['lat', 'latitude']),
        lon: pickCol(headers, ['lon', 'lng', 'longitude']),
      };
      continue;
    }
    total++;
    const mmsiRaw = idx.mmsi >= 0 ? toNum(cols[idx.mmsi]) : null;
    const mmsi = mmsiRaw && mmsiRaw >= 100000 && mmsiRaw <= 999999999 ? Math.trunc(mmsiRaw) : null;
    if (!mmsi) { skipped++; continue; }

    const imoRaw = idx.imo >= 0 ? toNum(cols[idx.imo]) : null;
    const name = idx.name >= 0 ? String(cols[idx.name] || '').trim() : '';
    const lat = idx.lat >= 0 ? toNum(cols[idx.lat]) : null;
    const lon = idx.lon >= 0 ? toNum(cols[idx.lon]) : null;
    const typeNum = idx.type >= 0 ? toNum(cols[idx.type]) : null;

    batch.push({
      mmsi,
      imo: imoRaw ? Math.trunc(imoRaw) : null,
      call_sign: idx.call >= 0 ? (cols[idx.call] || '').trim() || null : null,
      name,
      name_norm: normSearch(name),
      type: typeNum != null ? Math.trunc(typeNum) : null,
      length: idx.length >= 0 ? toNum(cols[idx.length]) : null,
      beam: idx.beam >= 0 ? toNum(cols[idx.beam]) : null,
      draught: idx.draught >= 0 ? toNum(cols[idx.draught]) : null,
      dest: null,
      eta: null,
      lat: lat != null && Math.abs(lat) <= 90 ? lat : null,
      lon: lon != null && Math.abs(lon) <= 180 ? lon : null,
      seen: 0,
    });
    if (batch.length >= 2000) flush();
  }
  flush();
  console.log(`Bitti. Toplam: ${total}, Aktarilan: ${imported}, Atlanan: ${skipped}`);
})();
