// Gemiye tiklayinca: gectigi yol (sade duz turuncu), varisa tahmini yol (sade kesik mavi), kalkis ve varis limani.
let voyageRun = 0;
let voyageFocusState = null;

function setVoyageFocus(active) {
  document.body.classList.toggle('voyage-focus', !!active);
  if (active) {
    if (!voyageFocusState) {
      const savedMarkers = [];
      markers.forEach((m, id) => {
        savedMarkers.push([id, m.options?.opacity ?? 1]);
      });
      voyageFocusState = {
        routeOpacity: routeLayer?.options?.opacity,
        wxOpacity: wxLayer?.options?.opacity,
        seamarksOpacity: seamarks?.options?.opacity,
        vfBaseOpacity: vfBaseLayer?.options?.opacity,
        markers: savedMarkers,
      };
    }
    if (routeLayer && typeof routeLayer.setStyle === 'function') {
      try { routeLayer.setStyle({ opacity: 0.14, fillOpacity: 0.08 }); } catch {}
    }
    if (wxLayer && typeof wxLayer.setStyle === 'function') {
      try { wxLayer.setStyle({ opacity: 0.14, fillOpacity: 0.08 }); } catch {}
    }
    seamarks?.setOpacity?.(0.2);
    vfBaseLayer?.setOpacity?.(0.45);
    markers.forEach((m, id) => {
      if (selected?.mmsi === id) {
        m.setOpacity?.(1);
      } else {
        m.setOpacity?.(0.16);
      }
    });
  } else if (voyageFocusState) {
    const st = voyageFocusState;
    voyageFocusState = null;
    if (routeLayer && typeof routeLayer.setStyle === 'function') {
      try { routeLayer.setStyle({ opacity: st.routeOpacity ?? 1, fillOpacity: 0.2 }); } catch {}
    }
    if (wxLayer && typeof wxLayer.setStyle === 'function') {
      try { wxLayer.setStyle({ opacity: st.wxOpacity ?? 1, fillOpacity: 1 }); } catch {}
    }
    if (st.seamarksOpacity != null) seamarks?.setOpacity?.(st.seamarksOpacity);
    if (st.vfBaseOpacity != null) vfBaseLayer?.setOpacity?.(st.vfBaseOpacity);
    const savedMap = new Map(st.markers);
    markers.forEach((m, id) => {
      m.setOpacity?.(savedMap.has(id) ? savedMap.get(id) : 1);
    });
  }
}

function sanitizeTrack(list, anchor) {
  let prevLon = anchor;
  const out = [];
  for (const p of list) {
    if (p == null || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    if (Math.abs(p.lat) > 90) continue;
    const lon = prevLon + shortLon(p.lon - prevLon);
    if (out.length) {
      const last = out.at(-1);
      const d = legInfo(last, { lat: p.lat, lon }).dist;
      // Ardindan gelen cok yakin/ayni noktalari ayikla (cizgi yogunlugunu azaltir)
      if (d < 0.05 && !p.gap) continue;
      // Zaman damgasi varsa bariz hatali ziplamalari (10 dk icinde > 150 mil) suz
      if (last.t && p.t) {
        const dtHrs = (Date.parse(p.t) - Date.parse(last.t)) / HOUR;
        if (dtHrs > 0 && dtHrs < 0.25 && d > 150) continue;
      }
    }
    out.push({ ...p, lon });
    prevLon = lon;
  }
  return out;
}

async function showVoyage(s) {
  const mine = ++voyageRun;
  setVoyageFocus(false);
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

  const anchor = s.lon - shift;
  const recorded = v.track?.length > 1 ? v.track : (tracks.get(s.mmsi) || []).map(([lat, lon]) => ({ lat, lon }));
  const past = sanitizeTrack([...recorded, { lat: s.lat, lon: s.lon }], anchor);

  const planned = [];
  if (v.route?.pts?.length) {
    let prevLon = past.length ? past.at(-1).lon : anchor;
    for (const p of v.route.pts) {
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
      prevLon += shortLon(p.lon - prevLon);
      planned.push({ lat: p.lat, lon: prevLon });
    }
  }

  const boundsPts = [];

  // Geldiği yol: sade düz turuncu çizgi (sinyal boşlukları ince kesikli)
  let seg = [];
  const flushSolid = () => {
    if (seg.length > 1) {
      L.polyline(seg, { color: '#e8590c', weight: 4.5, opacity: 1, interactive: false }).addTo(trackLayer);
      boundsPts.push(...seg);
    }
  };
  for (let i = 0; i < past.length; i++) {
    const p = past[i];
    if (p.gap && seg.length) {
      flushSolid();
      const prev = seg.at(-1);
      L.polyline([prev, p], { color: '#e8590c', weight: 3, opacity: 0.7, dashArray: '4 6', interactive: false }).addTo(trackLayer);
      seg = [p];
    } else {
      seg.push(p);
    }
  }
  flushSolid();

  // Gideceği yol: sade kesikli mavi çizgi
  if (planned.length > 1) {
    L.polyline(planned, { color: '#1769e0', weight: 4.5, opacity: 1, dashArray: '8 6', interactive: false }).addTo(trackLayer);
    boundsPts.push(...planned);
  }

  // Kalkış ve varış noktaları (sade işaret + hover tooltip)
  const addPortPin = (p, refList, label, color) => {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return;
    const baseLon = refList.length ? refList.at(-1).lon : anchor;
    const at = { lat: p.lat, lon: baseLon + shortLon(p.lon - baseLon) };
    boundsPts.push(at);
    L.circleMarker(at, { radius: 6.5, color: '#fff', weight: 2.5, fillColor: color, fillOpacity: 1 })
      .bindTooltip(`${label}: ${esc(p.name)}`, { direction: 'top', offset: [0, -4] })
      .addTo(trackLayer);
  };
  if (v.origin) addPortPin(v.origin, past.slice(0, 1), 'Kalkış', '#e8590c');
  if (v.destination) addPortPin(v.destination, planned.length ? planned : past, 'Varış', '#1769e0');

  const hasVoyageData = !v.error && (past.length > 1 || planned.length > 1 || !!v.origin || !!v.destination);
  setVoyageFocus(hasVoyageData);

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
  $('fitvoyage').onclick = () => {
    if (!boundsPts.length) return;
    map.fitBounds(L.latLngBounds(boundsPts), { paddingTopLeft: [innerWidth > 700 ? 410 : 20, 60], paddingBottomRight: [60, 60] });
  };
}
