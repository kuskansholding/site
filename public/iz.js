// Gemiye tiklayinca: gectigi yol (duz turuncu), varisa tahmini yol (kesik mavi), kalkis ve varis limani.
let voyageRun = 0;
async function showVoyage(s) {
  const mine = ++voyageRun;
  trackLayer.clearLayers();
  const box = document.createElement('div');
  box.id = 'voyage';
  box.className = 'card';
  box.textContent = 'Yolculuk yükleniyor…';
  $('p-ship').querySelector('h2').after(box);

  const q = new URLSearchParams({ mmsi: String(s.mmsi).padStart(9, '0'), lat: s.lat, lon: shortLon(s.lon), dest: destOf(s) || '' });
  let v;
  try { v = await (await fetch('/api/voyage?' + q)).json(); } catch { v = { error: 'Sunucuya ulaşılamıyor.' }; }
  if (mine !== voyageRun || selected?.mmsi !== s.mmsi || tab !== 'ship') return;

  // boylamlari geminin haritadaki yerine gore surekli tut (180 derece ve kaydirilmis harita)
  const anchor = s.lon - shift;
  const chain = (list) => { let prev = anchor; return list.map((p) => { prev += shortLon(p.lon - prev); return { ...p, lon: prev }; }); };
  // sunucu izi yoksa sayfa acikken biriktirdigimiz konumlar
  const recorded = v.track?.length > 1 ? v.track : (tracks.get(s.mmsi) || []).map(([lat, lon]) => ({ lat, lon }));
  const past = chain([...recorded, { lat: s.lat, lon: s.lon }].reverse()).reverse();
  const planned = v.route ? chain(v.route.pts) : [];
  const all = [...past, ...planned];

  // sinyal kesilen yerler ince noktali cizgi
  let seg = [];
  const solid = () => {
    if (seg.length < 2) return;
    L.polyline(seg, { color: '#fff', weight: 6, opacity: 0.8, interactive: false }).addTo(trackLayer);
    L.polyline(seg, { color: '#e8590c', weight: 3, interactive: false }).addTo(trackLayer);
  };
  past.forEach((p, i) => {
    if (p.gap && i) { solid(); L.polyline([past[i - 1], p], { color: '#e8590c', weight: 2, opacity: 0.6, dashArray: '2 7', interactive: false }).addTo(trackLayer); seg = []; }
    seg.push(p);
  });
  solid();
  past.forEach((p, i) => {
    if (!p.t || i % Math.ceil(past.length / 80)) return;
    L.circleMarker(p, { radius: 4, color: '#e8590c', weight: 2, fillColor: '#fff', fillOpacity: 1 })
      .bindTooltip(`${when(Date.parse(p.t))}${p.sog != null ? ` · ${p.sog} kn` : ''}`).addTo(trackLayer);
  });
  if (planned.length) L.polyline(planned, { color: '#1769e0', weight: 3, dashArray: '9 7', interactive: false }).addTo(trackLayer);

  const port = (p, list, label, color) => {
    const at = chain([p])[0];
    at.lon = list.length ? list.at(-1).lon + shortLon(p.lon - list.at(-1).lon) : at.lon;
    all.push(at);
    L.circleMarker(at, { radius: 8, color: '#fff', weight: 3, fillColor: color, fillOpacity: 1 })
      .bindTooltip(`${label}: ${esc(p.name)}`, { permanent: true, direction: 'top', className: 'leg', offset: [0, -6] }).addTo(trackLayer);
  };
  if (v.origin) port(v.origin, past.slice(0, 1), 'Kalkış', '#e8590c');
  if (v.destination) port(v.destination, planned.length ? planned : past, 'Varış', '#1769e0');

  const left = v.route?.nm, speed = s.sog > 1 ? s.sog : null;
  const rows = [
    ['Nereden', v.origin ? `${v.origin.name}${v.origin.source === 'iz' ? ' (izden tahmin)' : ''}` : 'Bilinmiyor'],
    ['Nereye', v.destination ? `${v.destination.name} (AIS: ${v.text})` : v.text ? `${v.text} (liman tanınamadı)` : 'Bildirilmemiş'],
    ['Geminin ETA’sı', v.eta ? `${v.eta} UTC` : null],
    ['Kalan yol', left ? `${left.toFixed(0)} mil` : null],
    ['Bu hızla varış', left && speed ? when(Date.now() + (left / speed) * HOUR) : null],
  ].filter((r) => r[1]);
  box.innerHTML = `<dl>${rows.map(([k, x]) => `<dt>${k}</dt><dd>${esc(x)}</dd>`).join('')}</dl>` +
    `<p class="hint"><span class="key"></span>Geçtiği yol (son 7 gün) &nbsp; <span class="key plan"></span>Tahmini rota</p>` +
    (v.error ? `<p class="warn">Geçmiş iz alınamadı: ${esc(v.error)}.</p>` : past.length < 3 ? '<p class="hint">Bu gemi için kayıtlı geçmiş konum yok denecek kadar az.</p>' : '') +
    '<div class="row"><button id="fitvoyage">Tüm yolculuğu göster</button></div>' +
    '<p class="hint">Varış yeri mürettebatın AIS’e yazdığıdır. Tahmini rota geminin gerçek planı değil, en kısa deniz yoludur.</p>';
  $('fitvoyage').onclick = () => map.fitBounds(L.latLngBounds(all), { paddingTopLeft: [innerWidth > 700 ? 410 : 20, 60], paddingBottomRight: [60, 60] });
}
