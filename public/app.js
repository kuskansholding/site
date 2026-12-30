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
let tab = null, drawing = false, routeMode = 'auto';
function setDrawing(v) {
  drawing = v;
  $('draw').textContent = v ? 'Çizimi bitir' : 'Çizime devam et';
  $('draw').classList.toggle('primary', v);
  $('windy').classList.toggle('drawing', v);
}
function openPanel(name) {
  tab = name;
  $('panel').hidden = !name;
  document.querySelectorAll('#panel section').forEach((x) => (x.hidden = x.id !== 'p-' + name));
  document.querySelectorAll('header [data-panel]').forEach((b) => b.classList.toggle('on', b.dataset.panel === name));
  setDrawing(name === 'route' && routeMode === 'manual');
  if (name !== 'ship') { trackLayer?.clearLayers(); setVoyageFocus?.(false); }
}
document.querySelectorAll('header [data-panel]').forEach((b) => (b.onclick = () => openPanel(tab === b.dataset.panel ? null : b.dataset.panel)));
$('close').onclick = () => { openPanel(null); trackLayer?.clearLayers(); setVoyageFocus?.(false); };

/* ---------- Gemiler ---------- */
const TYPES = [['cargo', 'Kargo', '#3a8f4d'], ['tanker', 'Tanker', '#c0392b'], ['pax', 'Yolcu', '#2471c4'], ['fish', 'Balıkçı', '#d68910'], ['other', 'Diğer / bilinmiyor', '#5d6d7e']];
const typeOf = (t) => TYPES[t >= 70 && t < 80 ? 0 : t >= 80 && t < 90 ? 1 : t >= 60 && t < 70 ? 2 : t === 30 ? 3 : 4];
const NAV = { 0: 'Seyirde (makine)', 1: 'Demirde', 2: 'Kumanda altında değil', 3: 'Manevrası kısıtlı', 5: 'Bağlı', 6: 'Karaya oturmuş', 7: 'Balık avında', 8: 'Seyirde (yelken)' };
const MID_FLAGS = {
  201: 'Arnavutluk', 207: 'Bulgaristan', 211: 'Almanya', 215: 'Malta', 219: 'Danimarka', 224: 'İspanya',
  226: 'Fransa', 227: 'Fransa', 228: 'Fransa', 232: 'Birleşik Krallık', 235: 'Birleşik Krallık',
  236: 'Cebelitarık', 237: 'Yunanistan', 239: 'Yunanistan', 240: 'Yunanistan', 241: 'Yunanistan',
  244: 'Hollanda', 247: 'İtalya', 248: 'Malta', 249: 'Malta', 255: 'Portekiz', 256: 'Malta',
  257: 'Norveç', 258: 'Norveç', 259: 'Norveç', 261: 'Polonya', 263: 'Portekiz', 264: 'Romanya',
  265: 'İsveç', 271: 'Türkiye', 272: 'Ukrayna', 273: 'Rusya', 274: 'Kuzey Makedonya', 275: 'Letonya',
  276: 'Estonya', 277: 'Litvanya', 278: 'Slovenya', 279: 'Sırbistan', 303: 'ABD', 304: 'Antigua ve Barbuda',
  305: 'Antigua ve Barbuda', 308: 'Bahamalar', 309: 'Bahamalar', 310: 'Bermuda', 311: 'Bahamalar',
  316: 'Kanada', 319: 'Cayman Adaları', 338: 'ABD', 341: 'Barbados', 351: 'Panama', 352: 'Panama', 353: 'Panama',
  354: 'Panama', 355: 'Panama', 356: 'Panama', 357: 'Panama', 370: 'Panama', 371: 'Panama',
  372: 'Panama', 373: 'Panama', 374: 'Panama', 412: 'Çin', 413: 'Çin', 414: 'Çin', 416: 'Tayvan',
  419: 'Hindistan', 422: 'İran', 431: 'Japonya', 440: 'Güney Kore', 441: 'Güney Kore', 477: 'Hong Kong',
  538: 'Marshall Adaları', 563: 'Singapur', 564: 'Singapur', 565: 'Singapur', 566: 'Singapur',
  636: 'Liberya', 637: 'Liberya',
};
const hidden = new Set(), markers = new Map(), tracks = new Map(), photoCache = new Map(), iconCache = new Map();
let ships = [], selected = null, photoRun = 0, shipsAbort = null, drawRaf = null;

const regionTR = typeof Intl !== 'undefined' && Intl.DisplayNames ? new Intl.DisplayNames(['tr'], { type: 'region' }) : null;
const flagOf = (s) => {
  const code = String(s?.flag || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code) && regionTR) {
    try { const n = regionTR.of(code); if (n && n !== code) return n; } catch { /* devam */ }
  }
  const m = String(s?.mmsi ?? '').replace(/\D/g, '');
  const mid = m.length === 9 ? Number(m.slice(0, 3)) : null;
  return mid && MID_FLAGS[mid] ? MID_FLAGS[mid] : (code || null);
};
const destOf = (s) => {
  const raw =
    s?.dest ??
    s?.destination ??
    s?.dest_name ??
    s?.to ??
    s?.next_port ??
    s?.port_to ??
    s?.arrival_port ??
    s?.static?.destination ??
    s?.static?.dest ??
    s?.voyage?.destination ??
    '';
  const clean = String(raw).replace(/@+/g, '').replace(/\s+/g, ' ').trim();
  return clean || null;
};
const etaOf = (s) => {
  const raw =
    s?.eta ??
    s?.eta_utc ??
    s?.eta_iso ??
    s?.arrival_time ??
    s?.static?.eta ??
    s?.voyage?.eta ??
    '';
  if (!raw) return null;
  if (typeof raw === 'object') {
    const mo = Number(raw.Month ?? raw.month);
    const da = Number(raw.Day ?? raw.day);
    const hr = Number(raw.Hour ?? raw.hour ?? 24);
    const mi = Number(raw.Minute ?? raw.minute ?? 60);
    if (!mo || !da || mo > 12 || da > 31) return null;
    const p = (n) => String(n).padStart(2, '0');
    const timePart = hr < 24 && mi < 60 ? ` ${p(hr)}:${p(mi)} UTC` : '';
    return `${p(da)}.${p(mo)}${timePart}`;
  }
  const clean = String(raw).trim();
  if (!clean || clean === '00-00 24:60' || clean === '00:00') return null;
  return clean;
};
const shipLookupId = (s) => encodeURIComponent(String(s?.imo || s?.mmsi || ''));

