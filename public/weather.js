// Hava verisi + haritada renkli katman ve akan ruzgar cizgileri
const SCALES = {
  wind: { unit: 'knot', stops: [[0, [78, 110, 168]], [6, [52, 150, 172]], [11, [62, 165, 112]], [16, [136, 178, 62]], [21, [222, 176, 40]], [27, [224, 112, 44]], [34, [200, 50, 70]], [45, [140, 40, 130]], [60, [80, 30, 100]]] },
  wave: { unit: 'metre', stops: [[0, [96, 150, 196]], [0.5, [50, 160, 184]], [1, [56, 164, 128]], [1.5, [142, 176, 66]], [2, [222, 176, 40]], [3, [224, 108, 44]], [4, [198, 46, 72]], [6, [140, 40, 130]], [9, [80, 30, 100]]] },
};
SCALES.gust = SCALES.wind;
SCALES.swell = SCALES.wave;

function colorOf(mode, v) {
  const st = SCALES[mode].stops;
  let i = 1;
  while (i < st.length - 1 && v > st[i][0]) i++;
  const [a, ca] = st[i - 1], [b, cb] = st[i], f = Math.max(0, Math.min(1, (v - a) / (b - a)));
  return ca.map((c, k) => c + (cb[k] - c) * f);
}

const WX_TTL_MS = 60 * 60 * 1000; // 60 dk (429 onleme)
const WX_BACKOFF_MS = 60 * 1000; // 429 sonrasi 60 sn bekleme
const WX_STORAGE_PREFIX = 'rotadalga_wx_v4_';
const cache = new Map();
const inflight = new Map();
const backoffUntil = { sea: 0, air: 0 };

function snapCoord(v, step = 0.25) {
  return (Math.round(v / step) * step).toFixed(2);
}

function readWxStorage(key) {
  try {
    const raw = localStorage.getItem(WX_STORAGE_PREFIX + key);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (!p || !Array.isArray(p.data) || !p.data.length) return null;
    return p;
  } catch { return null; }
}

function writeWxStorage(key, data) {
  try {
    if (!Array.isArray(data) || !data.length) return;
    localStorage.setItem(WX_STORAGE_PREFIX + key, JSON.stringify({ at: Date.now(), data }));
  } catch { /* kota doluysa sessizce gec */ }
}

function normalizeHourly(d) {
  const arr = Array.isArray(d) ? d : [d];
  return arr
    .map((x) => x?.hourly)
    .filter((h) => h && Array.isArray(h.time) && h.time.length);
}

