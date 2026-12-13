// GURUGRAM | World — 103k building footprints (shapefile) + satellite ground + SCALED-UrbanFlow wind layer.
// Frame: local metres from the tile centre (UTM 43N origin in data/gurugram_buildings.json); three.js x = east, z = south.
import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { loadWind, initWind } from './wind.js?v=20261205';

const $ = id => document.getElementById(id);
const Q = new URLSearchParams(location.search);
const V = 'v=20261205';
const src = [];

// ---------------------------------------------------------------- UTM 43N <-> WGS84 (Krüger series)
const A = 6378137, F = 1 / 298.257223563, K0 = 0.9996, E2 = F * (2 - F), EP2 = E2 / (1 - E2), LON0 = 75 * Math.PI / 180;
function ll2utm(lat, lon) {
  const p = lat * Math.PI / 180, l = lon * Math.PI / 180, N = A / Math.sqrt(1 - E2 * Math.sin(p) ** 2), T = Math.tan(p) ** 2, C = EP2 * Math.cos(p) ** 2, Aa = Math.cos(p) * (l - LON0);
  const M = A * ((1 - E2 / 4 - 3 * E2 * E2 / 64 - 5 * E2 ** 3 / 256) * p - (3 * E2 / 8 + 3 * E2 * E2 / 32 + 45 * E2 ** 3 / 1024) * Math.sin(2 * p) + (15 * E2 * E2 / 256 + 45 * E2 ** 3 / 1024) * Math.sin(4 * p) - (35 * E2 ** 3 / 3072) * Math.sin(6 * p));
  const x = K0 * N * (Aa + (1 - T + C) * Aa ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * EP2) * Aa ** 5 / 120) + 500000;
  const y = K0 * (M + N * Math.tan(p) * (Aa * Aa / 2 + (5 - T + 9 * C + 4 * C * C) * Aa ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * EP2) * Aa ** 6 / 720));
  return [x, y];
}
function utm2ll(x, y) {
  const e1 = (1 - Math.sqrt(1 - E2)) / (1 + Math.sqrt(1 - E2)), M = y / K0, mu = M / (A * (1 - E2 / 4 - 3 * E2 * E2 / 64 - 5 * E2 ** 3 / 256));
  const p1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) + (151 * e1 ** 3 / 96) * Math.sin(6 * mu);
  const N1 = A / Math.sqrt(1 - E2 * Math.sin(p1) ** 2), T1 = Math.tan(p1) ** 2, C1 = EP2 * Math.cos(p1) ** 2, R1 = A * (1 - E2) / (1 - E2 * Math.sin(p1) ** 2) ** 1.5, D = (x - 500000) / (N1 * K0);
  const lat = p1 - (N1 * Math.tan(p1) / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * EP2) * D ** 4 / 24 + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * EP2 - 3 * C1 * C1) * D ** 6 / 720);
  const lon = LON0 + (D - (1 + 2 * T1 + C1) * D ** 3 / 6 + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * EP2 + 24 * T1 * T1) * D ** 5 / 120) / Math.cos(p1);
  return [lat * 180 / Math.PI, lon * 180 / Math.PI];
}

// ---------------------------------------------------------------- scene
const renderer = new THREE.WebGLRenderer({ canvas: $('c'), antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(2, devicePixelRatio)); renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
const scene = new THREE.Scene(); scene.background = new THREE.Color(0xbfd3e0); scene.fog = new THREE.Fog(0xbfd3e0, 6000, 14000);
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 2, 30000);
const controls = new MapControls(camera, renderer.domElement); controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.48; controls.screenSpacePanning = false;
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8170, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(-1500, 2500, 1200); scene.add(sun);
addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });
const VIEWS = { all: [[-2600, 4200, 3600], [0, 0, 0]], jh: [[-2600, 900, 900], [-1450, 0, 750]], top: [[0, 7600, 1], [0, 0, 0]] };
function view(k) { const [p, t] = VIEWS[k]; camera.position.set(...p); controls.target.set(...t); controls.update(); }
$('vAll').onclick = () => view('all'); $('vJh').onclick = () => view('jh'); $('vTop').onclick = () => view('top');
view(Q.get('view') || 'all');

let META = null, ORIGIN = [0, 0];
const toLL = (x, z) => utm2ll(x + ORIGIN[0], -z + ORIGIN[1]);