async function fetchShipPhoto(s) {
  const key = String(s?.imo || s?.name || s?.mmsi || '').trim();
  if (!key) return null;
  if (photoCache.has(key)) return photoCache.get(key);

  const badWords = /(map|chart|diagram|flag|stamp|coat|logo|plan|blueprint|schematic)/i;
  const queries = [
    s?.imo ? `"${s.imo}" ship OR yacht OR vessel` : null,
    s?.name ? `"${s.name}" yacht OR vessel OR ship OR tanker OR cargo` : null,
  ].filter(Boolean);

  for (const q of queries) {
    try {
      const url = `https://commons.wikimedia.org/w/api.php?action=query&origin=*&format=json&generator=search&gsrnamespace=6&gsrlimit=5&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url&iiurlwidth=420`;
      const res = await fetch(url);
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});
      const hit = pages.find((p) => {
        const title = String(p?.title || '');
        const mime = String(p?.imageinfo?.[0]?.mime || '');
        return mime.startsWith('image/') && !badWords.test(title);
      });
      const thumb = hit?.imageinfo?.[0]?.thumburl || hit?.imageinfo?.[0]?.url || null;
      if (thumb) {
        photoCache.set(key, thumb);
        return thumb;
      }
    } catch { /* foto bulunamazsa devam */ }
  }
  photoCache.set(key, null);
  return null;
}

const shipIcon = (s) => {
  const z = map?.getZoom?.() ?? 10;
  const size = z < 8 ? 12 : z < 11 ? 16 : 22;
  const rot = Math.round((Number(s.hdg ?? s.cog ?? 0)) / 5) * 5;
  const fill = typeOf(s.type)[2];
  const key = `${fill}|${size}|${rot}`;
  let ic = iconCache.get(key);
  if (!ic) {
    const half = size / 2;
    ic = L.divIcon({
      className: 'ship',
      iconSize: [size, size],
      iconAnchor: [half, half],
      html:
        `<svg width="${size}" height="${size}" viewBox="-10 -10 20 20" style="transform:rotate(${rot}deg);display:block">` +
        `<path d="M0-9 5 8 0 5-5 8Z" fill="${fill}" stroke="#fff" stroke-width="1.4"/></svg>`,
    });
    if (iconCache.size > 800) iconCache.clear();
    iconCache.set(key, ic);
  }
  return ic;
};
let shift = 0;

function shipTooltipText(s) {
  const dst = destOf(s);
  return `${esc(s.name || s.mmsi)} · ${esc(s.sog ?? '?')} kn${dst ? ` → ${esc(dst)}` : ''}`;
}

let shipCanvas = null, shipCtx = null, drawnShips = [], hoveredShip = null, shipTooltip = null;

function ensureShipCanvas() {
  if (shipCanvas || !map) return;
  const c = document.createElement('canvas');
  c.className = 'rotadalga-ship-canvas';
  c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:450';
  map.getContainer().appendChild(c);
  shipCanvas = c;
  shipCtx = c.getContext('2d');
  shipTooltip = L.tooltip({ direction: 'top', offset: [0, -10], interactive: false });

  const findHit = (pt) => {
    let best = null, bd = 14 * 14;
    for (let i = drawnShips.length - 1; i >= 0; i--) {
      const it = drawnShips[i];
      const dx = it.x - pt.x, dy = it.y - pt.y, d2 = dx * dx + dy * dy;
      if (d2 <= bd) { bd = d2; best = it; }
    }
    return best;
  };

  map.on('mousemove', (e) => {
    const hit = findHit(e.containerPoint);
    if (hit) {
      map.getContainer().style.cursor = 'pointer';
      if (hoveredShip !== hit.s) {
        hoveredShip = hit.s;
        shipTooltip.setLatLng([hit.s.lat, hit.s.lon - shift]).setContent(shipTooltipText(hit.s));
        if (!map.hasLayer(shipTooltip)) shipTooltip.addTo(map);
      } else {
        shipTooltip.setLatLng([hit.s.lat, hit.s.lon - shift]);
      }
    } else if (hoveredShip) {
      hoveredShip = null;
      map.getContainer().style.cursor = '';
      if (map.hasLayer(shipTooltip)) map.removeLayer(shipTooltip);
    }
  });

  map.on('move zoom resize', drawShips);
  map.on('movestart zoomstart', () => {
    if (hoveredShip && map.hasLayer(shipTooltip)) map.removeLayer(shipTooltip);
    hoveredShip = null;
  });
}

function hitShipAt(containerPoint) {
  let best = null, bd = 16 * 16;
  for (let i = drawnShips.length - 1; i >= 0; i--) {
    const it = drawnShips[i];
    const dx = it.x - containerPoint.x, dy = it.y - containerPoint.y, d2 = dx * dx + dy * dy;
    if (d2 <= bd) { bd = d2; best = it.s; }
  }
  return best;
}

function drawShipsNow() {
  if (!map) return;
  ensureShipCanvas();
  if (!shipCanvas || !shipCtx) return;

  const sz = map.getSize();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = Math.round(sz.x * dpr), ch = Math.round(sz.y * dpr);
  if (shipCanvas.width !== cw || shipCanvas.height !== ch) {
    shipCanvas.width = cw;
    shipCanvas.height = ch;
  }
  const ctx = shipCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, sz.x, sz.y);
  drawnShips = [];

  const z = map.getZoom();
  const baseSize = z < 8 ? 6 : z < 11 ? 8 : 11;
  const cellPx = z < 8 ? 10 : z < 10 ? 7 : 0;
  const usedCells = cellPx ? new Set() : null;
  const focusOn = document.body.classList.contains('voyage-focus');

  const ordered = [...ships].sort((a, b) => {
    if (selected?.mmsi === a.mmsi) return 1;
    if (selected?.mmsi === b.mmsi) return -1;
    return (a.sog ?? 0) - (b.sog ?? 0);
  });

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.3;

  for (const s of ordered) {
    if (hidden.has(typeOf(s.type)[0])) continue;
    const pt = map.latLngToContainerPoint([s.lat, s.lon - shift]);
    if (pt.x < -20 || pt.y < -20 || pt.x > sz.x + 20 || pt.y > sz.y + 20) continue;

    if (usedCells && selected?.mmsi !== s.mmsi) {
      const ck = `${(pt.x / cellPx) | 0}:${(pt.y / cellPx) | 0}`;
      if (usedCells.has(ck)) continue;
      usedCells.add(ck);
    }

    const isSel = selected?.mmsi === s.mmsi;
    const op = focusOn ? (isSel ? 1 : 0.16) : 1;
    const rad = ((Number(s.hdg ?? s.cog ?? 0)) * Math.PI) / 180;
    const r = isSel ? baseSize + 2 : baseSize;

    ctx.save();
    ctx.globalAlpha = op;
    ctx.translate(pt.x, pt.y);
    ctx.rotate(rad);
    ctx.fillStyle = typeOf(s.type)[2];
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.95);
    ctx.lineTo(r * 0.55, r * 0.8);
    ctx.lineTo(0, r * 0.5);
    ctx.lineTo(-r * 0.55, r * 0.8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    drawnShips.push({ x: pt.x, y: pt.y, s });
  }
}

