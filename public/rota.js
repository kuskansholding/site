// Otomatik rota planlayici: kalkis -> ara noktalar -> varis. app.js'teki pts'i doldurur,
// boylece hava, karsilastirma, kaydetme ve GPX aynen calisir.
let stops = [null, null], auto = null, routeReq = 0, closedGates = null;
const shortLon = (l) => ((l + 540) % 360) - 180;
const coordName = (p) => `${p.lat.toFixed(3)}, ${shortLon(p.lon).toFixed(3)}`;
const stopLetter = (i) => (i === 0 ? 'A' : i === stops.length - 1 ? 'B' : String(i));

function renderStops() {
  $('stops').innerHTML = stops.map((s, i) => `<div class="stop" data-i="${i}"><b>${stopLetter(i)}</b>` +
    `<input autocomplete="off" placeholder="${i === 0 ? 'Kalkış limanı' : i === stops.length - 1 ? 'Varış limanı' : 'Ara nokta'}" value="${esc(s?.name || '')}">` +
    (stops.length > 2 ? '<button title="Kaldır">×</button>' : '') + '<div class="sug" hidden></div></div>').join('');
  $('stops').querySelectorAll('.stop').forEach((row) => {
    const i = +row.dataset.i, input = row.querySelector('input'), sug = row.querySelector('.sug');
    let timer, seq = 0, items = [], sel = 0;
    const choose = (p) => { seq++; stops[i] = p; renderStops(); compute(true); };
    const show = () => {
      sug.innerHTML = items.map((p, k) => `<div class="${k === sel ? 'sel' : ''}">${esc(p.name)} <span class="hint">${esc(p.info)}</span></div>`).join('') || '<div>Bulunamadı. Haritaya tıklayarak da seçebilirsin.</div>';
      sug.hidden = false;
      [...sug.children].forEach((el, k) => (el.onmousedown = (e) => { e.preventDefault(); if (items[k]) choose(items[k]); }));
    };
    input.oninput = () => {
      clearTimeout(timer);
      stops[i] = null;
      const q = input.value.trim(), mine = ++seq;
      if (q.length < 2) { sug.hidden = true; return; }
      timer = setTimeout(async () => {
        let list = [];
        try {
          list = (await (await fetch('/api/ports?q=' + encodeURIComponent(q))).json()).ports.map((p) => ({ name: p.name, info: `${p.country} · ${p.code}`, lat: p.lat, lon: p.lon }));
          if (list.length < 3 && q.length > 2) { // listede olmayan yerler
            const g = await (await fetch('https://geocoding-api.open-meteo.com/v1/search?count=4&language=tr&name=' + encodeURIComponent(q))).json();
            list.push(...(g.results || []).map((r) => ({ name: r.name, info: `${r.country || ''} · yer`, lat: r.latitude, lon: r.longitude })));
          }
        } catch { /* arama servisi yoksa bos liste */ }
        if (mine !== seq) return;
        items = list; sel = 0; show();
      }, 250);
    };
    input.onkeydown = (e) => {
      if (sug.hidden || !items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length; show(); }
      if (e.key === 'Enter') choose(items[sel]);
      if (e.key === 'Escape') sug.hidden = true;
    };
    input.onblur = () => (sug.hidden = true);
    const del = row.querySelector('button');
    if (del) del.onclick = () => { stops.splice(i, 1); renderStops(); compute(true); };
  });
}

// Haritaya tiklaninca ilk bos alani doldur
function pickStop(p) {
  const i = stops.findIndex((s) => !s);
  if (i < 0) return false;
  stops[i] = { name: coordName(p), lat: p.lat, lon: p.lon };
  renderStops(); compute();
  return true;
}
function startFrom(s) {
  setRouteMode('auto');
  stops = [{ name: s.name || coordName(s), lat: s.lat, lon: s.lon }, null];
  openPanel('route'); renderStops(); compute();
}