// ---------------------------------------------------------------- satellite ground (Esri World Imagery, warped into UTM)
function loadImagery(ext = 2900, res = 2, z = +(Q.get('z') || 16)) {
  const N = Math.round(2 * ext / res), cv = document.createElement('canvas'); cv.width = cv.height = N;
  const ctx = cv.getContext('2d'); ctx.fillStyle = '#8f8a74'; ctx.fillRect(0, 0, N, N);
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(2 * ext, 2 * ext), new THREE.MeshBasicMaterial({ map: tex }));
  ground.rotation.x = -Math.PI / 2; ground.name = 'ground'; scene.add(ground);
  const pxOf = (lat, lon) => { const [x, y] = ll2utm(lat, lon); return [(x - ORIGIN[0] + ext) / res, (ext - (y - ORIGIN[1])) / res]; };
  const corners = [[-ext, -ext], [ext, ext]].map(([x, y]) => utm2ll(ORIGIN[0] + x, ORIGIN[1] + y));
  const n = 2 ** z, tx = lon => Math.floor((lon + 180) / 360 * n), ty = lat => Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n);
  const lonOf = x => x / n * 360 - 180, latOf = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
  const x0 = tx(corners[0][1]) - 1, x1 = tx(corners[1][1]) + 1, y0 = ty(corners[1][0]) - 1, y1 = ty(corners[0][0]) + 1;
  let done = 0, total = (x1 - x0 + 1) * (y1 - y0 + 1), fail = 0;
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    const im = new Image(); im.crossOrigin = 'anonymous';
    im.onload = () => {
      const p0 = pxOf(latOf(y), lonOf(x)), p1 = pxOf(latOf(y), lonOf(x + 1)), p2 = pxOf(latOf(y + 1), lonOf(x));
      ctx.setTransform((p1[0] - p0[0]) / 256, (p1[1] - p0[1]) / 256, (p2[0] - p0[0]) / 256, (p2[1] - p0[1]) / 256, p0[0], p0[1]);
      ctx.drawImage(im, 0, 0, 257, 257); ctx.setTransform(1, 0, 0, 1, 0, 0); tex.needsUpdate = true; tick();
    };
    im.onerror = () => { fail++; tick(); };
    im.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
  }
  function tick() { done++; if (done === total) { src.push(`Esri World Imagery z${z} · ${total - fail}/${total} tiles`); showSrc(); } }
  $('lSat').onchange = () => { ground.material.map = $('lSat').checked ? tex : null; ground.material.needsUpdate = true; ground.material.color.set($('lSat').checked ? 0xffffff : 0x8f8a74); };
}

// ---------------------------------------------------------------- buildings (one flat-shaded mesh per 1 km chunk)
const BLD = [];   // {id, h, sector, cx, cy}
const PICK = [];  // per chunk mesh: Uint32Array triangle -> building index
function heightColour(h, out) {
  const stops = [[0, [0.86, 0.83, 0.76]], [10, [0.83, 0.76, 0.65]], [20, [0.76, 0.62, 0.48]], [35, [0.66, 0.45, 0.36]], [60, [0.52, 0.30, 0.30]]];
  let i = 0; while (i < stops.length - 2 && h > stops[i + 1][0]) i++;
  const [ha, a] = stops[i], [hb, b] = stops[i + 1], t = Math.max(0, Math.min(1, (h - ha) / (hb - ha)));
  for (let k = 0; k < 3; k++) out[k] = a[k] + (b[k] - a[k]) * t; return out;
}
async function loadBuildings() {
  const [meta, buf] = await Promise.all([fetch(`data/gurugram_buildings.json?${V}`).then(r => r.json()), fetch(`data/gurugram_buildings.bin?${V}`).then(r => r.arrayBuffer())]);
  META = meta; ORIGIN = meta.origin_utm;
  const dv = new DataView(buf); let o = 0;
  const CH = 1000, chunks = new Map();
  while (o < buf.byteLength) {
    const id = dv.getUint32(o, true), h = dv.getFloat32(o + 4, true), sec = dv.getUint16(o + 8, true), nr = dv.getUint16(o + 10, true); o += 12;
    const rings = [];
    for (let r = 0; r < nr; r++) {
      const n = dv.getUint16(o, true); o += 2; const pts = new Float32Array(buf.slice(o, o + n * 8)); o += n * 8; rings.push(pts);
    }
    const outer = rings[0]; let cx = 0, cy = 0; const m = outer.length / 2; for (let k = 0; k < m; k++) { cx += outer[2 * k]; cy += outer[2 * k + 1]; } cx /= m; cy /= m;
    const key = Math.floor(cx / CH) + ',' + Math.floor(cy / CH);
    if (!chunks.has(key)) chunks.set(key, { pos: [], col: [], idx: [], tri: [] });
    const c = chunks.get(key), bi = BLD.length; BLD.push({ id, h, sector: meta.sectors[sec], cx, cy });
    const col = heightColour(h, [0, 0, 0]);
    const contours = [];
    for (const pts of rings) {
      let n = pts.length / 2; if (n > 3 && pts[0] === pts[2 * n - 2] && pts[1] === pts[2 * n - 1]) n--; // drop closing point
      const base = c.pos.length / 3, v2 = [];
      for (let k = 0; k < n; k++) {
        const x = pts[2 * k], y = pts[2 * k + 1];
        c.pos.push(x, 0, -y, x, h, -y); c.col.push(...col, ...col); v2.push(new THREE.Vector2(x, y));
      }
      for (let k = 0; k < n; k++) {
        const a = base + 2 * k, b = base + 2 * ((k + 1) % n);
        c.idx.push(a, b, b + 1, a, b + 1, a + 1); c.tri.push(bi, bi);
      }
      contours.push({ base, v2 });
    }
    try {
      const tris = THREE.ShapeUtils.triangulateShape(contours[0].v2, contours.slice(1).map(c2 => c2.v2));
      const map = []; for (const ct of contours) for (let k = 0; k < ct.v2.length; k++) map.push(ct.base + 2 * k + 1);
      for (const t of tris) { c.idx.push(map[t[0]], map[t[1]], map[t[2]]); c.tri.push(bi); }
    } catch (e) { /* skip a broken roof, walls stay */ }
  }
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide });
  const group = new THREE.Group(); group.name = 'buildings'; scene.add(group);
  for (const c of chunks.values()) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(c.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(c.col, 3));
    g.setIndex(c.idx.length > 65535 * 3 ? new THREE.Uint32BufferAttribute(c.idx, 1) : new THREE.Uint32BufferAttribute(c.idx, 1));
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, mat); mesh.userData.pick = Uint32Array.from(c.tri); group.add(mesh);
  }
  $('lBld').onchange = () => { group.visible = $('lBld').checked; };
  src.push(`${BLD.length.toLocaleString()} buildings from Buildings_Footprint1.shp (EPSG:32643)`);
  return group;
}

