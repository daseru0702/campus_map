/* global L */
// Leaflet 지도와 지도 위 표시 요소(경로, 대여소, 버스, 내 위치)
import { CAMPUS, BUILDINGS, toLatLng } from './data.js';
import { nodeById, routePoints } from './graph.js';
import { stations, dockedAt } from './sim.js';

const ll = (p) => toLatLng(p.x, p.y);
// 진행 방향 화살표 사이 간격 (화면 px) — 확대 수준이 바뀌어도 화면에서 같은 간격
const ARROW_GAP_PX = 70;

// 경로 한 구간(leg)을 거리로 자를 수 있게 준비: 좌표, 누적 거리, 보행로·계단 구간의 [시작, 끝] 거리
function prepLeg(l) {
  const pts = routePoints(l);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const marks = [];
  let at = 0;
  for (const e of l.edges) {
    if (l.mode === 'walk' && !e.bike) {
      const cls = e.kind === 'steps' ? 'r-steps' : 'r-footway';
      const prev = marks.at(-1);
      // 이어지는 같은 종류 간선은 한 구간으로 (계단 표시가 여러 개 겹치지 않게)
      if (prev?.cls === cls && Math.abs(prev.to - at) < 0.01) prev.to = at + e.length;
      else marks.push({ cls, from: at, to: at + e.length });
    }
    at += e.length;
  }
  return { mode: l.mode, pts, cum, length: cum.at(-1), marks };
}
// 거리 d 지점의 좌표와 그 구간의 방향(라디안, 화면 기준: x 동쪽, y 남쪽)
function pointAt(leg, d) {
  const { pts, cum } = leg;
  let i = 1;
  while (i < pts.length - 1 && cum[i] < d) i++;
  const a = pts[i - 1], b = pts[i] ?? a;
  const seg = cum[i] - cum[i - 1];
  const r = seg ? Math.max(0, Math.min(1, (d - cum[i - 1]) / seg)) : 0;
  return { x: a.x + (b.x - a.x) * r, y: a.y + (b.y - a.y) * r, angle: Math.atan2(b.y - a.y, b.x - a.x) };
}
// [from, to] 거리 구간의 좌표 목록
function slice(leg, from, to = leg.length) {
  if (to - from < 0.01) return [];
  const out = [pointAt(leg, from)];
  leg.pts.forEach((p, i) => {
    if (leg.cum[i] > from && leg.cum[i] < to) out.push(p);
  });
  out.push(pointAt(leg, to));
  return out.map(ll);
}
const onSteps = (leg, d, pad = 0) => leg.marks.some((m) => m.cls === 'r-steps' && d > m.from - pad && d < m.to + pad);
// 계단 구간 가운데에 붙는 표시 (확대 수준과 상관없이 보이게)
const stairsIcon = L.divIcon({
  className: 'stairs-wrap',
  html: '<div class="stairs-badge" title="계단"><svg viewBox="0 0 16 16"><path d="M2 13 H5.5 V9.5 H9 V6 H12.5 V2.5 H14"/></svg></div>',
  iconSize: [22, 22],
});
// 안내 중 지도를 직접 움직이면 이 시간 동안은 내 위치로 되돌아가지 않는다
const FREE_LOOK_MS = 3000;

