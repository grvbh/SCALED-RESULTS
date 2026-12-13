// THAPAR | Campus World 3D — satellite imagery + OpenStreetMap -> three.js
// URL params: scene, lat, lon, size (m), zoom, pedestrian=1, walkrun=1, auto=1,
//             gkey (Google Map Tiles API key), imagery=esri|google, model=path.glb, t=hour
import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { loadScaledWind, initScaledWind } from './wind-scaled.js?v=20261203';
let LOD1AL = null, OSMPOLYS = [];
let WIND = null;

window.__thaparStarted = true;
// ---------------------------------------------------------------- config
const SCENES = {
  thapar_campus_2km: { title: 'Thapar Institute (TIET) campus · 2.4 km', lat: 30.3564, lon: 76.3625, size: 2400, zoom: 17 },
  thapar_core_1km:   { title: 'Thapar core campus · 1.2 km (high-res)', lat: 30.3564, lon: 76.3625, size: 1200, zoom: 18 },
  patiala_corridor_6km: { title: 'Thapar → Patiala city corridor · 6 km', lat: 30.3420, lon: 76.3800, size: 6000, zoom: 16 },
};
const Q = new URLSearchParams(location.search);
const SID = SCENES[Q.get('scene')] ? Q.get('scene') : 'thapar_campus_2km';
const CFG = { ...SCENES[SID] };
for (const k of ['lat', 'lon', 'size', 'zoom']) if (Q.has(k) && isFinite(+Q.get(k))) CFG[k] = +Q.get(k);
const GKEY = Q.get('gkey') || '';
const D2R = Math.PI / 180, RE = 6378137;
const K0 = Math.cos(CFG.lat * D2R);
const HALF = CFG.size / 2, DLAT = HALF / (RE * D2R), DLON = DLAT / K0;
const BB = { s: CFG.lat - DLAT, n: CFG.lat + DLAT, w: CFG.lon - DLON, e: CFG.lon + DLON };
// local metric frame: x = east, y = up, z = south (so north = -z). Same frame the Blender script uses.
const xz = (lat, lon) => [(lon - CFG.lon) * D2R * RE * K0, -(lat - CFG.lat) * D2R * RE];
const toLL = (x, z) => [CFG.lat - z / (RE * D2R), CFG.lon + x / (RE * D2R * K0)];
const hash = i => { let h = (i * 2654435761) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13; return (h >>> 0) / 4294967296; };
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------- loading UI
const setLoad = (pct, txt, sub) => { $('lbar').style.width = pct + '%'; if (txt) $('ltxt').textContent = txt; if (sub != null) $('lsub').textContent = sub; };
const done = () => { $('loading').style.display = 'none'; };

// ---------------------------------------------------------------- renderer
const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
$('view').appendChild(renderer.domElement);

const scene = new THREE.Scene();
const SKY = new THREE.Color(0xa9c8e6);
scene.background = SKY.clone();
scene.fog = new THREE.Fog(SKY.clone(), CFG.size * 0.6, CFG.size * 2.2);
const camera = new THREE.PerspectiveCamera(60, 1, 0.1, CFG.size * 4);
const hemi = new THREE.HemisphereLight(0xe3efff, 0x8a7a5c, 1.0);
const amb = new THREE.AmbientLight(0xffffff, 0.35);
scene.add(hemi, amb);
const sun = new THREE.DirectionalLight(0xfff0d8, 2.4);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.6;
scene.add(sun, sun.target);

const world = new THREE.Group(); world.name = 'thapar_world'; scene.add(world);
const L = {}; // layers
for (const n of ['sat', 'bld', 'road', 'tree', 'satTree', 'water', 'model']) { L[n] = new THREE.Group(); L[n].name = n; world.add(L[n]); }

// far ground beyond imagery
const far = new THREE.Mesh(new THREE.PlaneGeometry(CFG.size * 8, CFG.size * 8), new THREE.MeshLambertMaterial({ color: 0x7d7a5e }));
far.rotation.x = -Math.PI / 2; far.position.y = -1.5; far.receiveShadow = true; scene.add(far);

// ---------------------------------------------------------------- slippy-tile helpers
const lon2t = (lon, z) => (lon + 180) / 360 * 2 ** z;
const lat2t = (lat, z) => { const r = lat * D2R; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z; };
const t2lon = (x, z) => x / 2 ** z * 360 - 180;
const t2lat = (y, z) => { const n = Math.PI - 2 * Math.PI * y / 2 ** z; return Math.atan(Math.sinh(n)) / D2R; };

const loadImg = (src, cors = true) => new Promise((res, rej) => {
  const im = new Image(); if (cors) im.crossOrigin = 'anonymous';
  const to = setTimeout(() => { im.src = ''; rej(new Error('timeout ' + src)); }, 25000);
  im.onload = () => { clearTimeout(to); res(im); }; im.onerror = () => { clearTimeout(to); rej(new Error('img ' + src)); }; im.src = src;
});

async function googleSession() {
  const r = await fetch('https://tile.googleapis.com/v1/createSession?key=' + encodeURIComponent(GKEY), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mapType: 'satellite', language: 'en-US', region: 'IN' })
  });
  if (!r.ok) throw new Error('Google session ' + r.status);
  return (await r.json()).session;
}