async function fetchHours(kind, points, opts = {}) {
  const step = opts.step ?? 0.25;
  const days = opts.days ?? 7;
  const lat = points.map((p) => snapCoord(p.lat, step)).join(',');
  const lon = points.map((p) => snapCoord((((p.lon + 540) % 360) - 180), step)).join(',');
  const key = `${kind}:${days}:${lat}:${lon}`;
  const now = Date.now();

  const mem = cache.get(key) || (days < 7 ? cache.get(`${kind}:7:${lat}:${lon}`) : null);
  if (mem && now - mem.at < WX_TTL_MS) return mem.data;

  const disk = !mem ? (readWxStorage(key) || (days < 7 ? readWxStorage(`${kind}:7:${lat}:${lon}`) : null)) : null;
  const fallback = mem || disk;
  if (disk) cache.set(key, disk);
  if (disk && now - disk.at < WX_TTL_MS) return disk.data;

  if (now < backoffUntil[kind]) {
    if (fallback) return fallback.data;
    const left = Math.ceil((backoffUntil[kind] - now) / 1000);
    throw new Error(`Hava servisi istek sınırı doldu (${left} sn bekle).`);
  }

  if (inflight.has(key)) return inflight.get(key);

  const baseUrl = kind === 'sea'
    ? `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lon}&hourly=wave_height,wave_direction,wave_period,swell_wave_height,swell_wave_direction,swell_wave_period`
    : `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn`;

  const task = (async () => {
    try {
      const r = await fetch(`${baseUrl}&forecast_days=${days}&timeformat=unixtime`, { signal: AbortSignal.timeout(15000) });
      if (r.status === 429) {
        backoffUntil[kind] = Date.now() + WX_BACKOFF_MS;
        if (fallback) return fallback.data;
        throw new Error('Hava servisi istek sınırı doldu, biraz bekle.');
      }
      if (!r.ok) {
        if (fallback) return fallback.data;
        throw new Error('Hava servisi hata verdi (' + r.status + ')');
      }
      const d = await r.json();
      const data = normalizeHourly(d);
      if (!data.length) {
        if (fallback) return fallback.data;
        throw new Error('Hava verisi boş döndü.');
      }
      const entry = { at: Date.now(), data };
      cache.set(key, entry);
      if (cache.size > 120) cache.delete(cache.keys().next().value);
      writeWxStorage(key, data);
      return data;
    } catch (e) {
      if (fallback) return fallback.data;
      throw e;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}

async function weather(points) {
  const CHUNK = 45;
  const out = [];
  for (let i = 0; i < points.length; i += CHUNK) {
    const slice = points.slice(i, i + CHUNK);
    const [seaRes, airRes] = await Promise.allSettled([
      fetchHours('sea', slice, { step: 0.25 }),
      fetchHours('air', slice, { step: 0.25 }),
    ]);
    const sea = seaRes.status === 'fulfilled' ? seaRes.value : null;
    const air = airRes.status === 'fulfilled' ? airRes.value : null;
    if (!sea && !air) {
      throw seaRes.reason || airRes.reason || new Error('Hava servisi istek sınırı doldu, biraz bekle.');
    }
    for (let j = 0; j < slice.length; j++) {
      out.push({ sea: sea?.[j] || sea?.[0] || null, air: air?.[j] || air?.[0] || null });
    }
  }
  return out;
}

function pickHour(h, key, ms) {
  if (!h || !Array.isArray(h.time) || !h.time.length) return null;
  const target = ms / 1000;
  let bestIdx = 0;
  let bestDiff = Math.abs(h.time[0] - target);
  for (let i = 1; i < h.time.length; i++) {
    const diff = Math.abs(h.time[i] - target);
    if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
  }
  return h[key]?.[bestIdx] ?? null;
}

function atTime(w, ms) {
  return {
    wave: pickHour(w?.sea, 'wave_height', ms),
    per: pickHour(w?.sea, 'wave_period', ms),
    wdir: pickHour(w?.sea, 'wave_direction', ms),
    swell: pickHour(w?.sea, 'swell_wave_height', ms),
    sper: pickHour(w?.sea, 'swell_wave_period', ms),
    sdir: pickHour(w?.sea, 'swell_wave_direction', ms),
    wind: pickHour(w?.air, 'wind_speed_10m', ms),
    dir: pickHour(w?.air, 'wind_direction_10m', ms),
    gust: pickHour(w?.air, 'wind_gusts_10m', ms),
  };
}

const NX = 5, NY = 4;
function createWeatherLayer(map, onTime) {
  const pane = map.getContainer();
  const make = (z) => {
    const c = document.createElement('canvas');
    c.style.cssText = `position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:${z}`;
    pane.appendChild(c);
    return c;
  };
  const field = make(350), flow = make(360);
  let mode = '', grid = null, hour = Date.now(), run = 0, frame = 0, timer, land = null, parts = [];
  fetch('https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/land-10m.json').then((r) => r.json())
    .then((t) => { land = topojson.feature(t, t.objects.land); draw(); }).catch(() => {});

  const size = () => { const s = map.getSize(); for (const c of [field, flow]) if (c.width !== s.x || c.height !== s.y) { c.width = s.x; c.height = s.y; } return s; };
  const clear = () => { for (const c of [field, flow]) c.getContext('2d').clearRect(0, 0, c.width, c.height); };

  const isSeaMode = (m) => m === 'wave' || m === 'swell';
  let loadedDays = 3;

  async function load(forceDays) {
    const mine = ++run;
    if (!mode) return;
    const needDays = forceDays || (hour - Date.now() > 60 * 3600 * 1000 ? 7 : 3);
    const s = size(), points = [];
    for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
      const ll = map.containerPointToLatLng([(s.x * x) / (NX - 1), (s.y * y) / (NY - 1)]);
      points.push({ lat: Math.max(-78, Math.min(80, ll.lat)), lon: ll.lng });
    }
    onTime('Hava alınıyor…');
    const kind = isSeaMode(mode) ? 'sea' : 'air';
    try {
      const data = await fetchHours(kind, points, { step: 1.5, days: needDays });
      if (mine !== run) return;
      loadedDays = needDays;
      grid = { kind, data };
      draw();
    } catch (e) { if (mine === run) onTime(e.message); }
  }

  let values = [];
  function sample(x, y) {
    const gx = Math.max(0, Math.min(NX - 1.001, (x / flow.width) * (NX - 1))), gy = Math.max(0, Math.min(NY - 1.001, (y / flow.height) * (NY - 1)));
    const x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0;
    let v = 0, u = 0, w = 0, sum = 0;
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const c = values[(y0 + dy) * NX + x0 + dx], k = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy);
      if (c) { v += c.v * k; u += c.u * k; w += c.w * k; sum += k; }
    }
    return sum > 0.02 ? { v: v / sum, u: u / sum, w: w / sum } : null;
  }

  function draw() {
    clear();
    if (!mode || !grid || (grid.kind === 'sea') !== isSeaMode(mode)) return;
    onTime(null);
    const [vk, dk] = mode === 'wave'
      ? ['wave_height', 'wave_direction']
      : mode === 'swell'
        ? ['swell_wave_height', 'swell_wave_direction']
        : [mode === 'gust' ? 'wind_gusts_10m' : 'wind_speed_10m', 'wind_direction_10m'];
    values = grid.data.map((h) => {
      const v = pickHour(h, vk, hour), d = pickHour(h, dk, hour);
      if (v == null || d == null) return null;
      const to = ((d + 180) * Math.PI) / 180;
      return { v, u: Math.sin(to), w: -Math.cos(to) };
    });
    const s = size(), small = document.createElement('canvas'), W = 220, H = 150;
    small.width = W; small.height = H;
    const sctx = small.getContext('2d'), img = sctx.createImageData(W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const c = sample((x / (W - 1)) * s.x, (y / (H - 1)) * s.y);
      if (c) img.data.set([...colorOf(mode, c.v), 255], (y * W + x) * 4);
    }
    sctx.putImageData(img, 0, 0);
    const ctx = field.getContext('2d');
    ctx.globalAlpha = 0.68;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, 0, 0, s.x, s.y);
    ctx.globalAlpha = 1;
    if (land) drawLand(ctx, isSeaMode(mode));
  }

  function drawLand(ctx, cut) {
    const b = map.getBounds().pad(0.2);
    ctx.beginPath();
    const shifts = [-360, 0, 360].filter((k) => b.getEast() >= -180 + k && b.getWest() <= 180 + k);
    for (const f of land.features) {
      const g = f.geometry;
      for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) {
        const r = poly[0];
        if (!r.box) r.box = r.reduce((m, [x, y]) => [Math.min(m[0], x), Math.min(m[1], y), Math.max(m[2], x), Math.max(m[3], y)], [999, 999, -999, -999]);
        for (const k of shifts) {
          if (r.box[0] + k > b.getEast() || r.box[2] + k < b.getWest() || r.box[1] > b.getNorth() || r.box[3] < b.getSouth()) continue;
          for (const ring of poly) {
            let px = null;
            for (const [x, y] of ring) {
              const p = map.latLngToContainerPoint([y, x + k]);
              if (px && Math.abs(p.x - px.x) < 1 && Math.abs(p.y - px.y) < 1) continue;
              ctx[px ? 'lineTo' : 'moveTo'](p.x, p.y);
              px = p;
            }
            ctx.closePath();
          }
        }
      }
    }
    if (cut) {
      ctx.save(); ctx.globalCompositeOperation = 'destination-out'; ctx.fill('evenodd'); ctx.restore();
    }
    ctx.strokeStyle = '#12303a'; ctx.lineWidth = 0.8; ctx.stroke();
  }

  let lastFrame = 0;
  function animate(now = 0) {
    frame = requestAnimationFrame(animate);
    if (document.hidden || !values.length) return;
    if (now - lastFrame < 42) return; // ~24 FPS (akici ama dusuk CPU/GPU)
    lastFrame = now;
    const ctx = flow.getContext('2d'), W = flow.width, H = flow.height;
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = 'rgba(0,0,0,0.88)';
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    for (const p of parts) {
      const c = sample(p.x, p.y);
      if (--p.life < 0 || !c || p.x < 0 || p.y < 0 || p.x > W || p.y > H) { Object.assign(p, spawn()); continue; }
      const step = isSeaMode(mode) ? 0.4 + Math.min(c.v, 6) * 0.3 : 0.5 + Math.min(c.v, 50) * 0.11;
      ctx.moveTo(p.x, p.y);
      p.x += c.u * step; p.y += c.w * step;
      ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }

  const spawn = () => ({ x: Math.random() * flow.width, y: Math.random() * flow.height, life: 25 + Math.random() * 55 });
  const reset = () => { parts = Array.from({ length: Math.min(850, Math.round((flow.width * flow.height) / 1400)) }, spawn); };

  map.on('movestart zoomstart', () => { clear(); values = []; });
  map.on('moveend', () => { if (!mode) return; clearTimeout(timer); draw(); grid = null; values = []; clear(); timer = setTimeout(() => load().then(reset), 2000); });
  return {
    setMode(m) {
      const prevKind = isSeaMode(mode) ? 'sea' : 'air';
      const nextKind = isSeaMode(m) ? 'sea' : 'air';
      mode = m;
      cancelAnimationFrame(frame);
      if (!m) { grid = null; values = []; clear(); run++; return; }
      size(); reset(); animate();
      // Ayni veri turunde (orn. Ruzgar <-> Ani ruzgar veya Dalga <-> Olu dalga) tekrar API istegi atma!
      if (grid && grid.kind === nextKind && prevKind === nextKind) {
        draw();
      } else {
        grid = null; values = []; clear(); run++;
        load();
      }
    },
    setTime(ms) {
      hour = ms;
      if (mode && ms - Date.now() > 60 * 3600 * 1000 && loadedDays < 7) {
        load(7);
      } else {
        draw();
      }
    },
  };
}