function drawShips() {
  if (drawRaf) return;
  drawRaf = requestAnimationFrame(() => {
    drawRaf = null;
    drawShipsNow();
  });
}

function select(s) {
  selected = s;
  trackLayer?.clearLayers();
  setVoyageFocus?.(false);
  const runId = ++photoRun;
  const row = (k, v) => `<dt>${k}</dt><dd>${esc(v ?? '–')}</dd>`;
  const lookup = shipLookupId(s);
  const ageText = s.age != null ? (s.age < 60 ? `${s.age} sn önce` : s.age < 3600 ? `${Math.round(s.age / 60)} dk önce` : `${Math.round(s.age / 3600)} sa önce`) : null;
  const hasCoords = s.lat != null && s.lon != null && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lon));
  const tp = typeOf(s.type);
  const fl = flagOf(s);
  const dst = destOf(s);
  const eta = etaOf(s);
  const navTxt = NAV[s.nav] || null;
  const navCls = s.nav === 0 || s.nav === 8 ? 'ok' : s.nav === 1 || s.nav === 5 ? 'mid' : '';

  $('p-ship').innerHTML =
    `<div id="ship-photo-wrap" class="ship-photo-wrap" style="display:none"><img id="ship-photo" alt="${esc(s.name || 'Gemi')}"></div>` +
    `<div class="ship-head">` +
      `<h2><span class="ship-dot" style="background:${tp[2]}"></span>${esc(s.name || 'İsimsiz gemi')}</h2>` +
      `<div class="ship-pills">` +
        `<span class="pill" style="border-color:${tp[2]}55;color:${tp[2]}">${esc(tp[1])}</span>` +
        (fl ? `<span class="pill">${esc(fl)}</span>` : '') +
        (navTxt ? `<span class="pill ${navCls}">${esc(navTxt)}</span>` : '') +
      `</div>` +
    `</div>` +
    `<div class="kpi-grid">` +
      `<div class="kpi"><small>Hız</small><b>${s.sog != null ? esc(s.sog) + ' kn' : '–'}</b></div>` +
      `<div class="kpi"><small>Rota</small><b>${s.cog != null ? esc(s.cog) + '°' : '–'}</b></div>` +
      `<div class="kpi"><small>Pruva</small><b>${s.hdg != null ? esc(s.hdg) + '°' : '–'}</b></div>` +
      `<div class="kpi"><small>Su çekimi</small><b>${s.draught != null ? esc(s.draught) + ' m' : '–'}</b></div>` +
    `</div>` +
    (dst || eta ? `<div class="dest-strip"><div><small>Varış</small><b>${esc(dst || '—')}</b></div>${eta ? `<div class="dest-eta"><small>ETA</small><b>${esc(eta)}</b></div>` : ''}</div>` : '') +
    `<dl>` +
      row('MMSI', s.mmsi) + row('IMO', s.imo) + row('Çağrı işareti', s.call) +
      row('Boy × en (m)', s.length ? `${s.length} × ${s.beam ?? '?'}` : null) +
      row('Konum', hasCoords ? `${Number(s.lat).toFixed(4)}, ${Number(s.lon).toFixed(4)}` : null) +
      row('Son sinyal', ageText) +
    `</dl>` +
    `<div class="row"><button id="showvoyage" class="primary">Yolculuğu göster</button><button id="here">Rotayı buradan başlat</button><button id="shipwx">Bu konumun havası</button></div>` +
    (lookup ? `<div class="ext-links"><a href="https://www.vesselfinder.com/vessels/details/${lookup}" target="_blank" rel="noopener">VesselFinder'da Gör ↗</a><a href="https://www.marinetraffic.com/en/ais/details/ships/mmsi:${encodeURIComponent(String(s.mmsi))}" target="_blank" rel="noopener">MarineTraffic ↗</a></div>` : '');
  $('showvoyage').onclick = () => {
    if (!hasCoords) return flash('Bu kaydın konumu yok.');
    showVoyage(s, { fit: true });
  };
  $('here').onclick = () => { if (!hasCoords) return flash('Bu kaydın konumu yok.'); startFrom(s); };
  $('shipwx').onclick = () => { if (!hasCoords) return flash('Bu kaydın konumu yok.'); openPanel('port'); port({ lat: Number(s.lat), lon: Number(s.lon) }); };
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
async function goShip(s) {
  const hasCoords = s?.lat != null && s?.lon != null && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lon));
  if (hasCoords) map.setView([Number(s.lat), Number(s.lon)], 11);
  select(s);

  // Katalogdan veya eski kayittan acildiysa Open Waters'tan canli konum, bayrak, varis, ETA cek
  if (s?.mmsi && (!hasCoords || s.source === 'catalog' || !destOf(s))) {
    try {
      const r = await fetch('/api/ship?mmsi=' + encodeURIComponent(String(s.mmsi)));
      const d = await r.json();
      if (d?.ship && selected?.mmsi === s.mmsi) {
        const merged = { ...s, ...d.ship };
        if (merged.lat != null && merged.lon != null && Number.isFinite(Number(merged.lat)) && Number.isFinite(Number(merged.lon))) {
          map.setView([Number(merged.lat), Number(merged.lon)], 11);
          const idx = ships.findIndex((x) => Number(x.mmsi) === Number(merged.mmsi));
          if (idx >= 0) ships[idx] = merged; else ships.push(merged);
          drawShips();
        }
        select(merged);
      } else if (!hasCoords) {
        flash('Bu geminin güncel AIS sinyali bulunamadı; katalog bilgileri gösteriliyor.');
      }
    } catch {
      if (!hasCoords) flash('Canlı konum alınamadı; katalog bilgileri gösteriliyor.');
    }
  }
}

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
  if (map.getZoom() < 6) { $('status').textContent = 'Gemiler için yakınlaş (ücretsiz AIS dünyayı tek seferde vermiyor)'; ships = []; drawShips(); return; }
  shipsAbort?.abort();
  shipsAbort = new AbortController();
  try {
    const q = viewBox();
    const res = await fetch(`/api/ships?s=${q.s}&w=${q.w}&n=${q.n}&e=${q.e}`, { signal: shipsAbort.signal });
    const d = await res.json();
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
  } catch (e) {
    if (e?.name === 'AbortError') return;
    $('status').textContent = 'Sunucuya ulaşılamıyor';
  }
}

/* ---------- Arama ---------- */
let searchTimer, searchRun = 0, searchAbort = null, searchItems = [], searchSel = -1;