// Returns { canvas, ctx, bounds:{n,s,w,e}, mercator:bool, z, x0, y0, src }
async function loadImagery() {
  // 1) cached stitched image written by tools/blender_thapar.py
  try {
    const meta = await (await fetch(`data/${SID}.sat.json`, { cache: 'no-store' })).json();
    const im = await loadImg(`data/${SID}.sat.jpg`, false);
    const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
    const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(im, 0, 0);
    return { canvas: c, ctx, ...meta, src: 'cached ' + (meta.provider || '') };
  } catch (e) { /* no cache – go live */ }

  let z = CFG.zoom;
  const maxTex = Math.min(renderer.capabilities.maxTextureSize, 8192);
  let x0, x1, y0, y1;
  for (;;) {
    x0 = Math.floor(lon2t(BB.w, z)); x1 = Math.floor(lon2t(BB.e, z));
    y0 = Math.floor(lat2t(BB.n, z)); y1 = Math.floor(lat2t(BB.s, z));
    if ((x1 - x0 + 1) * 256 <= maxTex && (y1 - y0 + 1) * 256 <= maxTex) break;
    z--;
  }
  const nx = x1 - x0 + 1, ny = y1 - y0 + 1;
  const c = document.createElement('canvas'); c.width = nx * 256; c.height = ny * 256;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#6f6c52'; ctx.fillRect(0, 0, c.width, c.height);

  let url, provider = 'Esri World Imagery';
  if (GKEY && Q.get('imagery') !== 'esri') {
    try {
      const ses = await googleSession();
      url = (x, y) => `https://tile.googleapis.com/v1/2dtiles/${z}/${x}/${y}?session=${ses}&key=${encodeURIComponent(GKEY)}`;
      provider = 'Google Map Tiles (satellite)';
    } catch (e) { console.warn(e); }
  }
  url = url || ((x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`);

  const jobs = []; let got = 0, fail = 0; const total = nx * ny;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    jobs.push(loadImg(url(x, y)).then(im => { ctx.drawImage(im, (x - x0) * 256, (y - y0) * 256); got++; })
      .catch(() => { fail++; })
      .finally(() => setLoad(10 + 40 * (got + fail) / total, 'Stitching satellite tiles…', `${got + fail}/${total} tiles · zoom ${z} · ${provider}`)));
  }
  // limit concurrency softly: browsers queue per host anyway
  await Promise.all(jobs);
  return {
    canvas: c, ctx, z, x0, y0, mercator: true, provider, fail,
    bounds: { w: t2lon(x0, z), e: t2lon(x1 + 1, z), n: t2lat(y0, z), s: t2lat(y1 + 1, z) },
    src: `${provider} · z${z} · ${total - fail}/${total} tiles`
  };
}

// pixel sampler (works for mercator-stitched or bounds-only cache)
let IMG = null, IMGDATA = null;
function satPixel(x, z) {
  if (!IMGDATA) return null;
  const [lat, lon] = toLL(x, z); const b = IMG.bounds, W = IMG.canvas.width, H = IMG.canvas.height;
  const u = (lon - b.w) / (b.e - b.w);
  let v;
  if (IMG.mercator !== false) { const y = lat2t(lat, 20), yn = lat2t(b.n, 20), ys = lat2t(b.s, 20); v = (y - yn) / (ys - yn); }
  else v = (b.n - lat) / (b.n - b.s);
  const px = Math.floor(u * W), py = Math.floor(v * H);
  if (px < 0 || py < 0 || px >= W || py >= H) return null;
  const i = (py * W + px) * 4, d = IMGDATA.data;
  return [d[i], d[i + 1], d[i + 2]];
}

function buildGround(img) {
  const b = img.bounds;
  // build a gridded plane whose vertices are placed by lat/lon so mercator rows line up exactly
  const seg = 32, geo = new THREE.PlaneGeometry(1, 1, seg, seg), p = geo.attributes.position, uv = geo.attributes.uv;
  const yn = lat2t(b.n, 20), ys = lat2t(b.s, 20);
  for (let i = 0; i < p.count; i++) {
    const u = uv.getX(i), v = uv.getY(i); // v=1 top (north)
    const lon = b.w + u * (b.e - b.w);
    const lat = img.mercator !== false ? t2lat(yn + (1 - v) * (ys - yn), 20) : b.s + v * (b.n - b.s);
    const [x, z] = xz(lat, lon);
    p.setXYZ(i, x, -z, 0); // plane is in XY, rotated to XZ below (y -> -z)
  }
  geo.computeVertexNormals();
  const tex = new THREE.CanvasTexture(img.canvas);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ map: tex }));
  m.rotation.x = -Math.PI / 2; m.receiveShadow = true; m.name = 'satellite_ground';
  L.sat.add(m);
  // minimap
  MINI.img = img;
}

// ---------------------------------------------------------------- OSM
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
async function loadOSM() {
  try {
    const r = await fetch(`data/${SID}.osm.json`, { cache: 'no-store' });
    if (r.ok) return { json: await r.json(), src: 'cached OSM' };
  } catch (e) { /* live */ }
  const b = `${BB.s},${BB.w},${BB.n},${BB.e}`;
  const q = `[out:json][timeout:120];(
    way["building"](${b});relation["building"](${b});
    way["highway"](${b});
    way["natural"~"water|wood|scrub|tree_row|grassland"](${b});relation["natural"="water"](${b});
    way["landuse"~"grass|forest|recreation_ground|meadow|reservoir|basin|orchard|village_green"](${b});
    way["leisure"~"park|garden|pitch|stadium|track|swimming_pool"](${b});
    way["waterway"](${b});
    node["natural"="tree"](${b});
    way["amenity"="university"](${b});
  );out body;>;out skel qt;`;
  let lastErr;
  for (const u of OVERPASS) {
    try {
      const t0 = Date.now(), ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 75000);
      const tick = setInterval(() => setLoad(55, 'Downloading OpenStreetMap…', `${u.split('/')[2]} · ${((Date.now() - t0) / 1000) | 0}s (usually 5–40 s)`), 1000);
      let r;
      try { r = await fetch(u, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal }); }
      finally { clearTimeout(to); clearInterval(tick); }
      if (!r.ok) throw new Error(r.status);
      return { json: await r.json(), src: 'live OSM · ' + u.split('/')[2] };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function joinRings(segs) {
  segs = segs.filter(s => s.length > 1).map(s => s.slice());
  const out = [];
  while (segs.length) {
    let cur = segs.pop(), guard = 0;
    while (cur[0] !== cur[cur.length - 1] && guard++ < 500) {
      const end = cur[cur.length - 1]; let k = -1, rev = false;
      for (let i = 0; i < segs.length; i++) {
        if (segs[i][0] === end) { k = i; break; }
        if (segs[i][segs[i].length - 1] === end) { k = i; rev = true; break; }
      }
      if (k < 0) break;
      const s = segs.splice(k, 1)[0]; if (rev) s.reverse();
      cur = cur.concat(s.slice(1));
    }
    out.push(cur);
  }
  return out;
}
const openRing = r => (r.length > 1 && r[0] === r[r.length - 1]) ? r.slice(0, -1) : r;
function inPoly(x, z, r) {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const a = r[i], b = r[j];
    if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}
const area = r => { let s = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); return Math.abs(s / 2); };

function parseOSM(j) {
  const N = new Map(), W = new Map(), rels = [], trees = [];
  for (const e of j.elements) {
    if (e.type === 'node') { const p = xz(e.lat, e.lon); p.id = e.id; N.set(e.id, p); if (e.tags && e.tags.natural === 'tree') trees.push(p); }
    else if (e.type === 'way') W.set(e.id, e);
    else if (e.type === 'relation') rels.push(e);
  }
  const pts = w => w.nodes.map(id => N.get(id)).filter(Boolean);
  const polys = [], lines = [];
  const memberWays = new Set();
  for (const r of rels) {
    if (!r.tags) continue;
    const o = [], inn = [];
    for (const m of r.members || []) if (m.type === 'way' && W.has(m.ref)) { memberWays.add(m.ref); (m.role === 'inner' ? inn : o).push(pts(W.get(m.ref))); }
    const outers = joinRings(o).map(openRing).filter(x => x.length > 2), inners = joinRings(inn).map(openRing).filter(x => x.length > 2);
    for (const ring of outers) polys.push({ tags: r.tags, outer: ring, holes: inners.filter(h => inPoly(h[0][0], h[0][1], ring)), id: 'r' + r.id });
  }
  for (const w of W.values()) {
    if (!w.tags) continue;
    const p = pts(w); if (p.length < 2) continue;
    const closed = w.nodes[0] === w.nodes[w.nodes.length - 1] && p.length > 3;
    const t = w.tags;
    const isArea = closed && (t.building || t.landuse || t.leisure || t.amenity || (t.natural && t.natural !== 'tree_row') || t.area === 'yes');
    if (isArea && !(t.highway && t.area !== 'yes')) polys.push({ tags: t, outer: openRing(p), holes: [], id: 'w' + w.id });
    else lines.push({ tags: t, pts: p, ids: w.nodes, id: 'w' + w.id });
  }
  return { polys, lines, trees };
}


// ---------------------------------------------------------------- LOD1 building model (e.g. tiet_lod1_semantic_colored.glb)
// A trimesh-exported GLB: one node per building named building_<osmWayId>_<type>, Z-up, X = east,
// Y = north, metres. We read the footprint (outline of the bottom face) and height of every building,
// so the viewer, picking and walking collisions use this geometry instead of OSM (the SCALED wind was computed on it).
const LOD1_DEFAULT = 'data/tiet_lod1_semantic_colored.glb';
async function loadLOD1() {
  const url = Q.get('lod1') === '0' ? null : (Q.get('lod1') || LOD1_DEFAULT);
  if (!url) return null;
  let r; try { r = await fetch(url); } catch (e) { return null; }
  if (!r.ok) { if (Q.get('lod1')) console.warn('LOD1 model not found:', url); return null; }
  const buf = await r.arrayBuffer(), dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB: ' + url);
  const jl = dv.getUint32(12, true), js = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jl)));
  const bo = 20 + jl + 8;
  const acc = i => {
    const a = js.accessors[i], bv = js.bufferViews[a.bufferView], n = { SCALAR: 1, VEC3: 3, VEC4: 4 }[a.type];
    const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }[a.componentType];
    const off = bo + (bv.byteOffset || 0) + (a.byteOffset || 0);
    return new T(buf.slice(off, off + a.count * n * T.BYTES_PER_ELEMENT));
  };
  const out = [];
  for (const nd of js.nodes) {
    if (nd.mesh == null) continue;
    const pr = js.meshes[nd.mesh].primitives[0], P = acc(pr.attributes.POSITION), I = acc(pr.indices);
    const col = pr.attributes.COLOR_0 != null ? acc(pr.attributes.COLOR_0) : null;
    let zmin = 1e9, zmax = -1e9; for (let i = 2; i < P.length; i += 3) { zmin = Math.min(zmin, P[i]); zmax = Math.max(zmax, P[i]); }
    // boundary edges of the bottom cap -> footprint rings
    const key = i => P[3 * i].toFixed(3) + ',' + P[3 * i + 1].toFixed(3), cnt = new Map();
    for (let t = 0; t < I.length; t += 3) {
      const f = [I[t], I[t + 1], I[t + 2]]; if (!f.every(i => Math.abs(P[3 * i + 2] - zmin) < 1e-3)) continue;
      for (let e = 0; e < 3; e++) { const a = key(f[e]), b = key(f[(e + 1) % 3]); const k = a < b ? a + '|' + b : b + '|' + a; cnt.set(k, (cnt.get(k) || 0) + 1); }
    }
    const adj = new Map();
    for (const [k, c] of cnt) if (c === 1) { const [a, b] = k.split('|'); (adj.get(a) || adj.set(a, []).get(a)).push(b); (adj.get(b) || adj.set(b, []).get(b)).push(a); }
    const seen = new Set(), rings = [];
    for (const s0 of adj.keys()) {
      if (seen.has(s0)) continue;
      const ring = [s0]; seen.add(s0); let prev = null, cur = s0;
      for (;;) { const nx = adj.get(cur).find(q => q !== prev && !seen.has(q)); if (!nx) break; ring.push(nx); seen.add(nx); prev = cur; cur = nx; }
      if (ring.length > 2) rings.push(ring.map(k => k.split(',').map(Number)));
    }
    if (!rings.length) continue;
    rings.sort((a, b) => area(b) - area(a));
    const m = /^building_(\d+)_(.*)$/.exec(nd.name || js.meshes[nd.mesh].name || '') || [];
    const rgb = col ? [col[0], col[1], col[2]] : [180, 170, 160];
    out.push({ osm: m[1] || null, type: m[2] || 'yes', h: zmax, mh: zmin, outer: rings[0], holes: rings.slice(1), rgb });
  }
  return { url, b: out };
}
// Place the LOD1 model in the viewer frame. Preferred: match OSM way ids against the live/cached OSM
// buildings and take the median offset. Fallbacks: ?lod1Lat=&lod1Lon= (model origin), else the scene centre.
function alignLOD1(L1, polys) {
  const osmC = new Map();
  for (const p of polys) if (p.tags.building && p.id[0] === 'w') { let x = 0, z = 0; for (const q of p.outer) { x += q[0]; z += q[1]; } osmC.set(p.id.slice(1), [x / p.outer.length, z / p.outer.length, p.tags]); }
  const dx = [], dz = [];
  for (const b of L1.b) {
    const o = b.osm && osmC.get(b.osm); if (!o) continue;
    let x = 0, y = 0; for (const q of b.outer) { x += q[0]; y += q[1]; }
    dx.push(o[0] - x / b.outer.length); dz.push(o[1] + y / b.outer.length);
  }
  const med = a => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };
  if (dx.length >= 3) {
    const ox = med(dx), oz = med(dz), res = med(dx.map((v, i) => Math.hypot(v - ox, dz[i] - oz)));
    return { ox, oz, how: `aligned to OSM by ${dx.length} way ids (median residual ${res.toFixed(1)} m)`, tags: osmC };
  }
  if (Q.has('lod1Lat') && Q.has('lod1Lon')) { const [ox, oz] = xz(+Q.get('lod1Lat'), +Q.get('lod1Lon')); return { ox, oz, how: 'placed by lod1Lat/lod1Lon', tags: osmC }; }
  return { ox: 0, oz: 0, how: 'origin assumed at scene centre (no OSM to align with)', tags: osmC };
}
function lod1Polys(L1, al) {
  const hex = (c, f = 1) => '#' + c.map(v => Math.round(Math.min(255, v * f)).toString(16).padStart(2, '0')).join('');
  return L1.b.map(b => {
    const ring = r => r.map(([x, y]) => [x + al.ox, -y + al.oz]);
    const o = b.osm && al.tags.get(b.osm), name = o && o[2].name;
    const tags = { building: b.type, height: b.h.toFixed(2), 'building:colour': hex(b.rgb), 'roof:colour': hex(b.rgb, 1.18), source: 'LOD1 model' };
    if (b.mh > 0) tags.min_height = b.mh.toFixed(2);
    if (name) tags.name = name;
    return { tags, outer: ring(b.outer), holes: b.holes.map(ring), id: b.osm ? 'w' + b.osm : 'lod1_' + Math.random().toString(36).slice(2) };
  });
}

// ---------------------------------------------------------------- buildings
const num = v => { if (v == null) return null; const f = parseFloat(String(v).replace(',', '.')); return isFinite(f) ? f : null; };
const DEFH = { house: 7, residential: 9, apartments: 16, dormitory: 13, hostel: 13, university: 13, college: 13, school: 10, commercial: 10, office: 14, retail: 5, garage: 3, garages: 3, shed: 3, roof: 4, hut: 3, industrial: 8, warehouse: 8, service: 4, temple: 10, religious: 10, mosque: 10, gurdwara: 10, church: 12, stadium: 12, sports_hall: 10, hospital: 14, yes: 9 };
function bHeight(t, i) {
  let h = num(t.height);
  const lv = num(t['building:levels']);
  if (h == null && lv != null) h = lv * 3.4 + (num(t['roof:levels']) || 0) * 2;
  if (h == null) h = (DEFH[t.building] ?? 9) * (0.85 + 0.3 * hash(i));
  let mh = num(t.min_height); if (mh == null && num(t['building:min_level']) != null) mh = num(t['building:min_level']) * 3.4;
  return [Math.min(h, 250), Math.max(0, Math.min(mh || 0, h - 1))];
}
// Thapar's campus is famously red brick; mix brick with plaster/concrete
const BRICK = [0x9b4a34, 0xa65a3f, 0x8c4433, 0xb3654a, 0x93503c], PLASTER = [0xd9cfbd, 0xe8e1d3, 0xc9c3b6, 0xbfb4a0];
function wallColor(t, i) {
  if (t['building:colour']) { try { return new THREE.Color(t['building:colour']); } catch (e) { } }
  const academic = /university|college|school|dormitory|hostel|yes|office|library/.test(t.building || '') || /Thapar|TIET|Block|Hall|Hostel/i.test(t.name || '');
  const r = hash(i + 7);
  return new THREE.Color((academic ? r < 0.72 : r < 0.3) ? BRICK[(r * 97 | 0) % BRICK.length] : PLASTER[(r * 61 | 0) % PLASTER.length]);
}
function roofColor(ring, t, i) {
  if (t['roof:colour']) { try { return new THREE.Color(t['roof:colour']); } catch (e) { } }
  // average a few satellite pixels inside the footprint -> real roof tone
  let n = 0, r = 0, g = 0, b = 0, minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9;
  for (const p of ring) { minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]); minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]); }
  for (let k = 0; k < 24 && n < 9; k++) {
    const x = minx + (maxx - minx) * hash(i * 31 + k), z = minz + (maxz - minz) * hash(i * 17 + k + 5);
    if (!inPoly(x, z, ring)) continue;
    const px = satPixel(x, z); if (!px) continue; r += px[0]; g += px[1]; b += px[2]; n++;
  }
  if (n) return new THREE.Color().setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace).multiplyScalar(1.05);
  return new THREE.Color(0xb7b1a6);
}

const BLD = []; // {ring, minx..., tags, h}
const GRID = new Map(), CELL = 30;
const gkey = (i, j) => i * 100003 + j;
function gridAdd(idx, b) {
  for (let i = Math.floor(b.minx / CELL); i <= Math.floor(b.maxx / CELL); i++)
    for (let j = Math.floor(b.minz / CELL); j <= Math.floor(b.maxz / CELL); j++) {
      const k = gkey(i, j); if (!GRID.has(k)) GRID.set(k, []); GRID.get(k).push(idx);
    }
}
function insideBuilding(x, z, y = 0) {
  const l = GRID.get(gkey(Math.floor(x / CELL), Math.floor(z / CELL))); if (!l) return -1;
  for (const i of l) { const b = BLD[i]; if (y > b.h || y < b.mh - 1.6) continue; if (x < b.minx || x > b.maxx || z < b.minz || z > b.maxz) continue; if (inPoly(x, z, b.ring) && !b.holes.some(h => inPoly(x, z, h))) return i; }
  return -1;
}

let bMesh = null, bRanges = [];
function buildBuildings(polys) {
  const geos = []; let tri = 0;
  polys.filter(p => p.tags.building && p.tags.building !== 'no').forEach((p, i) => {
    const ring = p.outer; if (ring.length < 3 || area(ring) < 4) return;
    const [h, mh] = bHeight(p.tags, i);
    const shape = new THREE.Shape(ring.map(q => new THREE.Vector2(q[0], -q[1])));
    for (const hr of p.holes) shape.holes.push(new THREE.Path(hr.map(q => new THREE.Vector2(q[0], -q[1]))));
    let g;
    try { g = new THREE.ExtrudeGeometry(shape, { depth: h - mh, bevelEnabled: false, steps: 1 }); } catch (e) { return; }
    g.rotateX(-Math.PI / 2); g.translate(0, mh, 0);
    const wc = wallColor(p.tags, i), rc = roofColor(ring, p.tags, i), cnt = g.attributes.position.count;
    const col = new Float32Array(cnt * 3);
    const caps = g.groups[0] ? g.groups[0].count : 0; // first group = caps (top/bottom)
    for (let v = 0; v < cnt; v++) {
      const c = v < caps ? rc : wc;
      // subtle vertical shading on walls: darker at base
      const f = v < caps ? 1 : 0.82 + 0.18 * Math.min(1, (g.attributes.position.getY(v) - mh) / 12);
      col[v * 3] = c.r * f; col[v * 3 + 1] = c.g * f; col[v * 3 + 2] = c.b * f;
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.deleteAttribute('uv'); g.clearGroups();
    const idx = BLD.length;
    let minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9;
    for (const q of ring) { minx = Math.min(minx, q[0]); maxx = Math.max(maxx, q[0]); minz = Math.min(minz, q[1]); maxz = Math.max(maxz, q[1]); }
    const b = { ring, holes: p.holes, tags: p.tags, h, mh, minx, maxx, minz, maxz, id: p.id, cx: (minx + maxx) / 2, cz: (minz + maxz) / 2 };
    BLD.push(b); gridAdd(idx, b);
    bRanges.push([tri, idx]); tri += cnt / 3;
    geos.push(g);
  });
  if (!geos.length) return;
  const merged = mergeGeometries(geos, false); geos.forEach(g => g.dispose());
  bMesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.02 }));
  bMesh.castShadow = bMesh.receiveShadow = true; bMesh.name = 'buildings';
  L.bld.add(bMesh);
}
function buildingAtFace(f) { let lo = 0, hi = bRanges.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (bRanges[m][0] <= f) lo = m; else hi = m - 1; } return BLD[bRanges[lo][1]]; }

// ---------------------------------------------------------------- roads (mitred ribbons)
const RW = { motorway: 12, trunk: 11, primary: 10, secondary: 8.5, tertiary: 7.5, residential: 6, unclassified: 6, living_street: 5, service: 4.5, track: 3, footway: 2.2, path: 1.8, pedestrian: 4, cycleway: 2.2, steps: 2, corridor: 2 };
function ribbon(pts, w, y, pos) {
  const n = pts.length; if (n < 2) return;
  const L2 = [], R2 = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[i], c = pts[Math.min(n - 1, i + 1)];
    let d1x = b[0] - a[0], d1z = b[1] - a[1], d2x = c[0] - b[0], d2z = c[1] - b[1];
    const l1 = Math.hypot(d1x, d1z) || 1, l2 = Math.hypot(d2x, d2z) || 1;
    d1x /= l1; d1z /= l1; d2x /= l2; d2z /= l2;
    if (i === 0) { d1x = d2x; d1z = d2z; } if (i === n - 1) { d2x = d1x; d2z = d1z; }
    let nx = -(d1z + d2z), nz = d1x + d2x; const nl = Math.hypot(nx, nz) || 1; nx /= nl; nz /= nl;
    const s = Math.min(2.5, 1 / Math.max(0.35, nx * -d1z + nz * d1x)) * w / 2;
    L2.push([b[0] + nx * s, b[1] + nz * s]); R2.push([b[0] - nx * s, b[1] - nz * s]);
  }
  for (let i = 0; i < n - 1; i++) {
    const a = L2[i], b = R2[i], c = L2[i + 1], d = R2[i + 1];
    pos.push(a[0], y, a[1], b[0], y, b[1], c[0], y, c[1], b[0], y, b[1], d[0], y, d[1], c[0], y, c[1]);
  }
}
const GRAPH = new Map(); // pedestrian network node id -> {p, nb:Set}
const WALKABLE = /footway|path|pedestrian|service|residential|living_street|unclassified|tertiary|steps|track|cycleway|corridor|secondary/;
function buildRoads(lines) {
  const asphalt = [], paved = [];
  for (const l of lines) {
    const t = l.tags.highway; if (!t || l.tags.area === 'yes' || t === 'proposed' || t === 'construction') continue;
    const w = RW[t.replace('_link', '')] ?? 4;
    if (/footway|path|pedestrian|steps|cycleway|corridor|track/.test(t)) ribbon(l.pts, w, 0.09, paved); else ribbon(l.pts, w * (num(l.tags.lanes) ? Math.max(0.7, num(l.tags.lanes) / 2) : 1), 0.06, asphalt);
    if (WALKABLE.test(t) && l.tags.access !== 'private') {
      for (let i = 0; i < l.ids.length; i++) {
        const id = l.ids[i], p = l.pts[i]; if (!p) continue;
        if (!GRAPH.has(id)) GRAPH.set(id, { p, nb: new Set() });
        if (i) GRAPH.get(id).nb.add(l.ids[i - 1]);
        if (i < l.ids.length - 1) GRAPH.get(id).nb.add(l.ids[i + 1]);
      }
    }
  }
  const mk = (arr, color, off) => {
    if (!arr.length) return;
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3)); g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color, polygonOffset: true, polygonOffsetFactor: off, polygonOffsetUnits: off, side: THREE.DoubleSide, transparent: true, opacity: 0.92 }));
    m.receiveShadow = true; L.road.add(m);
  };
  mk(asphalt, 0x3e4044, -2); mk(paved, 0xc7bba4, -4);
  for (const [id, n] of GRAPH) for (const k of n.nb) if (!GRAPH.has(k)) n.nb.delete(k);
}

// ---------------------------------------------------------------- water + trees
function buildWater(polys, lines) {
  const geos = [];
  for (const p of polys) {
    const t = p.tags;
    if (!(t.natural === 'water' || /reservoir|basin/.test(t.landuse || '') || t.leisure === 'swimming_pool' || t.waterway === 'riverbank')) continue;
    const s = new THREE.Shape(p.outer.map(q => new THREE.Vector2(q[0], -q[1])));
    for (const h of p.holes) s.holes.push(new THREE.Path(h.map(q => new THREE.Vector2(q[0], -q[1]))));
    const g = new THREE.ShapeGeometry(s); g.rotateX(-Math.PI / 2); g.translate(0, 0.12, 0); g.deleteAttribute('uv'); geos.push(g);
  }
  const pos = [];
  for (const l of lines) if (l.tags.waterway && !l.tags.tunnel) ribbon(l.pts, ({ river: 18, canal: 10, stream: 3, drain: 2.5, ditch: 2 })[l.tags.waterway] ?? 3, 0.1, pos);
  if (pos.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.computeVertexNormals(); geos.push(g); }
  if (!geos.length) return;
  const m = new THREE.Mesh(mergeGeometries(geos.map(g => g.index ? g.toNonIndexed() : g)), new THREE.MeshStandardMaterial({ color: 0x2f6f86, roughness: 0.15, metalness: 0.3, transparent: true, opacity: 0.88, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -6, side: THREE.DoubleSide }));
  m.receiveShadow = true; L.water.add(m);
}

const trunkGeo = new THREE.CylinderGeometry(0.14, 0.2, 1, 5).translate(0, 0.5, 0);
const crownGeo = new THREE.IcosahedronGeometry(1, 1);
const trunkMat = new THREE.MeshLambertMaterial({ color: 0x5a4330 });
const crownMat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
const TREE_CAP = 26000;
function makeTrees(list, group, seed) {
  if (!list.length) return;
  const n = Math.min(list.length, TREE_CAP);
  const tr = new THREE.InstancedMesh(trunkGeo, trunkMat, n), cr = new THREE.InstancedMesh(crownGeo, crownMat, n);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const [x, z, sc0] = list[i], r = hash(i + seed), sc = (sc0 || 1) * (0.75 + 0.6 * r);
    m.compose(p.set(x, 0, z), q.identity(), s.set(sc, 3.4 * sc, sc)); tr.setMatrixAt(i, m);
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), r * 6.28);
    m.compose(p.set(x, 4.6 * sc, z), q, s.set(2.7 * sc, 2.2 * sc, 2.7 * sc)); cr.setMatrixAt(i, m);
    c.setHSL(0.24 + 0.08 * hash(i + seed + 3), 0.42 + 0.2 * r, 0.2 + 0.1 * hash(i + seed + 9)); cr.setColorAt(i, c);
  }
  tr.castShadow = cr.castShadow = true; cr.receiveShadow = true;
  group.add(tr, cr);
}
function buildOSMTrees(polys, lines, nodes) {
  const list = nodes.map(p => [p[0], p[1], 1]);
  for (const l of lines) if (l.tags.natural === 'tree_row') {
    for (let i = 0; i < l.pts.length - 1; i++) { const a = l.pts[i], b = l.pts[i + 1], d = Math.hypot(b[0] - a[0], b[1] - a[1]); for (let t = 0; t < d; t += 8) list.push([a[0] + (b[0] - a[0]) * t / d, a[1] + (b[1] - a[1]) * t / d, 1]); }
  }
  for (const p of polys) {
    const t = p.tags; let dens = 0;
    if (/wood|forest|orchard/.test((t.natural || '') + (t.landuse || ''))) dens = 1 / 90;
    else if (/park|garden/.test(t.leisure || '') || t.natural === 'scrub') dens = 1 / 400;
    if (!dens) continue;
    const r = p.outer; let minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9;
    for (const q of r) { minx = Math.min(minx, q[0]); maxx = Math.max(maxx, q[0]); minz = Math.min(minz, q[1]); maxz = Math.max(maxz, q[1]); }
    const want = Math.min(4000, area(r) * dens) | 0;
    for (let k = 0, tries = 0; k < want && tries < want * 4; tries++) {
      const x = minx + (maxx - minx) * Math.random(), z = minz + (maxz - minz) * Math.random();
      if (inPoly(x, z, r) && insideBuilding(x, z) < 0) { list.push([x, z, 1]); k++; }
    }
  }
  makeTrees(list, L.tree, 11);
}
// canopy detection straight from the satellite image: dark, saturated green pixels -> trees
function buildSatTrees(roadPolys) {
  if (!IMGDATA) return;
  const list = [], step = 5.5;
  for (let z = -HALF; z < HALF; z += step) for (let x = -HALF; x < HALF; x += step) {
    const jx = x + (hash(x * 7.1 + z) - 0.5) * step, jz = z + (hash(z * 3.3 - x) - 0.5) * step;
    const px = satPixel(jx, jz); if (!px) continue;
    const [r, g, b] = px, lum = 0.3 * r + 0.59 * g + 0.11 * b;
    const green = g > r * 1.06 && g > b * 1.12 && lum < 105 && lum > 18;
    if (!green) continue;
    if (hash(jx * 13 + jz * 7) > 0.62) continue;
    if (insideBuilding(jx, jz) >= 0) continue;
    list.push([jx, jz, 0.8 + (105 - lum) / 120]);
    if (list.length >= TREE_CAP) break;
  }
  makeTrees(list, L.satTree, 101);
  return list.length;
}

// ---------------------------------------------------------------- labels
const LABELS = [];
function buildLabels() {
  const named = BLD.filter(b => b.tags.name).sort((a, b) => (b.maxx - b.minx) * (b.maxz - b.minz) - (a.maxx - a.minx) * (a.maxz - a.minz)).slice(0, 80);
  for (const b of named) { const d = document.createElement('div'); d.className = 'lbl'; d.textContent = b.tags.name; $('labels').appendChild(d); LABELS.push({ b, d, v: new THREE.Vector3(b.cx, b.h + 3, b.cz) }); }
}
function updateLabels() {
  const on = $('lLbl').checked && (L.bld.visible || L.model.children.length > 0);
  const W = innerWidth, H = innerHeight, v = new THREE.Vector3();
  for (const l of LABELS) {
    v.copy(l.v).project(camera);
    const dist = camera.position.distanceTo(l.v);
    const show = on && v.z < 1 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1 && dist < (mode === 'orbit' ? CFG.size * 0.9 : 450);
    l.d.style.display = show ? 'block' : 'none';
    if (show) { l.d.style.left = ((v.x + 1) / 2 * W) + 'px'; l.d.style.top = ((1 - v.y) / 2 * H) + 'px'; l.d.style.opacity = Math.max(0.35, 1 - dist / (CFG.size)); }
  }
}

// ---------------------------------------------------------------- sun
function sunPos(date, lat, lon) {
  const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const Lm = (280.460 + 0.9856474 * n) % 360, g = ((357.528 + 0.9856003 * n) % 360) * D2R;
  const lam = (Lm + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * D2R, eps = (23.439 - 4e-7 * n) * D2R;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)), dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const gmst = ((18.697374558 + 24.06570982441908 * n) % 24 + 24) % 24;
  const H = (gmst * 15 + lon) * D2R - ra, ph = lat * D2R;
  const el = Math.asin(Math.sin(ph) * Math.sin(dec) + Math.cos(ph) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(ph) - Math.sin(ph) * Math.cos(H));
  return { el, az };
}
const sunDir = new THREE.Vector3();
function setSun(hour) {
  const d = new Date(); const ut = hour - 5.5; // IST
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0) + ut * 3600e3);
  const { el, az } = sunPos(date, CFG.lat, CFG.lon);
  sunDir.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
  const up = Math.max(0, Math.sin(el));
  sun.intensity = 0.2 + 2.6 * Math.min(1, up * 2.2);
  sun.color.setHSL(0.09, 0.6, 0.55 + 0.35 * Math.min(1, up * 3));
  hemi.intensity = 0.55 + 0.9 * Math.min(1, up * 2); amb.intensity = 0.2 + 0.25 * Math.min(1, up * 2);
  const sky = new THREE.Color().setHSL(0.58, 0.45, 0.25 + 0.5 * Math.min(1, up * 2.5)).lerp(new THREE.Color(0xf0a070), Math.max(0, 0.35 - up) * 1.2);
  scene.background.copy(sky); scene.fog.color.copy(sky);
  const hh = Math.floor(hour), mm = Math.round((hour - hh) * 60);
  $('sunTxt').textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} IST · elev ${(el / D2R).toFixed(0)}° · az ${((az / D2R + 360) % 360).toFixed(0)}°`;
}
function placeSunShadow(cx, cz, extent) {
  const d = Math.max(extent, 60);
  sun.position.set(cx + sunDir.x * d * 2, Math.max(20, sunDir.y * d * 2), cz + sunDir.z * d * 2);
  sun.target.position.set(cx, 0, cz);
  const c = sun.shadow.camera; c.left = c.bottom = -d; c.right = c.top = d; c.near = 1; c.far = d * 5; c.updateProjectionMatrix();
}

// ---------------------------------------------------------------- controls
let mode = 'orbit';
const orbit = new MapControls(camera, renderer.domElement);
orbit.enableDamping = true; orbit.maxPolarAngle = Math.PI * 0.47; orbit.minDistance = 20; orbit.maxDistance = CFG.size * 2.2; orbit.screenSpacePanning = false;
const plc = new PointerLockControls(camera, document.body);
const keys = {}, P = { pos: new THREE.Vector3(), vy: 0, onGround: true, runLock: Q.get('walkrun') === '1', eye: 1.68, yaw: 0, pitch: 0 };
let auto = null; // auto-walk state
const isTouch = matchMedia('(pointer:coarse)').matches;

function resetOrbit() { camera.position.set(-CFG.size * 0.32, CFG.size * 0.34, CFG.size * 0.42); orbit.target.set(0, 0, 0); orbit.update(); }
function setMode(m) {
  mode = m;
  $('mOrbit').classList.toggle('on', m === 'orbit'); $('mWalk').classList.toggle('on', m === 'walk');
  $('cross').style.display = m === 'walk' ? 'block' : 'none';
  $('joy').style.display = m === 'walk' && isTouch ? 'block' : 'none';
  orbit.enabled = m === 'orbit';
  if (m === 'walk') {
    const t = orbit.target; spawn(t.x, t.z);
    camera.position.set(P.pos.x, P.eye, P.pos.z);
    camera.rotation.set(0, 0, 0, 'YXZ');
    camera.lookAt(P.pos.x, P.eye, P.pos.z - 10);
    if (!isTouch) $('hint').style.display = 'block';
    camera.near = 0.1; camera.updateProjectionMatrix();
    // face along the nearest path if there is one
    for (const n of GRAPH.values()) if (n.p[0] === P.pos.x && n.p[1] === P.pos.z && n.nb.size) { const q = GRAPH.get([...n.nb][0]).p; camera.lookAt(q[0], P.eye, q[1]); break; }
  } else {
    plc.unlock(); stopAuto(); $('hint').style.display = 'none';
    orbit.target.set(P.pos.x || 0, 0, P.pos.z || 0); camera.near = 1; camera.updateProjectionMatrix();
    camera.position.set(orbit.target.x - 220, 260, orbit.target.z + 280); orbit.update();
  }
}
function spawn(x, z) {
  // prefer the nearest campus path/road node (avoids spawning in enclosed courtyards)
  let best = null, bd = 150 * 150;
  for (const n of GRAPH.values()) { const d = (n.p[0] - x) ** 2 + (n.p[1] - z) ** 2; if (d < bd && insideBuilding(n.p[0], n.p[1]) < 0) { bd = d; best = n.p; } }
  if (best) { P.pos.set(best[0], 0, best[1]); return; }
  // otherwise spiral out until we're on open ground
  for (let r = 0; r < 300; r += 3) for (let a = 0; a < 6.28; a += 0.6) {
    const px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
    if (insideBuilding(px, pz) < 0) { P.pos.set(px, 0, pz); return; }
    if (!r) break;
  }
  P.pos.set(x, 0, z);
}
function free(x, z, y) { const rad = 0.35; return insideBuilding(x, z, y) < 0 && insideBuilding(x + rad, z, y) < 0 && insideBuilding(x - rad, z, y) < 0 && insideBuilding(x, z + rad, y) < 0 && insideBuilding(x, z - rad, y) < 0; }

addEventListener('keydown', e => {
  keys[e.code] = true;
  if (mode !== 'walk') return;
  if (e.code === 'Space' && P.onGround) { P.vy = 4.6; P.onGround = false; e.preventDefault(); }
  if (e.code === 'KeyR') toggleRun();
  if (e.code === 'KeyT') auto ? stopAuto() : startAuto();
});
addEventListener('keyup', e => { keys[e.code] = false; });
renderer.domElement.addEventListener('click', e => {
  if (mode === 'walk' && !isTouch) { try { plc.lock(); } catch (er) { } $('hint').style.display = 'none'; return; }
  if (mode === 'orbit') pick(e);
});
function toggleRun() { P.runLock = !P.runLock; $('mRun').classList.toggle('on', P.runLock); }

// touch: left joystick + drag to look
const joy = { x: 0, y: 0, id: null }, look = { id: null, x: 0, y: 0 };
$('joy').addEventListener('pointerdown', e => { joy.id = e.pointerId; $('joy').setPointerCapture(e.pointerId); joyMove(e); });
$('joy').addEventListener('pointermove', e => { if (e.pointerId === joy.id) joyMove(e); });
$('joy').addEventListener('pointerup', () => { joy.id = null; joy.x = joy.y = 0; $('joy').firstChild.style.transform = ''; });
function joyMove(e) { const r = $('joy').getBoundingClientRect(); let dx = (e.clientX - r.left - 60) / 50, dy = (e.clientY - r.top - 60) / 50; const l = Math.hypot(dx, dy); if (l > 1) { dx /= l; dy /= l; } joy.x = dx; joy.y = dy; $('joy').firstElementChild.style.transform = `translate(${dx * 40}px,${dy * 40}px)`; }
renderer.domElement.addEventListener('pointerdown', e => { if (mode === 'walk' && isTouch) { look.id = e.pointerId; look.x = e.clientX; look.y = e.clientY; } });
renderer.domElement.addEventListener('pointermove', e => {
  if (e.pointerId !== look.id) return;
  const eu = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
  eu.y -= (e.clientX - look.x) * 0.005; eu.x = Math.max(-1.4, Math.min(1.4, eu.x - (e.clientY - look.y) * 0.005));
  camera.quaternion.setFromEuler(eu); look.x = e.clientX; look.y = e.clientY;
});
renderer.domElement.addEventListener('pointerup', e => { if (e.pointerId === look.id) look.id = null; });

// auto loop along the pedestrian graph
function startAuto() {
  if (!GRAPH.size) return;
  if (mode !== 'walk') setMode('walk');
  let best = null, bd = 1e18;
  for (const [id, n] of GRAPH) { if (!n.nb.size) continue; const d = (n.p[0] - P.pos.x) ** 2 + (n.p[1] - P.pos.z) ** 2; if (d < bd) { bd = d; best = id; } }
  if (best == null) return;
  P.pos.set(GRAPH.get(best).p[0], 0, GRAPH.get(best).p[1]);
  auto = { prev: null, cur: best, next: pickNext(null, best) };
  $('mAuto').classList.add('on');
}
function stopAuto() { auto = null; $('mAuto').classList.remove('on'); }
function pickNext(prev, cur) {
  const n = GRAPH.get(cur), opts = [...n.nb].filter(k => k !== prev);
  if (!opts.length) return prev;
  if (prev == null || opts.length === 1) return opts[(Math.random() * opts.length) | 0];
  // prefer going straight
  const a = GRAPH.get(prev).p, b = n.p, h0 = Math.atan2(b[1] - a[1], b[0] - a[0]);
  let best = opts[0], bs = -1e9;
  for (const k of opts) { const c = GRAPH.get(k).p, h = Math.atan2(c[1] - b[1], c[0] - b[0]); const s = Math.cos(h - h0) + Math.random() * 1.1; if (s > bs) { bs = s; best = k; } }
  return best;
}

// picking
const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
function pick(e) {
  if (!bMesh || !L.bld.visible) return;
  mouse.set(e.clientX / innerWidth * 2 - 1, -e.clientY / innerHeight * 2 + 1); ray.setFromCamera(mouse, camera);
  const hit = ray.intersectObject(bMesh)[0];
  const box = $('info');
  if (!hit) { box.style.display = 'none'; return; }
  const b = buildingAtFace(hit.faceIndex), t = b.tags, [lat, lon] = toLL(b.cx, b.cz);
  const rows = [['Type', t.building], ['Height', b.h.toFixed(1) + ' m' + (t.height ? '' : ' (est.)')], ['Levels', t['building:levels']], ['Operator', t.operator], ['Address', [t['addr:housename'], t['addr:street']].filter(Boolean).join(', ')], ['Footprint', area(b.ring).toFixed(0) + ' m²'], ['Lat, lon', lat.toFixed(5) + ', ' + lon.toFixed(5)]].filter(r => r[1]);
  box.innerHTML = '';
  const h = document.createElement('h3'); h.textContent = t.name || 'Building'; box.appendChild(h);
  const tb = document.createElement('table');
  for (const [k, v] of rows) { const tr = tb.insertRow(); tr.insertCell().textContent = k; tr.insertCell().textContent = v; }
  box.appendChild(tb);
  const a = document.createElement('a'); a.href = `https://www.openstreetmap.org/${b.id[0] === 'w' ? 'way' : 'relation'}/${b.id.slice(1)}`; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Edit / view in OSM ↗'; box.appendChild(a);
  box.style.display = 'block';
}

// ---------------------------------------------------------------- minimap
const MINI = { img: null, c: $('mini'), ctx: $('mini').getContext('2d') };
function drawMini() {
  const { c, ctx, img } = MINI; const S = c.width; ctx.clearRect(0, 0, S, S);
  if (img) ctx.drawImage(img.canvas, 0, 0, S, S); else { ctx.fillStyle = '#333'; ctx.fillRect(0, 0, S, S); }
  const b = img ? img.bounds : BB;
  const toM = (x, z) => { const [lat, lon] = toLL(x, z); const u = (lon - b.w) / (b.e - b.w); const v = img && img.mercator !== false ? (lat2t(lat, 20) - lat2t(b.n, 20)) / (lat2t(b.s, 20) - lat2t(b.n, 20)) : (b.n - lat) / (b.n - b.s); return [u * S, v * S]; };
  const p = mode === 'walk' ? camera.position : orbit.target;
  const [mx, my] = toM(p.x, p.z);
  const dir = new THREE.Vector3(); camera.getWorldDirection(dir); const hd = Math.atan2(dir.x, -dir.z);
  ctx.save(); ctx.translate(mx, my); ctx.rotate(hd);
  ctx.fillStyle = 'rgba(224,103,60,.35)'; ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, 0, 38, -Math.PI / 2 - 0.5, -Math.PI / 2 + 0.5); ctx.fill();
  ctx.fillStyle = '#e0673c'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(0, 0, 7, 0, 6.29); ctx.fill(); ctx.stroke();
  ctx.restore();
  ctx.fillStyle = '#fff'; ctx.font = 'bold 20px system-ui'; ctx.fillText('N', S / 2 - 7, 22);
}
MINI.c.addEventListener('click', e => {
  const r = MINI.c.getBoundingClientRect(), u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
  const b = MINI.img ? MINI.img.bounds : BB; const lon = b.w + u * (b.e - b.w);
  const lat = MINI.img && MINI.img.mercator !== false ? t2lat(lat2t(b.n, 20) + v * (lat2t(b.s, 20) - lat2t(b.n, 20)), 20) : b.n - v * (b.n - b.s);
  const [x, z] = xz(lat, lon);
  if (mode === 'walk') { stopAuto(); spawn(x, z); } else { const d = new THREE.Vector3().subVectors(camera.position, orbit.target); orbit.target.set(x, 0, z); camera.position.copy(orbit.target).add(d); }
});

// ---------------------------------------------------------------- UI wiring
const sel = $('sceneSel');
for (const [k, s] of Object.entries(SCENES)) { const o = document.createElement('option'); o.value = k; o.textContent = s.title; if (k === SID) o.selected = true; sel.appendChild(o); }
sel.onchange = () => { const u = new URLSearchParams(location.search); u.set('scene', sel.value); for (const k of ['lat', 'lon', 'size', 'zoom']) u.delete(k); location.search = u.toString(); };
$('sceneTitle').textContent = CFG.title + (Q.has('lat') ? ' (custom centre)' : '');
$('toggle').onclick = () => { $('panel').classList.toggle('min'); $('toggle').textContent = $('panel').classList.contains('min') ? '+' : '–'; };
$('mOrbit').onclick = () => setMode('orbit');
$('mWalk').onclick = () => setMode('walk');
$('mAuto').onclick = () => auto ? stopAuto() : startAuto();
$('mRun').onclick = toggleRun;
$('reset').onclick = () => { stopAuto(); setMode('orbit'); resetOrbit(); };
const bind = (id, g) => { $(id).onchange = () => { g.visible = $(id).checked; }; };
bind('lSat', L.sat); bind('lBld', L.bld); bind('lRoad', L.road); bind('lTree', L.tree); bind('lSatTree', L.satTree); bind('lWater', L.water);
$('lShadow').onchange = () => { sun.castShadow = $('lShadow').checked; };
$('sun').oninput = () => setSun(+$('sun').value);
$('exp').onclick = () => {
  $('exp').textContent = 'Exporting…';
  new GLTFExporter().parse(world, glb => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' })); a.download = `${SID}.glb`; a.click();
    $('exp').textContent = 'Export GLB';
  }, err => { console.error(err); $('exp').textContent = 'Export failed'; }, { binary: true, maxTextureSize: 4096 });
};
if (Q.has('t')) $('sun').value = Q.get('t');
$('mRun').classList.toggle('on', P.runLock);