async function compute(fit) {
  const mine = ++routeReq;
  auto = null; pts = [];
  if (stops.some((s) => !s)) { $('routeinfo').innerHTML = ''; return drawRoute(); }
  $('routeinfo').textContent = 'Rota hesaplanıyor…';
  drawRoute();
  const q = new URLSearchParams({ pts: stops.map((s) => `${s.lat},${s.lon}`).join(';'), eca: $('eca').value });
  if (closedGates) q.set('kapali', [...closedGates].join(','));
  let r;
  try { r = await (await fetch('/api/route?' + q)).json(); } catch { r = { error: 'Sunucuya ulaşılamıyor.' }; }
  if (mine !== routeReq) return;
  if (r.error) { $('routeinfo').innerHTML = `<p class="warn">${esc(r.error)}</p>`; return; }
  auto = r;
  pts = r.legs.flatMap((l, i) => (i ? l.pts.slice(1) : l.pts));
  drawRoute();
  if (fit && map) map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [innerWidth > 700 ? 410 : 20, 60], paddingBottomRight: [60, 60] });
}

const duration = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 1440)} gün ${Math.floor((m % 1440) / 60)} sa ${m % 60} dk`; };
function showInfo() {
  if (!auto) return;
  const speed = +$('speed').value, start = new Date($('depart').value).getTime(), h = auto.nm / speed;
  $('routeinfo').innerHTML = `<div class="card"><span class="big">${auto.nm.toFixed(0)} mil</span> <span class="hint">${(auto.nm * 1.852).toFixed(0)} km</span><dl>` +
    (speed > 0 ? `<dt>Süre (${speed} kn)</dt><dd>${duration(h)}</dd>` : '') +
    (speed > 0 && start ? `<dt>Tahmini varış</dt><dd>${when(start + h * HOUR)}</dd>` : '') +
    `<dt>ECA içinde (yaklaşık)</dt><dd>${auto.ecaNm.toFixed(0)} mil</dd><dt>Geçişler</dt><dd>${esc(auto.passed.join(', ') || 'Yok')}</dd></dl>` +
    '<div class="row"><button id="edit">Noktaları elle düzenle</button></div></div>' +
    '<p class="warn">Rota genel deniz yollarından hesaplanır; sığlık, su çekimi ve trafik ayrım şeritlerine göre denetlenmez. Kıyıya yakın yerlerde haritayı yakınlaştırıp kontrol et.</p>';
  $('edit').onclick = () => { const simple = simplify(pts, 0.008); setRouteMode('manual', simple); };
}

// app.js drawRoute() otomatik modda burayi cagirir
function drawAuto() {
  if (auto) auto.legs.forEach((leg, i) => {
    L.polyline(leg.pts, { color: '#fff', weight: 7, opacity: 0.8, interactive: false }).addTo(routeLayer);
    L.polyline(leg.pts, { color: '#1769e0', weight: 3.5, interactive: false }).addTo(routeLayer);
    // genis gorunmez cizgi: tutup surukleyerek ara nokta ekle
    L.polyline(leg.pts, { opacity: 0, weight: 16, bubblingMouseEvents: false }).on('mousedown', (e) => dragVia(e, i)).addTo(routeLayer);
  });
  stops.forEach((s, i) => {
    if (!s) return;
    const via = i > 0 && i < stops.length - 1;
    const m = L.marker(s, { draggable: true, zIndexOffset: 500, icon: L.divIcon({ className: 'wp', iconSize: [22, 22], html: `<div>${stopLetter(i)}</div>` }) })
      .bindTooltip(esc(s.name), { direction: 'top' })
      .on('dragend', (e) => { const ll = e.target.getLatLng(); stops[i] = { name: coordName({ lat: ll.lat, lon: ll.lng }), lat: ll.lat, lon: ll.lng }; renderStops(); compute(); })
      .addTo(routeLayer);
    if (via) m.on('contextmenu', () => { stops.splice(i, 1); renderStops(); compute(); });
  });
  renderTotals();
}
function dragVia(e, leg) {
  if (e.originalEvent.button) return;
  L.DomEvent.stop(e.originalEvent);
  const from = e.containerPoint;
  let ghost = null;
  map.dragging.disable();
  const move = (ev) => {
    if (!ghost && from.distanceTo(ev.containerPoint) < 5) return;
    if (ghost) ghost.setLatLng(ev.latlng);
    else ghost = L.marker(ev.latlng, { interactive: false, icon: midIcon() }).addTo(routeLayer);
  };
  const up = () => {
    map.off('mousemove', move);
    document.removeEventListener('mouseup', up);
    map.dragging.enable();
    if (!ghost) return;
    const ll = ghost.getLatLng();
    stops.splice(leg + 1, 0, { name: coordName({ lat: ll.lat, lon: ll.lng }), lat: ll.lat, lon: ll.lng });
    renderStops(); compute();
  };
  map.on('mousemove', move);
  document.addEventListener('mouseup', up);
}
// app.js renderTotals() otomatik modda burayi cagirir
function autoLegs() {
  $('total').innerHTML = '';
  if (!auto) { $('legs').innerHTML = ''; return; }
  showInfo();
  let cum = 0;
  $('legs').innerHTML = '<table><tr><th>Bacak</th><th>Mil</th><th>Toplam</th></tr>' + auto.legs.map((l, i) => {
    cum += l.nm;
    return `<tr><td>${stopLetter(i)} → ${stopLetter(i + 1)}</td><td>${l.nm.toFixed(1)}</td><td>${cum.toFixed(1)}</td></tr>`;
  }).join('') + '</table>';
}

// Douglas-Peucker: elle duzenleme icin nokta sayisini azalt (tolerans derece)
function simplify(line, tol) {
  if (line.length < 3) return line.slice();
  const a = line[0], b = line.at(-1), k = Math.cos((a.lat * Math.PI) / 180);
  const dx = (b.lon - a.lon) * k, dy = b.lat - a.lat, len = dx * dx + dy * dy;
  let far = 0, at = 0;
  for (let i = 1; i < line.length - 1; i++) {
    const px = (line[i].lon - a.lon) * k, py = line[i].lat - a.lat;
    const t = len ? Math.max(0, Math.min(1, (px * dx + py * dy) / len)) : 0;
    const d = Math.hypot(px - t * dx, py - t * dy);
    if (d > far) { far = d; at = i; }
  }
  if (far <= tol) return [a, b];
  return [...simplify(line.slice(0, at + 1), tol).slice(0, -1), ...simplify(line.slice(at), tol)];
}

function setRouteMode(m, manualPts) {
  const changed = routeMode !== m;
  routeMode = m;
  $('m-auto').classList.toggle('on', m === 'auto');
  $('m-manual').classList.toggle('on', m === 'manual');
  $('autobox').hidden = m !== 'auto';
  $('manualbox').hidden = m !== 'manual';
  setDrawing(tab === 'route' && m === 'manual');
  if (manualPts) pts = manualPts;
  else if (changed) pts = m === 'auto' && auto ? auto.legs.flatMap((l, i) => (i ? l.pts.slice(1) : l.pts)) : [];
  if (routeLayer && (changed || manualPts)) drawRoute();
}
const autoState = () => (routeMode === 'auto' && auto ? { auto, stops } : {});
function loadSaved(r) {
  if (r.auto) { routeReq++; setRouteMode('auto'); auto = r.auto; stops = r.stops; pts = r.pts; renderStops(); drawRoute(); }
  else { setRouteMode('manual', r.pts); }
}

$('m-auto').onclick = () => setRouteMode('auto');
$('m-manual').onclick = () => setRouteMode('manual');
$('addstop').onclick = () => { if (stops.length < 12) { stops.splice(stops.length - 1, 0, null); renderStops(); compute(); } };
$('swap').onclick = () => { stops.reverse(); renderStops(); compute(); };
$('newroute').onclick = () => { stops = [null, null]; renderStops(); compute(); };
$('eca').onchange = () => compute();
$('speed').addEventListener('input', showInfo);
$('depart').addEventListener('input', showInfo);
fetch('/api/gates').then((r) => r.json()).then(({ gates }) => {
  closedGates = new Set(gates.filter((g) => !g.acik).map((g) => g.id));
  $('gates').innerHTML = gates.map((g) => `<label><input type="checkbox" value="${g.id}" ${g.acik ? 'checked' : ''}>${esc(g.ad)}</label>`).join('');
  $('gates').onchange = (e) => { closedGates[e.target.checked ? 'delete' : 'add'](e.target.value); compute(); };
}).catch(() => {});
renderStops();