function renderSearchHighlight() {
  [...$('results').children].forEach((el, i) => el.classList.toggle('sel', i === searchSel));
  const active = $('results').children[searchSel];
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function pickSearchItem(i) {
  const item = searchItems[i];
  if (!item) return;
  $('results').hidden = true;
  searchSel = -1;
  item.go();
}

$('search').onkeydown = (e) => {
  if ($('results').hidden || !searchItems.length) {
    if (e.key === 'Escape') { $('results').hidden = true; $('search').blur(); }
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    searchSel = (searchSel + 1) % searchItems.length;
    renderSearchHighlight();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    searchSel = (searchSel - 1 + searchItems.length) % searchItems.length;
    renderSearchHighlight();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    pickSearchItem(searchSel >= 0 ? searchSel : 0);
  } else if (e.key === 'Escape') {
    $('results').hidden = true;
    searchSel = -1;
  }
};

document.addEventListener('click', (e) => {
  if (!e.target.closest('.searchbox')) $('results').hidden = true;
});

$('search').oninput = () => {
  clearTimeout(searchTimer);
  const q = $('search').value.trim(), mine = ++searchRun;
  if (q.length < 3) {
    searchAbort?.abort();
    searchItems = [];
    searchSel = -1;
    $('results').hidden = true;
    return;
  }
  searchTimer = setTimeout(async () => {
    searchAbort?.abort();
    searchAbort = new AbortController();
    const { signal } = searchAbort;
    const isNum = /^\d+$/.test(q);
    try {
      const [a, b] = await Promise.all([
        fetch('/api/find?q=' + encodeURIComponent(q), { signal }).then((r) => r.json()).catch(() => ({})),
        isNum ? Promise.resolve({}) : fetch('/api/ports?q=' + encodeURIComponent(q), { signal }).then((r) => r.json()).catch(() => ({})),
      ]);
      if (mine !== searchRun) return;
      searchItems = [
        ...(a.ships || []).map((s) => {
          const fl = flagOf(s);
          const tp = typeOf(s.type);
          const meta = [fl, tp[1] !== 'Diğer / bilinmiyor' ? tp[1] : null, s.imo ? `IMO ${s.imo}` : null, `MMSI ${s.mmsi}`, s.call || null].filter(Boolean).join(' · ');
          const live = s.source === 'live';
          return {
            html:
              `<div class="res-top"><span class="res-name"><i style="color:${tp[2]}">▲</i> ${esc(s.name || s.mmsi)}</span>` +
              `<span class="res-badge ${live ? 'live' : ''}">${live ? 'CANLI' : 'GEMİ'}</span></div>` +
              `<div class="res-sub">${esc(meta)}</div>`,
            go: () => goShip(s),
          };
        }),
        ...(b.ports || []).slice(0, 6).map((p) => ({
          html:
            `<div class="res-top"><span class="res-name">⚓ ${esc(p.name)}</span><span class="res-badge port">LİMAN</span></div>` +
            `<div class="res-sub">${esc([p.code, p.country].filter(Boolean).join(' · '))}</div>`,
          go: () => map.setView([p.lat, p.lon], 12),
        })),
      ];
      searchSel = -1;
      $('results').innerHTML = searchItems.length
        ? searchItems.map((x) => `<div class="res-item">${x.html}</div>`).join('')
        : '<div class="res-empty">Sonuç bulunamadı</div>';
      $('results').hidden = false;
      [...$('results').children].forEach((el, i) => {
        el.onmouseenter = () => { searchSel = i; renderSearchHighlight(); };
        el.onclick = () => pickSearchItem(i);
      });
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }, 180);
};
$('keybtn').onclick = async () => {
  const key = prompt('AIS anahtarını yapıştır:');
  if (!key) return;
  await fetch('/api/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
  loadShips();
};

/* ---------- Harita katmanlari (Harita = OSM/VesselFinder, Rüzgar = Windy, Dalga = Open-Meteo yoğunluk) ---------- */
const sliderTime = () => Math.ceil(Date.now() / HOUR) * HOUR + +$('wxhour').value * HOUR;
let mode = '', playing = null, localWx = null;
let vfBaseLayer = null, vfSeamarkLayer = null, waveHeatLayer = null, waveFetchTimer = null, waveToken = 0;
let waveBackoffUntil = 0, lastWaveFetchAt = 0;
const waveCache = new Map();
const stop = () => { clearInterval(playing); playing = null; $('play').textContent = '▶'; };

function waveColorRgba(h) {
  if (h == null || Number.isNaN(h)) return 'rgba(14, 165, 233, 0.14)';
  if (h < 0.5) return 'rgba(56, 189, 248, 0.25)';
  if (h < 1.2) return 'rgba(20, 184, 166, 0.36)';
  if (h < 2.0) return 'rgba(132, 204, 22, 0.42)';
  if (h < 3.0) return 'rgba(245, 158, 11, 0.48)';
  if (h < 4.5) return 'rgba(239, 68, 68, 0.54)';
  return 'rgba(168, 85, 247, 0.60)';
}

function ensureVfLayers() {
  if (!map || typeof L === 'undefined') return;
  if (map.options) map.options.maxZoom = 19;
  if (!vfBaseLayer) {
    vfBaseLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      maxNativeZoom: 19,
      opacity: 1,
      zIndex: 250,
      attribution: '&copy; OpenStreetMap',
    });
  }
  if (!vfSeamarkLayer) {
    vfSeamarkLayer = seamarks || L.tileLayer('https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png', {
      maxZoom: 19,
      maxNativeZoom: 18,
      opacity: 0.9,
      zIndex: 260,
      attribution: '&copy; OpenSeaMap',
    });
  }
  if (!waveHeatLayer) {
    const WaveGrid = L.GridLayer.extend({
      createTile(coords) {
        const tile = document.createElement('canvas');
        const size = this.getTileSize();
        tile.width = size.x;
        tile.height = size.y;
        const ctx = tile.getContext('2d');
        const hourKey = Math.floor(sliderTime() / HOUR);
        const key = `${coords.z}/${coords.x}/${coords.y}/${hourKey}`;
        const h = waveCache.get(key);
        const grad = ctx.createRadialGradient(size.x * 0.5, size.y * 0.5, size.x * 0.08, size.x * 0.5, size.y * 0.5, size.x * 0.85);
        const c = waveColorRgba(h);
        grad.addColorStop(0, c);
        grad.addColorStop(1, 'rgba(2, 132, 199, 0.08)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, size.x, size.y);
        return tile;
      },
    });
    waveHeatLayer = new WaveGrid({ zIndex: 255, opacity: 0.95 });
  }
}

async function refreshWaveGrid() {
  if (mode !== 'wave' || !map || !waveHeatLayer) return;
  const now = Date.now();
  if (now < waveBackoffUntil || now - lastWaveFetchAt < 15000) return;

  const token = ++waveToken;
  const b = map.getBounds();
  const z = Math.max(4, Math.min(9, map.getZoom()));
  const hourKey = Math.floor(sliderTime() / HOUR);
  const latStep = Math.max(1.2, (b.getNorth() - b.getSouth()) / 3);
  const lonStep = Math.max(1.2, (b.getEast() - b.getWest()) / 4);
  const ptsGrid = [];
  for (let i = 0; i <= 3; i++) {
    for (let j = 0; j <= 4; j++) {
      ptsGrid.push({
        lat: Number((b.getSouth() + i * latStep).toFixed(2)),
        lon: Number((b.getWest() + j * lonStep).toFixed(2)),
      });
    }
  }

  lastWaveFetchAt = now;
  try {
    const lats = ptsGrid.map((p) => p.lat).join(',');
    const lons = ptsGrid.map((p) => p.lon).join(',');
    const url = `https://marine-api.open-meteo.com/v1/marine?latitude=${lats}&longitude=${lons}&hourly=wave_height&timezone=UTC`;
    const res = await fetch(url);
    if (res.status === 429) {
      waveBackoffUntil = Date.now() + 60000;
      return;
    }
    const data = await res.json();
    if (token !== waveToken || mode !== 'wave') return;
    const list = Array.isArray(data) ? data : [data];
    const targetIso = new Date(hourKey * HOUR).toISOString().slice(0, 13);
    list.forEach((item, idx) => {
      const p = ptsGrid[idx];
      if (!p) return;
      const times = item?.hourly?.time || [];
      const vals = item?.hourly?.wave_height || [];
      const foundIdx = times.findIndex((t) => String(t).startsWith(targetIso));
      const h = foundIdx >= 0 ? vals[foundIdx] : vals[0];
      const n = 2 ** z;
      const x = Math.floor(((p.lon + 180) / 360) * n);
      const latRad = (p.lat * Math.PI) / 180;
      const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
      waveCache.set(`${z}/${x}/${y}/${hourKey}`, h);
    });
    waveHeatLayer.redraw?.();
  } catch {
    waveBackoffUntil = Date.now() + 30000;
  }
}

function setWindyWindVisible() {
  document.getElementById('rotadalga-wind-hide')?.remove();
}

function ensureLocalWx() {
  if (!localWx && map && typeof createWeatherLayer === 'function') {
    localWx = createWeatherLayer(map, (t) => {
      if (t) $('wxtime').textContent = t;
    });
  }
  return localWx;
}

function toggleLayer(layer, show) {
  if (!layer || !map) return;
  if (show && !map.hasLayer(layer)) layer.addTo(map);
  if (!show && map.hasLayer(layer)) map.removeLayer(layer);
}

function applyModeLayer(nextMode) {
  ensureVfLayers();
  const wxLayer = ensureLocalWx();
  const showSeamarks = $('seamarks')?.checked ?? true;

  if (!nextMode) {
    setWindyWindVisible(false);
    wxLayer?.setMode?.('');
    toggleLayer(waveHeatLayer, false);
    toggleLayer(vfBaseLayer, true);
    toggleLayer(vfSeamarkLayer, showSeamarks);
    return;
  }

  // Rüzgar, ani rüzgar, dalga ve ölü dalga (swell 1): hepsi Open-Meteo verisiyle (weather.js). Windy sadece harita arayüzü.
  if (nextMode === 'wind' || nextMode === 'gust' || nextMode === 'wave' || nextMode === 'swell') {
    setWindyWindVisible(false);
    toggleLayer(vfBaseLayer, true);
    toggleLayer(vfSeamarkLayer, showSeamarks);
    if (wxLayer?.setMode) {
      toggleLayer(waveHeatLayer, false);
      wxLayer.setMode(nextMode);
      wxLayer.setTime?.(sliderTime());
    } else if (nextMode === 'wave') {
      toggleLayer(waveHeatLayer, true);
      clearTimeout(waveFetchTimer);
      waveFetchTimer = setTimeout(refreshWaveGrid, 150);
    }
  }
}

document.querySelectorAll('#layers button').forEach((b) => (b.onclick = () => {
  mode = b.dataset.wx;
  stop();
  document.querySelectorAll('#layers button').forEach((x) => x.classList.toggle('on', x === b));
  $('timeline').hidden = !mode;
  applyModeLayer(mode);
  if (mode && SCALES[mode]) {
    $('legend').innerHTML = `<span>${SCALES[mode].unit}</span>` + SCALES[mode].stops.map(([v, c]) => `<span style="background:rgb(${c})">${v}</span>`).join('');
  } else {
    $('legend').innerHTML = '';
  }
  const t = sliderTime();
  $('wxtime').textContent = when(t);
  localWx?.setTime?.(t);
}));

const moveTime = () => {
  const t = sliderTime();
  $('wxtime').textContent = when(t);
  localWx?.setTime?.(t);
};
$('wxhour').oninput = moveTime;
$('play').onclick = () => {
  if (playing) return stop();
  $('play').textContent = '❚❚';
  playing = setInterval(() => { $('wxhour').value = (+$('wxhour').value + 3) % 169; moveTime(); }, 800);
};

/* ---------- Ortak ---------- */
const num = (v, d = 0) => (v == null ? '–' : v.toFixed(d));
const arrow = (from) => (from == null ? '' : `<span style="display:inline-block;transform:rotate(${from + 180}deg)">↑</span>`);
const when = (ms) => new Date(ms).toLocaleString('tr-TR', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const dayName = (ms) => new Date(ms).toLocaleDateString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long' });
function level(x) {
  const lim = [['wave', +$('maxwave').value], ['swell', +$('maxswell').value], ['wind', +$('maxwind').value], ['gust', +$('maxgust').value]];
  if (lim.some(([k, m]) => x[k] != null && x[k] > m)) return 'bad';
  if (x.wave == null || x.wind == null) return 'none';
  return lim.some(([k, m]) => x[k] != null && x[k] > m * 0.8) ? 'mid' : 'ok';
}
const maxOf = (rows, k) => { const v = rows.map((r) => r[k]).filter((x) => x != null); return v.length ? Math.max(...v) : null; };
const worst = (rows) => ['bad', 'mid', 'none'].find((l) => rows.some((r) => level(r) === l)) || 'ok';

/* ---------- Rota ---------- */
let pts = [], run = 0, last = null;
const routeLength = (r) => r.slice(1).reduce((s, p, i) => s + legInfo(r[i], p).dist, 0);
function invalidate() { run++; last = null; wxLayer?.clearLayers(); for (const id of ['summary', 'daily', 'table', 'compareout']) $(id).innerHTML = ''; }
const wpIcon = (i) => L.divIcon({ className: 'wp', iconSize: [22, 22], html: `<div>${i + 1}</div>` });
const midIcon = (i) => L.divIcon({ className: 'midwp', iconSize: [12, 12], html: '<div></div>' });
function drawRoute() {
  invalidate();
  if (!routeLayer) return;
  routeLayer.clearLayers();
  if (routeMode === 'auto') return drawAuto();
  if (pts.length > 1) L.polyline(pts, { color: '#0d3b45', weight: 3 }).addTo(routeLayer);
  pts.forEach((p, i) => {
    L.marker(p, { draggable: true, icon: wpIcon(i), zIndexOffset: 500 })
      .on('dragend', (e) => { const ll = e.target.getLatLng(); pts[i] = { lat: ll.lat, lon: ll.lng }; drawRoute(); })
      .on('contextmenu', () => { pts.splice(i, 1); drawRoute(); })
      .addTo(routeLayer);
    if (!i) return;
    const L1 = legInfo(pts[i - 1], p), mid = along(pts[i - 1], p, 0.5);
    L.marker(mid, { draggable: true, icon: midIcon(i) })
      .bindTooltip(`${L1.dist.toFixed(1)} mil · ${String(Math.round(L1.brg)).padStart(3, '0')}°`, { permanent: pts.length < 25, direction: 'top', className: 'leg' })
      .on('dragend', (e) => { const ll = e.target.getLatLng(); pts.splice(i, 0, { lat: ll.lat, lon: ll.lng }); drawRoute(); })
      .addTo(routeLayer);
  });
  renderTotals();
}
function renderTotals() {
  const d = routeLength(pts), h = d / (+$('speed').value || 1);
  $('total').innerHTML = pts.length < 2 ? '' : `<p><span class="big">${d.toFixed(1)} mil</span><br>${Math.floor(h / 24)} gün ${Math.floor(h % 24)} sa ${Math.round((h % 1) * 60) % 60} dk · ${pts.length} nokta</p>`;
  if (routeMode === 'auto') return autoLegs();
  let cum = 0;
  $('legs').innerHTML = '<table><tr><th>Bacak</th><th>Mil</th><th>Toplam</th><th>Rota</th></tr>' + pts.slice(1).map((p, i) => {
    const l = legInfo(pts[i], p); cum += l.dist;
    return `<tr><td>${i + 1} → ${i + 2}</td><td>${l.dist.toFixed(1)}</td><td>${cum.toFixed(1)}</td><td>${Math.round(l.brg)}°</td></tr>`;
  }).join('') + '</table>';
}
$('draw').onclick = () => setDrawing(!drawing);
$('undo').onclick = () => { pts.pop(); drawRoute(); };
$('clear').onclick = () => { pts = []; drawRoute(); };
$('reverse').onclick = () => { pts.reverse(); drawRoute(); };
$('speed').oninput = () => { invalidate(); renderTotals(); };
$('depart').oninput = invalidate;

async function rowsFor(route, speed, start) {
  const len = routeLength(route);
  const targetPts = Math.min(95, Math.max(12, Math.round(10 + len / 26)));
  const sm = samples(route, Math.max(4, len / targetPts));
  const w = await weather(sm.list);
  return { total: sm.total, rows: sm.list.map((p, i) => { const t = start + (p.nm / speed) * HOUR; return { ...p, t, ...atTime(w[i], t) }; }) };
}
function inputs() {
  if (pts.length < 2) return flash('Önce en az 2 nokta işaretle.');
  const speed = +$('speed').value, start = new Date($('depart').value).getTime();
  if (!(speed > 0) || Number.isNaN(start)) return flash('Hız ve kalkış saatini kontrol et.');
  return { speed, start };
}
async function calc(route = pts) {
  const i = inputs();
  if (!i) return;
  const mine = ++run;
  $('summary').textContent = 'Hava alınıyor…';
  try {
    const r = await rowsFor(route, i.speed, i.start);
    if (mine !== run) return;
    last = { ...r, speed: i.speed };
    renderWeather();
  } catch (e) { if (mine === run) $('summary').textContent = e.message; }
}
$('calc').onclick = () => calc();
$('compare').onclick = async () => {
  const i = inputs();
  if (!i) return;
  const nm = 3, mine = ++run;
  $('compareout').textContent = 'Üç rota hesaplanıyor…';
  const options = [['Asıl rota', 0], [`${nm} mil iskele`, -nm], [`${nm} mil sancak`, nm]].map(([name, off]) => ({ name, route: offsetRoute(pts, off) }));
  try {
    for (const o of options) Object.assign(o, await rowsFor(o.route, i.speed, i.start));
    if (mine !== run) return;
    $('compareout').innerHTML = '<h3>Karşılaştırma</h3><table><thead><tr><th>Seçenek</th><th>Mil</th><th>Dalga</th><th>Ö.Dalga</th><th>Rüzgar</th><th>Ani R.</th></tr></thead><tbody>' +
      options.map((o) => `<tr class="${worst(o.rows)}"><td>${o.name}</td><td>${o.total.toFixed(0)}</td><td>${num(maxOf(o.rows, 'wave'), 1)}</td><td>${num(maxOf(o.rows, 'swell'), 1)}</td><td>${num(maxOf(o.rows, 'wind'))}</td><td>${num(maxOf(o.rows, 'gust'))}</td></tr>`).join('') +
      '</tbody></table><p class="hint">En yüksek değerler. Satıra tıkla: o rotayı göster. Kaydırılan rotanın karaya ve sığlığa girip girmediğini haritada kontrol et. Yakın mesafede tahmin farkı çok küçük çıkabilir.</p>';
    [...$('compareout').querySelectorAll('tbody tr')].forEach((tr, k) => (tr.onclick = () => {
      last = { rows: options[k].rows, total: options[k].total, speed: i.speed, alt: k ? options[k].route : null };
      renderWeather();
    }));
  } catch (e) { if (mine === run) $('compareout').textContent = e.message; }
};
let dayHighlight = null;
function renderWeather() {
  if (!last) return;
  const { rows, total, speed, alt } = last;
  wxLayer.clearLayers();
  dayHighlight = null;
  if (alt) L.polyline(alt, { color: '#7b2cbf', weight: 3, dashArray: '8 6' }).addTo(wxLayer);
  rows.forEach((r) => {
    r.marker = L.circleMarker(r, { radius: 5, color: '#fff', weight: 1, fillColor: COLORS[level(r)], fillOpacity: 1 })
      .bindPopup(`<b>${when(r.t)}</b> · ${num(r.nm)}. mil<br>Dalga ${num(r.wave, 1)} m ${arrow(r.wdir)} · Ölü dalga ${num(r.swell, 1)} m ${arrow(r.sdir)}<br>Rüzgar ${num(r.wind)} kn ${arrow(r.dir)} (hamle ${num(r.gust)})`).addTo(wxLayer);
  });
  const hours = total / speed;
  $('summary').innerHTML = `<p>Genel durum: <b class="${worst(rows)}">${LABELS[worst(rows)]}</b><br>Varış ${when(rows.at(-1).t)} (${Math.floor(hours)} sa ${Math.round((hours % 1) * 60) % 60} dk · ${rows.length} nokta)</p>`;
  const days = new Map();
  for (const r of rows) { const k = dayName(r.t); if (!days.has(k)) days.set(k, []); days.get(k).push(r); }
  const dayEntries = [...days];
  $('daily').innerHTML = '<h3>Gün gün</h3><table><thead><tr><th>Gün</th><th>Mil</th><th>Dalga</th><th>Ö.Dalga</th><th>Rüzgar</th><th>Ani R.</th></tr></thead><tbody>' +
    dayEntries.map(([d, r]) => `<tr class="${worst(r)}" title="Haritada bu günü göster"><td>${d}</td><td>${num(r[0].nm)}–${num(r.at(-1).nm)}</td><td>${num(maxOf(r, 'wave'), 1)}</td><td>${num(maxOf(r, 'swell'), 1)}</td><td>${num(maxOf(r, 'wind'))}</td><td>${num(maxOf(r, 'gust'))}</td></tr>`).join('') + '</tbody></table>';
  [...$('daily').querySelectorAll('tbody tr')].forEach((tr, i) => (tr.onclick = () => {
    $('daily').querySelectorAll('tbody tr').forEach((x) => x.classList.remove('day-active'));
    tr.classList.add('day-active');
    const dayRows = dayEntries[i]?.[1] || [];
    if (!dayRows.length) return;
    if (dayHighlight) { wxLayer.removeLayer(dayHighlight); dayHighlight = null; }
    if (dayRows.length > 1) {
      dayHighlight = L.polyline(dayRows.map((p) => [p.lat, p.lon]), { color: '#38bdf8', weight: 7, opacity: 0.72, interactive: false }).addTo(wxLayer);
      dayHighlight.bringToBack();
      map.fitBounds(L.latLngBounds(dayRows.map((p) => [p.lat, p.lon])), {
        paddingTopLeft: [innerWidth > 768 ? 430 : 30, 60],
        paddingBottomRight: [50, 50],
        maxZoom: 9,
      });
    } else {
      map.setView([dayRows[0].lat, dayRows[0].lon], 9);
    }
    const mid = dayRows[Math.floor(dayRows.length / 2)];
    mid?.marker?.openPopup();
  }));
  $('table').innerHTML = '<h3>Nokta nokta</h3><table><thead><tr><th>Saat</th><th>Mil</th><th>Dalga</th><th>Ö.Dalga</th><th>Rüzgar</th><th>Ani R.</th></tr></thead><tbody>' +
    rows.map((r) => `<tr class="${level(r)}"><td>${when(r.t)}</td><td>${num(r.nm)}</td><td>${num(r.wave, 1)} ${arrow(r.wdir)}</td><td>${num(r.swell, 1)} ${arrow(r.sdir)}</td><td>${num(r.wind)} ${arrow(r.dir)}</td><td>${num(r.gust)}</td></tr>`).join('') + '</tbody></table>';
  [...$('table').querySelectorAll('tbody tr')].forEach((tr, i) => (tr.onclick = () => { map.panTo(rows[i]); rows[i].marker.openPopup(); }));
}

/* ---------- Kayitli rotalar ve GPX ---------- */
function renderSaved() {
  $('saved').innerHTML = store.get('routes').map((r, i) => `<div class="item" data-i="${i}"><span>${esc(r.name)}</span><button data-del="${i}">sil</button></div>`).join('');
  $('saved').querySelectorAll('.item').forEach((el) => (el.onclick = (e) => {
    const all = store.get('routes');
    if (e.target.dataset.del) { all.splice(+e.target.dataset.del, 1); store.set('routes', all); return renderSaved(); }
    loadSaved(all[+el.dataset.i]); map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [innerWidth > 700 ? 410 : 20, 40] });
  }));
}
$('save').onclick = () => {
  if (pts.length < 2) return flash('Önce rota çiz.');
  const name = prompt('Rota adı:');
  if (name) { store.set('routes', [...store.get('routes'), { name, pts, ...autoState() }]); renderSaved(); }
};
$('gpx').onclick = () => {
  if (pts.length < 2) return flash('Önce rota çiz.');
  const xml = '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="RotaDalga" xmlns="http://www.topografix.com/GPX/1/1"><rte>' +
    pts.map((p, i) => `<rtept lat="${p.lat.toFixed(5)}" lon="${(((p.lon + 540) % 360) - 180).toFixed(5)}"><name>WP${i + 1}</name></rtept>`).join('') + '</rte></gpx>';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([xml], { type: 'application/gpx+xml' }));
  a.download = 'rota.gpx'; a.click(); URL.revokeObjectURL(a.href);
};