function resize() { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); }
addEventListener('resize', resize); resize();

// ---------------------------------------------------------------- main loop
const clock = new THREE.Clock(); let fpsT = 0, fpsN = 0, fps = 0;
const fwd = new THREE.Vector3(), right = new THREE.Vector3();
function step(dt) {
  if (mode === 'orbit') { orbit.update(); placeSunShadow(orbit.target.x, orbit.target.z, Math.min(CFG.size / 2, camera.position.distanceTo(orbit.target) * 1.1)); return; }
  const run = P.runLock !== !!(keys.ShiftLeft || keys.ShiftRight);
  let speed = run ? 5.2 : 1.45; // m/s
  if (auto) {
    const tgt = GRAPH.get(auto.next).p, dx = tgt[0] - P.pos.x, dz = tgt[1] - P.pos.z, d = Math.hypot(dx, dz);
    if (d < 0.6) { auto.prev = auto.cur; auto.cur = auto.next; auto.next = pickNext(auto.prev, auto.cur); }
    else {
      const s = Math.min(d, speed * dt); P.pos.x += dx / d * s; P.pos.z += dz / d * s;
      const want = Math.atan2(-dx, -dz), eu = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
      let dy = want - eu.y; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); eu.y += dy * Math.min(1, dt * 2.2); eu.x *= 1 - Math.min(1, dt * 2);
      camera.quaternion.setFromEuler(eu);
    }
  } else {
    let mx = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0) + joy.x;
    let mz = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0) - joy.y;
    if (isTouch && Math.hypot(joy.x, joy.y) > 0.92) speed = 5.2;
    const l = Math.hypot(mx, mz);
    if (l > 0) {
      if (l > 1) { mx /= l; mz /= l; }
      camera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize(); right.crossVectors(fwd, camera.up).normalize();
      const vx = (fwd.x * mz + right.x * mx) * speed * dt, vz = (fwd.z * mz + right.z * mx) * speed * dt;
      const y = P.pos.y + 0.3;
      if (free(P.pos.x + vx, P.pos.z, y)) P.pos.x += vx; // slide along walls
      if (free(P.pos.x, P.pos.z + vz, y)) P.pos.z += vz;
    }
  }
  P.vy -= 9.81 * dt; P.pos.y += P.vy * dt; if (P.pos.y <= 0) { P.pos.y = 0; P.vy = 0; P.onGround = true; }
  P.pos.x = Math.max(-HALF, Math.min(HALF, P.pos.x)); P.pos.z = Math.max(-HALF, Math.min(HALF, P.pos.z));
  const bob = P.onGround && (auto || Object.values(keys).some(Boolean) || joy.x || joy.y) ? Math.sin(clock.elapsedTime * (run ? 13 : 8)) * (run ? 0.05 : 0.025) : 0;
  camera.position.set(P.pos.x, P.pos.y + P.eye + bob, P.pos.z);
  placeSunShadow(P.pos.x, P.pos.z, 140);
  $('status').dataset.speed = (auto || keys.KeyW || keys.KeyA || keys.KeyS || keys.KeyD || joy.x || joy.y) ? (run ? 'running' : 'walking') : 'standing';
}
function loop() {
  const dt = Math.min(0.1, clock.getDelta());
  if ($('sunAnim').checked) { let h = +$('sun').value + dt * 0.25; if (h > 19.5) h = 5.5; $('sun').value = h; setSun(h); }
  step(dt);
  if (WIND) WIND.update(dt);
  renderer.render(scene, camera);
  updateLabels();
  if ((fpsN++ & 7) === 0) drawMini();
  fpsT += dt; if (fpsT > 0.5) { fps = fpsN / fpsT; fpsN = 0; fpsT = 0;
    const p = mode === 'walk' ? camera.position : orbit.target, [lat, lon] = toLL(p.x, p.z);
    $('status').textContent = `${mode === 'walk' ? (auto ? 'Auto loop · ' : '') + ($('status').dataset.speed || '') : 'Orbit'} · ${lat.toFixed(5)}°N ${lon.toFixed(5)}°E · ${fps.toFixed(0)} fps · ${BLD.length} buildings`;
    const w = WIND && WIND.at(p.x, p.z); if (w) $('status').textContent += ` · wind ${w.speed.toFixed(1)} m/s @ ${w.z} m`;
  }
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- boot
(async () => {
  setSun(+$('sun').value); resetOrbit();
  setLoad(5, 'Loading satellite imagery…');
  const [imgR, osmR, l1R] = await Promise.allSettled([loadImagery(), loadOSM(), loadLOD1()]);
  const L1 = l1R.status === 'fulfilled' ? l1R.value : null;
  if (l1R.status === 'rejected') console.error('LOD1 model failed', l1R.reason);
  const src = [];
  if (imgR.status === 'fulfilled') {
    IMG = imgR.value;
    try { IMGDATA = IMG.ctx.getImageData(0, 0, IMG.canvas.width, IMG.canvas.height); } catch (e) { IMGDATA = null; console.warn('imagery not readable (CORS) – roof tint & canopy detection off'); }
    buildGround(IMG); src.push(IMG.src);
  } else src.push('imagery failed');
  setLoad(65, 'Extruding buildings…');
  await new Promise(r => setTimeout(r, 20));
  let stats = '';
  if (osmR.status === 'fulfilled' || L1) {
    const d = osmR.status === 'fulfilled' ? parseOSM(osmR.value.json) : { polys: [], lines: [], trees: [] };
    OSMPOLYS = d.polys;
    if (L1) {
      const al = alignLOD1(L1, d.polys); LOD1AL = al;
      buildBuildings(lod1Polys(L1, al));
      d.polys = d.polys.filter(p => !(p.tags.building && p.tags.building !== 'no')); // LOD1 replaces OSM buildings
      src.push(`LOD1 ${L1.url.split('/').pop()} · ${L1.b.length} buildings · ${al.how}`);
    } else buildBuildings(d.polys);
    setLoad(78, 'Laying roads, water & trees…'); await new Promise(r => setTimeout(r, 20));
    buildRoads(d.lines); buildWater(d.polys, d.lines); buildOSMTrees(d.polys, d.lines, d.trees);
    buildLabels();
    if (osmR.status === 'fulfilled') src.push(osmR.value.src); else src.push('OSM failed: ' + osmR.reason);
    stats = `${BLD.length} buildings, ${GRAPH.size} path nodes`;
  } else { src.push('OSM failed: ' + osmR.reason); console.error(osmR.reason); }
  setLoad(90, 'Detecting tree canopy from imagery…'); await new Promise(r => setTimeout(r, 20));
  const nSat = buildSatTrees(); if (nSat) stats += `, ${nSat} canopy trees`;

  if (Q.get('model')) {
    setLoad(94, 'Loading complete model…', Q.get('model'));
    try {
      const g = await new GLTFLoader().loadAsync(Q.get('model'));
      g.scene.traverse(o => { if (o.isMesh) { o.castShadow = o.receiveShadow = true; } });
      L.model.add(g.scene); L.bld.visible = L.sat.visible = L.road.visible = L.tree.visible = L.satTree.visible = L.water.visible = false;
      ['lSat', 'lBld', 'lRoad', 'lTree', 'lSatTree', 'lWater'].forEach(i => $(i).checked = false);
      src.push('model: ' + Q.get('model'));
    } catch (e) { src.push('model failed'); console.error(e); }
  }
  $('srcTxt').textContent = src.join(' · ') + (stats ? ' · ' + stats : '');
  setLoad(100, 'Ready'); done();
  if (Q.get('pedestrian') === '1') setMode('walk');
  if (Q.get('auto') === '1') startAuto();
  // Wind: SCALED-UrbanFlow surrogate results (precomputed on the TIET LOD1 model). They are placed with the
  // same OSM-id alignment as the LOD1 buildings; if the GLB did not load, the centroids stored with the wind
  // data are matched against the OSM buildings instead.
  try {
    const sw = await loadScaledWind().catch(e => (console.warn('SCALED wind data missing', e), null));
    if (sw) {
      let off = LOD1AL;
      if (!off) {
        const al = alignLOD1({ b: (sw.meta.align || []).map(([osm, x, y]) => ({ osm, outer: [[x, y]] })) }, OSMPOLYS);
        off = al; src.push('wind ' + al.how);
      }
      const probes = await fetch('data/tiet_probes.json?v=20261203').then(r => r.ok ? r.json() : null).catch(() => null);
      WIND = initScaledWind({ scene, CFG, Q, $, data: sw, offset: off, probes, toLL, camera });
      src.push('wind: SCALED-UrbanFlow surrogate (precomputed)');
    } else src.push('wind: SCALED data not found (viewer/3d/data/tiet_scaled_wind.*)');
    $('srcTxt').textContent = src.join(' · ') + (stats ? ' · ' + stats : '');
  } catch (e) { console.error('wind layer failed', e); }
  window.THAPAR = { scene, camera, BLD, GRAPH, setMode, startAuto, CFG, WIND }; // debugging hook
  loop();
})();
