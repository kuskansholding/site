// Trafik ayrim duzenleri (TSS) - OpenStreetMap deniz isaretleri + onbellek + yedek Overpass
function createTssLayer(map, onNote) {
  const layer = L.layerGroup().addTo(map);
  const arrowLayer = L.layerGroup().addTo(map);

  const MEMORY_TTL_MS = 1000 * 60 * 60 * 24; // 24 saat
  const STORAGE_PREFIX = 'rotadalga_tss_v1_';
  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  ];

  const TYPE_META = {
    separation_zone:      { label: 'Ayırım bölgesi',   color: '#c2338a', weight: 1.3, opacity: 0.42, fillOpacity: 0.14, dashArray: null },
    separation_lane:      { label: 'Trafik şeridi',    color: '#d946a6', weight: 1.5, opacity: 0.36, fillOpacity: 0.05, dashArray: null },
    separation_line:      { label: 'Ayırım hattı',     color: '#a21caf', weight: 3.4, opacity: 0.45, fillOpacity: 0.0,  dashArray: null },
    separation_boundary:  { label: 'Şerit sınırı',     color: '#c2338a', weight: 1.4, opacity: 0.38, fillOpacity: 0.0,  dashArray: '6 5' },
    separation_crossing:  { label: 'Kesişim alanı',    color: '#e879f9', weight: 1.4, opacity: 0.40, fillOpacity: 0.07, dashArray: '4 4' },
    separation_roundabout:{ label: 'Döner kavşak',     color: '#c026d3', weight: 1.8, opacity: 0.42, fillOpacity: 0.08, dashArray: null },
    inshore_traffic_zone: { label: 'Kıyı şeridi (ITZ)',  color: '#9d174d', weight: 1.2, opacity: 0.30, fillOpacity: 0.03, dashArray: '6 6' },
    precautionary_area:   { label: 'Dikkat bölgesi',   color: '#db2777', weight: 1.6, opacity: 0.38, fillOpacity: 0.05, dashArray: '8 5' },
  };

  const MIN_ZOOM = 9; // VesselFinder benzeri: sadece yeterince yakinlasinca goster
  const done = new Set();
  const seen = new Set();
  const inflight = new Map();
  let enabled = true;
  let showArrows = true;
  let endpointIdx = 0;
  let backoffUntil = 0;
  let moveTimer = null;
  let hudEl = null;

  const notify = (msg) => {
    if (typeof onNote === 'function') onNote(msg);
    updateHudStatus(msg);
  };

  function bearingDeg(a, b) {
    if (typeof legInfo === 'function') {
      return legInfo({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }).brg;
    }
    const toRad = (d) => (d * Math.PI) / 180;
    const toDeg = (r) => ((r * 180) / Math.PI + 360) % 360;
    const φ1 = toRad(a[0]), φ2 = toRad(b[0]);
    const Δλ = toRad(b[1] - a[1]);
    const y = Math.sin(Δλ) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
    return toDeg(Math.atan2(y, x));
  }

  function distMeters(a, b) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b[0] - a[0]);
    const dLon = toRad(b[1] - a[1]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function readCache(key) {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || Date.now() - parsed.ts > MEMORY_TTL_MS) {
        localStorage.removeItem(STORAGE_PREFIX + key);
        return null;
      }
      return Array.isArray(parsed.elements) ? parsed.elements : null;
    } catch {
      return null;
    }
  }

  function writeCache(key, elements) {
    try {
      localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({ ts: Date.now(), elements: elements.slice(0, 400) }));
    } catch {
      // Kota dolarsa eski TSS cache'lerini temizleyip bir kez dene
      try {
        Object.keys(localStorage)
          .filter((k) => k.startsWith(STORAGE_PREFIX))
          .slice(0, 8)
          .forEach((k) => localStorage.removeItem(k));
        localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({ ts: Date.now(), elements: elements.slice(0, 250) }));
      } catch { /* sessizce gec */ }
    }
  }

  function buildQuery(bbox) {
    const types = Object.keys(TYPE_META).join('|');
    return `[out:json][timeout:25];(` +
      `way["seamark:type"~"^(${types})$"](${bbox});` +
      `relation["seamark:type"~"^(${types})$"](${bbox});` +
      `);out geom tags;`;
  }

  async function fetchFromOverpass(query) {
    const attempts = OVERPASS_ENDPOINTS.length;
    for (let i = 0; i < attempts; i++) {
      const url = OVERPASS_ENDPOINTS[(endpointIdx + i) % attempts];
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 14000);
      try {
        const res = await fetch(url, {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: new URLSearchParams({ data: query }),
        });
        clearTimeout(timeout);
        if (res.status === 429 || res.status >= 500) {
          endpointIdx = (endpointIdx + i + 1) % attempts;
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        endpointIdx = (endpointIdx + i) % attempts;
        return Array.isArray(json?.elements) ? json.elements : [];
      } catch {
        clearTimeout(timeout);
        endpointIdx = (endpointIdx + i + 1) % attempts;
      }
    }
    throw new Error('Overpass unreachable');
  }

  function extractRings(el) {
    if (Array.isArray(el?.geometry) && el.geometry.length) {
      return [el.geometry.map((p) => [p.lat, p.lon])];
    }
    if (Array.isArray(el?.members)) {
      const rings = [];
      for (const m of el.members) {
        if (Array.isArray(m?.geometry) && m.geometry.length) {
          rings.push(m.geometry.map((p) => [p.lat, p.lon]));
        }
      }
      return rings;
    }
    return [];
  }

  function addLaneArrows(pts, color) {
    if (pts.length < 2) return;
    let acc = 0;
    const stepM = 6500; // ~3.5 deniz mili aralikla yon oku
    let nextAt = stepM * 0.45;
    let placed = 0;

    for (let i = 1; i < pts.length && placed < 8; i++) {
      const a = pts[i - 1], b = pts[i];
      const segLen = distMeters(a, b);
      if (segLen < 120) continue;
      while (nextAt <= acc + segLen && placed < 8) {
        const t = Math.max(0, Math.min(1, (nextAt - acc) / segLen));
        const lat = a[0] + (b[0] - a[0]) * t;
        const lon = a[1] + (b[1] - a[1]) * t;
        const brg = bearingDeg(a, b);
        L.marker([lat, lon], {
          interactive: false,
          zIndexOffset: -200,
          icon: L.divIcon({
            className: 'tssarrow',
            iconSize: [18, 18],
            html: `<div style="color:${color};opacity:.45;font-size:13px;line-height:18px;text-align:center;font-weight:700;text-shadow:0 0 2px rgba(255,255,255,.55);transform:rotate(${brg}deg)">▲</div>`,
          }),
        }).addTo(arrowLayer);
        placed++;
        nextAt += stepM;
      }
      acc += segLen;
    }
  }

  function drawElement(el) {
    const uid = `${el.type || 'w'}:${el.id}`;
    if (seen.has(uid)) return;
    const type = el?.tags?.['seamark:type'];
    const meta = TYPE_META[type];
    if (!meta) return;

    const rings = extractRings(el);
    if (!rings.length) return;
    seen.add(uid);

    const style = {
      interactive: false,
      color: meta.color,
      weight: meta.weight,
      opacity: meta.opacity,
      fillColor: meta.color,
      fillOpacity: meta.fillOpacity,
      dashArray: meta.dashArray,
    };

    for (const pts of rings) {
      if (pts.length < 2) continue;
      const closed = pts.length > 3 && pts[0][0] === pts.at(-1)[0] && pts[0][1] === pts.at(-1)[1];
      const shape = closed ? L.polygon(pts, style) : L.polyline(pts, style);
      shape.addTo(layer);

      if (type === 'separation_lane' && !closed) {
        addLaneArrows(pts, meta.color);
      }
    }
  }

  function ensureHud() {
    if (hudEl || !map?.getContainer) return;
    const container = map.getContainer();
    const el = document.createElement('div');
    el.className = 'tss-hud';
    el.style.cssText = [
      'position:absolute',
      'left:10px',
      'bottom:34px',
      'z-index:450',
      'display:flex',
      'align-items:center',
      'gap:6px',
      'padding:4px 8px',
      'border-radius:8px',
      'background:rgba(13,27,36,0.78)',
      'color:#f1f5f9',
      'font:11px/1.2 system-ui,-apple-system,sans-serif',
      'backdrop-filter:blur(4px)',
      'pointer-events:auto',
    ].join(';');
    el.innerHTML =
      `<span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:rgba(217,70,166,.55)"></span>` +
      `<b>TSS</b>` +
      `<span class="tss-st" style="opacity:.85">Hazır</span>` +
      `<button type="button" class="tss-arr-btn" style="margin-left:2px;padding:2px 6px;border:1px solid rgba(255,255,255,.25);border-radius:6px;background:transparent;color:#fff;font-size:10px;cursor:pointer">Oklar: Açık</button>`;
    container.appendChild(el);
    hudEl = el;

    const btn = el.querySelector('.tss-arr-btn');
    btn.onclick = () => {
      showArrows = !showArrows;
      btn.textContent = `Oklar: ${showArrows ? 'Açık' : 'Kapalı'}`;
      if (showArrows && enabled) {
        if (!map.hasLayer(arrowLayer)) arrowLayer.addTo(map);
      } else if (map.hasLayer(arrowLayer)) {
        map.removeLayer(arrowLayer);
      }
    };
  }

  function syncVisibility() {
    const show = enabled && map.getZoom() >= MIN_ZOOM;
    if (show) {
      if (!map.hasLayer(layer)) layer.addTo(map);
      if (showArrows) {
        if (!map.hasLayer(arrowLayer)) arrowLayer.addTo(map);
      } else if (map.hasLayer(arrowLayer)) {
        map.removeLayer(arrowLayer);
      }
    } else {
      if (map.hasLayer(layer)) map.removeLayer(layer);
      if (map.hasLayer(arrowLayer)) map.removeLayer(arrowLayer);
    }
  }

  function updateHudStatus(msg) {
    if (!hudEl) return;
    const st = hudEl.querySelector('.tss-st');
    if (!st) return;
    if (!enabled) {
      st.textContent = 'Kapalı';
      return;
    }
    if (map.getZoom() < MIN_ZOOM) {
      st.textContent = `Yakınlaş (z≥${MIN_ZOOM})`;
      return;
    }
    st.textContent = msg || `${seen.size} şerit`;
  }

  async function load() {
    ensureHud();
    syncVisibility();
    if (!enabled) {
      updateHudStatus('Kapalı');
      return;
    }
    if (map.getZoom() < MIN_ZOOM) {
      updateHudStatus(`Yakınlaş (z≥${MIN_ZOOM})`);
      return;
    }

    const b = map.getBounds().pad(0.2);
    const step = 1;
    const box = [
      Math.floor(b.getSouth() / step),
      Math.floor(b.getWest() / step),
      Math.ceil(b.getNorth() / step),
      Math.ceil(b.getEast() / step),
    ].map((v) => v * step);
    const key = box.join(',');

    if (done.has(key)) {
      updateHudStatus();
      return;
    }

    const cached = readCache(key);
    if (cached) {
      done.add(key);
      for (const el of cached) drawElement(el);
      notify('');
      return;
    }

    if (Date.now() < backoffUntil) {
      updateHudStatus('Beklemede');
      return;
    }

    if (inflight.has(key)) return inflight.get(key);

    const task = (async () => {
      updateHudStatus('Yükleniyor…');
      try {
        const elements = await fetchFromOverpass(buildQuery(key));
        done.add(key);
        writeCache(key, elements);
        for (const el of elements) drawElement(el);
        notify('');
      } catch {
        backoffUntil = Date.now() + 45000;
        notify('Ayrım şeritleri şu an alınamadı');
      } finally {
        inflight.delete(key);
      }
    })();

    inflight.set(key, task);
    return task;
  }

  const onMoveEnd = () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(load, 650);
  };

  map.on('zoomend', () => { syncVisibility(); updateHudStatus(); });
  map.on('moveend', onMoveEnd);
  load();

  return {
    toggle(v) {
      enabled = !!v;
      ensureHud();
      syncVisibility();
      if (enabled) {
        load();
      } else {
        updateHudStatus('Kapalı');
      }
    },
    setArrows(v) {
      showArrows = !!v;
      if (hudEl) {
        const btn = hudEl.querySelector('.tss-arr-btn');
        if (btn) btn.textContent = `Oklar: ${showArrows ? 'Açık' : 'Kapalı'}`;
      }
      syncVisibility();
    },
    clearCache() {
      done.clear();
      seen.clear();
      layer.clearLayers();
      arrowLayer.clearLayers();
      try {
        Object.keys(localStorage)
          .filter((k) => k.startsWith(STORAGE_PREFIX))
          .forEach((k) => localStorage.removeItem(k));
      } catch { /* sessizce gec */ }
      load();
    },
  };
}