export function createMap(el, handlers) {
  const map = L.map(el, { zoomControl: false, zoomSnap: 0.5 });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · 높이: 국토지리정보원',
  }).addTo(map);

  const boundary = CAMPUS.boundary.map(([x, y]) => toLatLng(x, y));
  const campusBounds = L.latLngBounds(boundary);
  L.polygon(boundary, { className: 'campus-boundary', interactive: false }).addTo(map);
  const fitCampus = () => map.fitBounds(campusBounds, { padding: [12, 12] });
  fitCampus();
  // 레이아웃(그리드)이 확정된 뒤 크기를 다시 계산해야 처음 확대 수준이 맞는다
  requestAnimationFrame(() => {
    map.invalidateSize();
    fitCampus();
  });

  // 확대/축소, 캠퍼스 전체 보기, 내 위치 — 엄지로 누르기 쉬운 오른쪽 아래
  const Controls = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd() {
      const box = L.DomUtil.create('div', 'map-ctl');
      box.innerHTML = `
        <button data-z="in" aria-label="확대">＋</button>
        <button data-z="out" aria-label="축소">－</button>
        <button data-z="fit" aria-label="캠퍼스 전체 보기" title="캠퍼스 전체 보기">⤢</button>
        <button data-z="me" aria-label="내 위치로" title="내 위치 (GPS)">◎</button>`;
      L.DomEvent.disableClickPropagation(box);
      box.addEventListener('click', (e) => {
        const z = e.target.closest('button')?.dataset.z;
        if (z !== 'me') touched();
        if (z === 'in') map.zoomIn();
        if (z === 'out') map.zoomOut();
        if (z === 'fit') fitCampus();
        if (z === 'me') handlers.onLocate();
      });
      return box;
    },
  });
  const controls = new Controls().addTo(map);
  const meBtn = controls.getContainer().querySelector('[data-z="me"]');

  // 사용자가 지도를 둘러보는 중인지 (끌기, 휠/핀치 확대, 더블클릭, 버튼)
  let lastTouch = 0;
  const touched = () => {
    lastTouch = Date.now();
  };
  const browsing = () => Date.now() - lastTouch < FREE_LOOK_MS;
  let wasFree = false;
  let glidingUntil = 0;
  map.on('dragstart drag', touched);
  el.addEventListener('wheel', touched, { passive: true });
  el.addEventListener('dblclick', touched);
  el.addEventListener('touchmove', (e) => e.touches.length > 1 && touched(), { passive: true });

  const routeLayer = L.layerGroup().addTo(map);
  // 진행 방향 화살표 (경로선 위의 작은 꺾쇠)
  const arrowLayer = L.layerGroup().addTo(map);
  let route = null; // { legs: [prepLeg + 그린 선], legIndex, travelled }
  let arrows = [];  // [{ legIndex, d, marker }]
  function drawArrows() {
    arrowLayer.clearLayers();
    arrows = [];
    if (!route) return;
    // 화면 70px 가 몇 m 인지 (지도는 북쪽이 위, 내부 좌표는 미터)
    const o = map.latLngToLayerPoint(ll({ x: 0, y: 0 }));
    const pxPerM = map.latLngToLayerPoint(ll({ x: 100, y: 0 })).distanceTo(o) / 100;
    const gap = ARROW_GAP_PX / (pxPerM || 1);
    route.legs.forEach((leg, li) => {
      for (let d = gap / 2; d < leg.length - gap / 4; d += gap) {
        if (onSteps(leg, d, 4)) continue; // 계단 위에는 꺾쇠를 그리지 않음 (계단 무늬가 가려지지 않게)
        const p = pointAt(leg, d);
        const deg = (p.angle * 180) / Math.PI;
        const marker = L.marker(ll(p), {
          icon: L.divIcon({
            className: 'r-arrow-wrap',
            html: `<svg class="r-arrow" viewBox="0 0 14 14" style="transform:rotate(${deg.toFixed(1)}deg)"><path d="M4.5 2.5 L10 7 L4.5 11.5"/></svg>`,
            iconSize: [14, 14],
          }),
          interactive: false,
          keyboard: false,
        });
        arrows.push({ legIndex: li, d, marker });
      }
    });
    trimArrows();
  }
  function trimArrows() {
    for (const a of arrows) {
      const passed = a.legIndex < route.legIndex || (a.legIndex === route.legIndex && a.d < route.travelled + 3);
      if (passed) arrowLayer.removeLayer(a.marker);
      else if (!arrowLayer.hasLayer(a.marker)) a.marker.addTo(arrowLayer);
    }
  }
  map.on('zoomend', drawArrows);
  const busLayer = L.layerGroup();
  const shuttleLayer = L.layerGroup();

  // 건물(목적지)
  for (const b of BUILDINGS) {
    L.circleMarker(ll(b), { radius: 6, className: 'bld' })
      .bindTooltip(b.name, { direction: 'top', offset: [0, -6] })
      .on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        handlers.onBuilding(b);
      })
      .addTo(map);
  }

  // 대여소
  const stationMarkers = {};
  for (const s of stations) {
    stationMarkers[s.id] = L.marker(ll(s), {
      icon: L.divIcon({ className: 'stn-wrap', html: '<div class="stn"><b></b></div>', iconSize: [30, 30] }),
      zIndexOffset: 500,
    })
      .bindTooltip(s.name, { direction: 'top', offset: [0, -14] })
      .on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        handlers.onStation(s);
      })
      .addTo(map);
  }

  // 주변 버스 정류장 (버스 탭을 열었을 때만 표시)
  const busStopMarkers = {};
  // 교내 셔틀 정류장과 도는 길 (셔틀 탭을 열었을 때만 표시)
  const shuttleMarkers = {};

  // 내 위치: 경로선·화살표·대여소보다 위에 그리도록 전용 층(pane)에 둔다 (마커 층 600, 툴팁 650)
  map.createPane('mePane').style.zIndex = 640;
  const meOpts = { pane: 'mePane', interactive: false };
  const meAcc = L.circle(ll({ x: 0, y: 0 }), { ...meOpts, radius: 0, className: 'me-acc' }).addTo(map);
  const meHalo = L.circleMarker(ll({ x: 0, y: 0 }), { ...meOpts, radius: 18, className: 'me-halo' }).addTo(map);
  const meDot = L.circleMarker(ll({ x: 0, y: 0 }), { ...meOpts, radius: 8, className: 'me' }).addTo(map);

  map.on('click', (ev) => handlers.onMapClick(ev.latlng));

  return {
    map,
    fitCampus,
    invalidate: () => map.invalidateSize(),
    focus(p, zoom = 18) {
      lastTouch = 0;
      wasFree = false;
      meBtn.classList.remove('free');
      map.setView(ll(p), Math.max(map.getZoom(), zoom));
    },
    // 내 위치를 가운데에 두고 따라가기. 둘러보는 중이면 멈추고, 입력이 없으면 부드럽게 돌아온다
    follow(p) {
      const free = browsing();
      meBtn.classList.toggle('free', free);
      if (free) {
        wasFree = true;
        return;
      }
      if (wasFree) {
        wasFree = false;
        glidingUntil = Date.now() + 600;
        return map.panTo(ll(p), { duration: 0.5 });
      }
      if (Date.now() < glidingUntil) return;
      map.setView(ll(p), map.getZoom(), { animate: false });
    },
    stopFollow() {
      meBtn.classList.remove('free');
    },
    setLocating(on) {
      el.classList.toggle('locating', on);
    },

    // 경로 그리기. 안내 중에는 setProgress 로 이미 지나간 부분을 지운다
    drawRoute(plan, destNode) {
      routeLayer.clearLayers();
      arrowLayer.clearLayers();
      route = null;
      if (!plan) return;
      const legs = plan.legs.map((l) => {
        const leg = prepLeg(l);
        const all = slice(leg, 0);
        leg.casing = L.polyline(all, { className: `r-casing ${leg.mode}`, interactive: false }).addTo(routeLayer);
        leg.line = L.polyline(all, { className: leg.mode === 'bike' ? 'r-bike' : 'r-walk', interactive: false }).addTo(routeLayer);
        // 보행로·계단 구간은 경로에 포함됐을 때만 따로 강조.
        // 계단은 흰 바탕 위에 가로 칸(사다리 무늬)을 그리고 가운데에 계단 표시를 붙인다
        for (const m of leg.marks) {
          const pts = slice(leg, m.from, m.to);
          const classes = m.cls === 'r-steps' ? ['r-steps-base', 'r-steps'] : [m.cls];
          m.lines = classes.map((c) => L.polyline(pts, { className: c, interactive: false }).addTo(routeLayer));
          if (m.cls === 'r-steps') {
            m.badge = L.marker(ll(pointAt(leg, (m.from + m.to) / 2)), { icon: stairsIcon, interactive: false, keyboard: false, zIndexOffset: 400 }).addTo(routeLayer);
          }
        }
        return leg;
      });
      const end = plan.legs.at(-1)?.path.at(-1) ?? destNode;
      if (end) L.circleMarker(ll(nodeById[end]), { radius: 9, className: 'dest-pin', interactive: false }).addTo(routeLayer);
      route = { legs, legIndex: 0, travelled: 0 };
      drawArrows();
    },
    // 안내 진행: legIndex 구간에서 travelled(m)만큼 왔다 — 그 앞은 지우고, 화살표도 남은 길에만
    setProgress(legIndex, travelled) {
      if (!route) return;
      const moved = legIndex !== route.legIndex || Math.abs(travelled - route.travelled) > 0.5;
      if (!moved) return;
      route.legIndex = legIndex;
      route.travelled = travelled;
      route.legs.forEach((leg, i) => {
        const from = i < legIndex ? leg.length : i === legIndex ? Math.min(travelled, leg.length) : 0;
        const pts = slice(leg, from);
        leg.casing.setLatLngs(pts);
        leg.line.setLatLngs(pts);
        for (const m of leg.marks) {
          const pts = from >= m.to ? [] : slice(leg, Math.max(from, m.from), m.to);
          for (const line of m.lines) line.setLatLngs(pts);
          m.badge?.setOpacity(from >= m.to ? 0 : 1);
        }
      });
      trimArrows();
    },
    fitRoute(plan) {
      if (!plan?.legs.length) return;
      const pts = plan.legs.flatMap((l) => routePoints(l).map(ll));
      map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 18 });
    },

    updateStations(highlight) {
      for (const s of stations) {
        const box = stationMarkers[s.id].getElement()?.querySelector('.stn');
        if (!box) continue;
        const n = dockedAt(s.id).length;
        box.classList.toggle('empty', !n);
        box.classList.toggle('hl', s.id === highlight);
        box.firstChild.textContent = n;
      }
    },

    setMe(p, { riding, accuracy, visible = true }) {
      for (const m of [meDot, meHalo, meAcc]) m.setLatLng(ll(p));
      meAcc.setRadius(accuracy ?? 0);
      for (const m of [meDot, meHalo]) {
        m.getElement()?.classList.toggle('riding', !!riding);
        m.getElement()?.classList.toggle('hidden', !visible);
      }
    },

    showBus(on) {
      if (on) busLayer.addTo(map);
      else busLayer.remove();
    },
    setBusStops(stops, onClick) {
      busLayer.clearLayers();
      for (const s of stops) {
        busStopMarkers[s.id] = L.marker([s.lat, s.lon], {
          icon: L.divIcon({ className: 'stn-wrap', html: '<div class="busstop"></div>', iconSize: [18, 18] }),
          zIndexOffset: 700,
        })
          .bindTooltip(s.name, { direction: 'top', offset: [0, -10] })
          .on('click', (ev) => {
            L.DomEvent.stopPropagation(ev);
            onClick(s);
          })
          .addTo(busLayer);
      }
    },
    showShuttle(on) {
      if (on) shuttleLayer.addTo(map);
      else shuttleLayer.remove();
    },
    setShuttle(stops, line, onClick) {
      shuttleLayer.clearLayers();
      L.polyline(line, { className: 'shuttle-line', interactive: false }).addTo(shuttleLayer);
      stops.forEach((s, i) => {
        shuttleMarkers[s.id] = L.marker([s.lat, s.lon], {
          icon: L.divIcon({ className: 'stn-wrap', html: `<div class="shuttlestop">${i + 1}</div>`, iconSize: [22, 22] }),
          zIndexOffset: 700,
        })
          .bindTooltip(s.name, { direction: 'top', offset: [0, -12] })
          .on('click', (ev) => {
            L.DomEvent.stopPropagation(ev);
            onClick(s);
          })
          .addTo(shuttleLayer);
      });
    },
    highlightShuttleStop(id) {
      for (const [sid, m] of Object.entries(shuttleMarkers)) {
        m.getElement()?.querySelector('.shuttlestop')?.classList.toggle('hl', sid === id);
      }
    },
    highlightBusStop(id) {
      for (const [sid, m] of Object.entries(busStopMarkers)) {
        m.getElement()?.querySelector('.busstop')?.classList.toggle('hl', sid === id);
      }
    },
    fitWith(points) {
      const b = L.latLngBounds(boundary);
      for (const p of points) b.extend([p.lat, p.lon]);
      map.fitBounds(b, { padding: [16, 16] });
    },
    controls,
  };
}