// ---------------------------------------------------------------- picking
const ray = new THREE.Raycaster(), mouse = new THREE.Vector2(); let BGROUP = null, WIND = null;
renderer.domElement.addEventListener('click', e => {
  if (!BGROUP) return;
  mouse.set(e.clientX / innerWidth * 2 - 1, -e.clientY / innerHeight * 2 + 1); ray.setFromCamera(mouse, camera);
  const hit = ray.intersectObjects(BGROUP.children, false)[0];
  if (!hit) { $('info').style.display = 'none'; return; }
  const b = BLD[hit.object.userData.pick[hit.faceIndex]], [lat, lon] = toLL(b.cx, -b.cy);
  const w = WIND && WIND.at(b.cx, -b.cy, true);
  $('info').innerHTML = `<b>Building ${b.id}</b><br>Height ${b.h.toFixed(1)} m · ${b.sector || 'sector n/a'}<br>${lat.toFixed(5)}°N ${lon.toFixed(5)}°E` + (w ? `<br>Wind nearby: ${w.speed.toFixed(2)} m/s @ ${w.z}` : '');
  $('info').style.display = 'block';
});

function showSrc() { $('srcTxt').textContent = src.join(' · '); }

// ---------------------------------------------------------------- boot
(async () => {
  try { BGROUP = await loadBuildings(); } catch (e) { $('load').textContent = 'Could not load data/gurugram_buildings.* — start the viewer with serve.py'; console.error(e); return; }
  loadImagery();
  try {
    const wd = await loadWind(V);
    if (wd) { WIND = initWind({ scene, camera, Q, $, data: wd.data, probes: wd.probes }); src.push('wind: SCALED-UrbanFlow surrogate (precomputed)'); }
    else src.push('wind: no SCALED results yet — run the kit and copy results/viewer/* into viewer/data/');
  } catch (e) { console.error('wind layer failed', e); src.push('wind layer failed: ' + e.message); }
  showSrc(); $('load').style.display = 'none';
})();

const clock = new THREE.Clock(); let fps = 60;
renderer.setAnimationLoop(() => {
  const dt = Math.min(0.05, clock.getDelta()); fps = fps * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
  controls.update(); if (WIND) WIND.update(dt);
  renderer.render(scene, camera);
  if (META) {
    const t = controls.target, [lat, lon] = toLL(t.x, t.z), w = WIND && WIND.at(t.x, t.z);
    $('status').textContent = `${lat.toFixed(5)}°N ${lon.toFixed(5)}°E · ${fps.toFixed(0)} fps` + (w ? ` · wind ${w.speed.toFixed(1)} m/s @ ${w.z}` : '');
  }
});
window.GURUGRAM = { scene, camera, controls, BLD, toLL, get WIND() { return WIND; } };