/* ---------- Liman / yanasma ---------- */
let portData = null, portMarker = null, portRun = 0;
async function port(p) {
  const mine = ++portRun;
  if (portMarker) map.removeLayer(portMarker);
  portMarker = L.circle(p, { radius: 5 * 1852, color: '#12827a', weight: 2, fillOpacity: 0.04, interactive: false }).addTo(map);
  portData = null;
  $('portout').textContent = 'Hava alınıyor…';
  try {
    const [w] = await weather([p]);
    if (mine !== portRun) return;
    portData = { p, w, ships: null };
    renderPort();
    const dLat = 5 / 60, dLon = dLat / Math.cos((p.lat * Math.PI) / 180), lon = ((p.lon + 540) % 360) - 180;
    const url = `/api/ships?s=${p.lat - dLat}&n=${p.lat + dLat}&w=${lon - dLon}&e=${lon + dLon}`;
    await fetch(url);
    await new Promise((ok) => setTimeout(ok, 3500));
    const d = await (await fetch(url)).json();
    if (mine !== portRun) return;
    portData.ships = (d.ships || []).filter((s) => legInfo(p, s).dist <= 5);
    renderPort();
  } catch (e) { if (mine === portRun) $('portout').textContent = e.message; }
}
function renderPort() {
  if (!portData) return;
  const { p, w, ships: near } = portData, now = Math.floor(Date.now() / HOUR) * HOUR;
  const rows = Array.from({ length: 96 }, (_, i) => ({ t: now + i * HOUR, ...atTime(w, now + i * HOUR) }));
  const windows = [];
  for (const r of rows) {
    if (!['ok', 'mid'].includes(level(r))) continue;
    const prev = windows.at(-1);
    if (prev && r.t - prev.end === HOUR) prev.end = r.t; else windows.push({ start: r.t, end: r.t });
  }
  const good = windows.filter((x) => x.end - x.start >= 2 * HOUR).slice(0, 6);
  const days = new Map();
  for (const r of rows) { const k = dayName(r.t); if (!days.has(k)) days.set(k, []); days.get(k).push(r); }
  const anchored = near?.filter((s) => s.nav === 1 || s.nav === 5 || (s.sog != null && s.sog < 0.5)) || [];
  const state = level(rows[0]);
  $('portout').innerHTML = `<p>${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}<br>Şu an: <span class="big ${state}">${LABELS[state]}</span><br>Dalga ${num(rows[0].wave, 1)} m · ölü dalga ${num(rows[0].swell, 1)} m · rüzgar ${num(rows[0].wind)} kn · ani rüzgar ${num(rows[0].gust)} kn</p>` +
    '<h3>Sınırların altında kalan saatler</h3>' + (good.map((x) => `<div class="ok">${when(x.start)} → ${when(x.end + HOUR)}</div>`).join('') || '<div class="bad">4 gün içinde uygun aralık görünmüyor (veya veri yok).</div>') +
    '<h3>Gün gün</h3><table><thead><tr><th>Gün</th><th>Dalga</th><th>Ö.Dalga</th><th>Rüzgar</th><th>Ani R.</th></tr></thead><tbody>' +
    [...days].slice(0, 4).map(([d, r]) => `<tr class="${worst(r)}"><td>${d}</td><td>${num(maxOf(r, 'wave'), 1)}</td><td>${num(maxOf(r, 'swell'), 1)}</td><td>${num(maxOf(r, 'wind'))}</td><td>${num(maxOf(r, 'gust'))}</td></tr>`).join('') + '</tbody></table>' +
    `<h3>5 mil içinde demirde / bağlı gemiler${near ? ` (${anchored.length})` : ''}</h3>` +
    (near == null ? '<p class="hint">Gemiler aranıyor…</p>' : anchored.map((s, i) => `<div class="item" data-i="${i}"><b>${esc(s.name || s.mmsi)}</b><span class="hint">${esc(NAV[s.nav] || 'duruyor')} · ${legInfo(p, s).dist.toFixed(1)} mil</span></div>`).join('') || '<p class="hint">AIS verisinde görünen yok. Bu, orada gemi olmadığı anlamına gelmez.</p>') +
    '<p class="hint">Liman içi ve kıyıda tahmin yanılabilir. Yanaşma kararı kılavuz ve liman otoritesinindir.</p>';
  $('portout').querySelectorAll('.item').forEach((el) => (el.onclick = () => select(anchored[+el.dataset.i])));
}

