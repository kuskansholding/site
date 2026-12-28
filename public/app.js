const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const COLORS = { ok: '#2fbf5b', mid: '#f0a500', bad: '#e5383b', none: '#6c757d' };
const LABELS = { ok: 'UYGUN', mid: 'SINIRA YAKIN', bad: 'SINIR ÜSTÜ', none: 'VERİ YOK' };
const HOUR = 3600000;

let map, windyStore, seamarks, tss, shipLayer, routeLayer, wxLayer, trackLayer;

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)) || []; } catch { return []; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* kayit yoksa devam */ } },
};
let flashTimer;
function flash(t) { $('hint').textContent = t; $('hint').hidden = false; clearTimeout(flashTimer); flashTimer = setTimeout(() => ($('hint').hidden = true), 4000); }

/* ---------- Panel ---------- */
let tab = null, drawing = false;
function setDrawing(v) {
  drawing = v;
  $('draw').textContent = v ? 'Çizimi bitir' : 'Çizime devam et';
  $('draw').classList.toggle('primary', v);$('windy').classList.toggle('drawing', v);
}
function openPanel(name) {
  tab = name;
  $('panel').hidden = !name;
  document.querySelectorAll('#panel section').forEach((x) => (x.hidden = x.id !== 'p-' + name));
  document.querySelectorAll('header [data-panel]').forEach((b) => b.classList.toggle('on', b.dataset.panel === name));
  setDrawing(name === 'route');
}
document.querySelectorAll('header [data-panel]').forEach((b) => (b.onclick = () => openPanel(tab === b.dataset.panel ? null : b.dataset.panel)));
$('close').onclick = () => { openPanel(null); trackLayer?.clearLayers(); };

/* ---------- Gemiler ---------- */
const TYPES = [['cargo', 'Kargo', '#3a8f4d'], ['tanker', 'Tanker', '#c0392b'], ['pax', 'Yolcu', '#2471c4'], ['fish', 'Balıkçı', '#d68910'], ['other', 'Diğer / bilinmiyor', '#5d6d7e']];
const typeOf = (t) => TYPES[t >= 70 && t < 80 ? 0 : t >= 80 && t < 90 ? 1 : t >= 60 && t < 70 ? 2 : t === 30 ? 3 : 4];
const NAV = { 0: 'Seyirde (makine)', 1: 'Demirde', 2: 'Kumanda altında değil', 3: 'Manevrası kısıtlı', 5: 'Bağlı', 6: 'Karaya oturmuş', 7: 'Balık avında', 8: 'Seyirde (yelken)' };
const hidden = new Set(), markers = new Map(), tracks = new Map(), photoCache = new Map();
let ships = [], selected = null, photoRun = 0;

const destOf = (s) => {
  const raw = s?.dest ?? s?.destination ?? s?.dest_name ?? '';
  const clean = String(raw).replace(/@+/g, '').trim();
  return clean || null;
};
const etaOf = (s) => {
  const raw = s?.eta ?? s?.eta_utc ?? '';
  const clean = String(raw).trim();
  return clean || null;
};
const shipLookupId = (s) => encodeURIComponent(String(s?.imo || s?.mmsi || ''));

async function fetchShipPhoto(s) {
  const key = String(s?.imo || s?.name || s?.mmsi || '').trim();
  if (!key) return null;
  if (photoCache.has(key)) return photoCache.get(key);

  const queries = [
    s?.imo ? `IMO ${s.imo}` : null,
    s?.name ? `${s.name} ship` : null,
  ].filter(Boolean);

  for (const q of queries) {
    try {
      const url = `https://commons.wikimedia.org/w/api.php?action=query&origin=*&format=json&generator=search&gsrnamespace=6&gsrlimit=1&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url&iiurlwidth=420`;
      const res = await fetch(url);
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});
      const thumb = pages[0]?.imageinfo?.[0]?.thumburl || pages[0]?.imageinfo?.[0]?.url || null;
      if (thumb) {
        photoCache.set(key, thumb);
        return thumb;
      }
    } catch { /* foto bulunamazsa devam */ }
  }
  photoCache.set(key, null);
  return null;
}

const shipIcon = (s) => L.divIcon({ className: 'ship', iconSize: [20, 20], html:
  `<svg width="20" height="20" viewBox="-10 -10 20 20" style="transform:rotate(${Number(s.hdg ?? s.cog ?? 0)}deg)">` +
  `<path d="M0-9 5 8 0 5-5 8Z" fill="${typeOf(s.type)[2]}" stroke="#fff"/></svg>` });
let shift = 0;
function drawShips() {
  if (!shipLayer) return;
  const seen = new Set();
  for (const s of ships) {
    if (hidden.has(typeOf(s.type)[0])) continue;
    seen.add(s.mmsi);
    let m = markers.get(s.mmsi);
    const ll = [s.lat, s.lon - shift];
    if (!m) {
      m = L.marker(ll, { icon: shipIcon(s) }).bindTooltip('').on('click', () => select(m.ship)).addTo(shipLayer);
      markers.set(s.mmsi, m);
    } else m.setLatLng(ll).setIcon(shipIcon(s));
    m.ship = s;
    const dst = destOf(s);
    m.setTooltipContent(`${esc(s.name || s.mmsi)} · ${esc(s.sog ?? '?')} kn${dst ? ` → ${esc(dst)}` : ''}`);
  }
  for (const [id, m] of markers) if (!seen.has(id)) { shipLayer.removeLayer(m); markers.delete(id); }
}
function select(s) {
  selected = s;
  const runId = ++photoRun;
  const row = (k, v) => `<dt>${k}</dt><dd>${esc(v ?? '–')}</dd>`;
  const lookup = shipLookupId(s);
  $('p-ship').innerHTML =
    `<div id="ship-photo-wrap" style="margin-bottom:8px;display:none"><img id="ship-photo" alt="${esc(s.name || 'Gemi')}" style="width:100%;max-height:170px;object-fit:cover;border-radius:8px;display:block"></div>` +
    `<h2><span style="color:${typeOf(s.type)[2]}">▲</span> ${esc(s.name || 'İsimsiz gemi')}</h2><dl>` +
    row('Varış limanı', destOf(s)) + row('ETA', etaOf(s)) +
    row('Tür', typeOf(s.type)[1]) + row('MMSI', s.mmsi) + row('IMO', s.imo) + row('Çağrı işareti', s.call) +
    row('Durum', NAV[s.nav]) + row('Hız (kn)', s.sog) + row('Rota (°)', s.cog) + row('Pruva (°)', s.hdg) +
    row('Boy × en (m)', s.length ? `${s.length} × ${s.beam ?? '?'}` : null) + row('Su çekimi (m)', s.draught) +
    row('Konum', `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}`) + row('Son sinyal', `${s.age} sn önce`) +
    `</dl>` +
    `<div class="row"><button id="here">Rotayı buradan başlat</button><button id="shipwx">Bu konumun havası</button></div>` +
    (lookup ? `<div class="row" style="margin-top:6px"><a href="https://www.vesselfinder.com/vessels/details/${lookup}" target="_blank" rel="noopener">VesselFinder'da Gör</a><a href="https://www.marinetraffic.com/en/ais/details/ships/mmsi:${encodeURIComponent(String(s.mmsi))}" target="_blank" rel="noopener">MarineTraffic</a></div>` : '');
  $('here').onclick = () => { pts = [{ lat: s.lat, lon: s.lon }]; openPanel('route'); drawRoute(); };$('shipwx').onclick = () => { openPanel('port'); port({ lat: s.lat, lon: s.lon }); };
  trackLayer.clearLayers();
  const t = tracks.get(s.mmsi);
  if (t && t.length > 1) L.polyline(t.map((p) => [p[0], p[1] - shift]), { color: typeOf(s.type)[2], weight: 2 }).addTo(trackLayer);
  openPanel('ship');

  fetchShipPhoto(s).then((url) => {
    if (runId !== photoRun || selected?.mmsi !== s.mmsi || !url) return;
    const wrap = $('ship-photo-wrap');
    const img = $('ship-photo');
    if (wrap && img) {
      img.src = url;
      wrap.style.display = 'block';
    }
  });
}
function goShip(s) { map.setView([s.lat, s.lon], 12); select(s); }

// Ucretsiz anahtarin alan siniri 400 derece kare
function viewBox() {
  const b = map.getBounds(), c = map.getCenter();
  shift = c.wrap().lng - c.lng;
  let h = b.getNorth() - b.getSouth(), w = b.getEast() - b.getWest();
  const k = Math.min(1, Math.sqrt(395 / (h * w)));
  h *= k; w *= k;
  return { s: c.lat - h / 2, n: c.lat + h / 2, w: c.lng + shift - w / 2, e: c.lng + shift + w / 2 };
}
async function loadShips() {
  if (!map) return;
  try {
    if (map.getZoom() < 6) { $('status').textContent = 'Gemiler için yakınlaş (ücretsiz AIS dünyayı tek seferde vermiyor)'; ships = []; drawShips(); return; }
    const q = viewBox();
    const d = await (await fetch(`/api/ships?s=${q.s}&w=${q.w}&n=${q.n}&e=${q.e}`)).json();
    ships = d.ships || [];
    $('keybtn').hidden = !!d.public;
    for (const s of ships) {
      const t = tracks.get(s.mmsi) || [], p = t.at(-1);
      if (!p || p[0] !== s.lat || p[1] !== s.lon) t.push([s.lat, s.lon]);
      tracks.set(s.mmsi, t.slice(-500));
    }
    $('status').textContent = !d.hasKey ? 'AIS anahtarı girilmedi → gemiler görünmez'
      : d.error && !ships.length ? 'AIS hatası: ' + d.error : !d.connected ? 'AIS bağlanıyor…'
      : ships.length ? `${ships.length} gemi (ekranın ortasındaki bölge)` : 'Bu bölgede henüz AIS verisi yok';
    drawShips();
  } catch { $('status').textContent = 'Sunucuya ulaşılamıyor'; }
}

/* ---------- Arama ---------- */
let searchTimer, searchRun = 0;
$('search').