for (const id of ['maxwave', 'maxswell', 'maxwind', 'maxgust']) $(id).oninput = () => { renderWeather(); renderPort(); };
$('tss').onchange = (e) => tss?.toggle(e.target.checked);
$('seamarks').onchange = (e) => {
  if (!seamarks) return;
  e.target.checked ? seamarks.addTo(map) : map.removeLayer(seamarks);
};
const d0 = new Date(Date.now() + HOUR); d0.setMinutes(0, 0, 0);
$('depart').value = new Date(d0 - d0.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
renderSaved();

/* ---------- Saf Leaflet Harita Baslatma (Sifir Windy WebGL yuku, Canvas destekli) ---------- */
(function initMap() {
  map = L.map('windy', {
    center: [36.85, 36.05],
    zoom: 10,
    minZoom: 3,
    maxZoom: 19,
    preferCanvas: true,
    zoomControl: true,
  });
  L.control.scale({ imperial: false, nautical: true, maxWidth: 160 }).addTo(map);
  seamarks = L.tileLayer('https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png', { maxZoom: 19, maxNativeZoom: 18, attribution: '© OpenSeaMap' });
  tss = createTssLayer(map, (t) => { if (t) flash(t); });
  shipLayer = L.layerGroup().addTo(map);
  routeLayer = L.layerGroup().addTo(map);
  wxLayer = L.layerGroup().addTo(map);
  trackLayer = L.layerGroup().addTo(map);

  applyModeLayer(mode);
  ensureShipCanvas();

  map.on('zoomend', drawShips);
  map.on('moveend', () => {
    loadShips();
  });
  map.on('mousemove', (e) => ($('coords').textContent = `${e.latlng.lat.toFixed(4)}, ${e.latlng.wrap().lng.toFixed(4)}`));
  map.on('click', async (e) => {
    $('results').hidden = true;
    if (tab !== 'route' || !drawing) {
      const hit = hitShipAt(e.containerPoint);
      if (hit) { select(hit); return; }
    }
    const p = { lat: e.latlng.lat, lon: e.latlng.lng };
    if (tab === 'route' && routeMode === 'auto' && pickStop(p)) return;
    if (tab === 'route' && drawing) { pts.push(p); return drawRoute(); }
    if (tab === 'port') return port(p);
    const pop = L.popup().setLatLng(e.latlng).setContent('Hava alınıyor…').openOn(map);
    try {
      const [w] = await weather([p]), t = mode ? sliderTime() : Math.floor(Date.now() / HOUR) * HOUR, x = atTime(w, t);
      if (mode === 'wind') {
        pop.setContent(`<div class="wx-pop"><small>RÜZGAR</small><b>${num(x.wind, 1)} kn ${arrow(x.dir)}</b></div>`);
      } else if (mode === 'gust') {
        pop.setContent(`<div class="wx-pop"><small>ANİ RÜZGAR</small><b>${num(x.gust, 1)} kn ${arrow(x.dir)}</b></div>`);
      } else if (mode === 'wave') {
        pop.setContent(`<div class="wx-pop"><small>DALGA</small><b>${num(x.wave, 1)} m ${arrow(x.wdir)}</b><span>Periyot ${num(x.per, 1)} sn</span></div>`);
      } else if (mode === 'swell') {
        pop.setContent(`<div class="wx-pop"><small>ÖLÜ DALGA (SWELL 1)</small><b>${num(x.swell, 1)} m ${arrow(x.sdir)}</b><span>Periyot ${num(x.sper, 1)} sn</span></div>`);
      } else {
        pop.setContent(`<div class="wx-pop"><small>KONUM</small><b>${p.lat.toFixed(4)}, ${e.latlng.wrap().lng.toFixed(4)}</b></div>`);
      }
    } catch (err) { pop.setContent(esc(err.message)); }
  });

  setInterval(() => { if (!document.hidden) loadShips(); }, 8000);
  loadShips();
})();
