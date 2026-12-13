// GURUGRAM | World — "Wind (surrogate model)" layer, shown like the Bristol 8 km preview:
// speed colours on the ground for the chosen saved model layer + moving streaks at that height,
// with a Height slider over the saved layers. Data: SCALED-UrbanFlow mean flow precomputed for the
// Gurugram tile (data/gurugram_scaled_wind.json + .bin, written by postprocess.py). Nothing is solved in the browser.
import * as THREE from 'three';

const RAMP = [[0.19, 0.07, 0.23], [0.27, 0.42, 0.90], [0.13, 0.75, 0.86], [0.30, 0.95, 0.45], [0.83, 0.92, 0.22], [0.99, 0.62, 0.15], [0.86, 0.24, 0.06], [0.48, 0.02, 0.01]];
function ramp(t, out) {
  t = Math.max(0, Math.min(1, t)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(t)), f = t - i, a = RAMP[i], b = RAMP[i + 1];
  out[0] = a[0] + (b[0] - a[0]) * f; out[1] = a[1] + (b[1] - a[1]) * f; out[2] = a[2] + (b[2] - a[2]) * f;
  return out;
}
const dirName = d => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(((d % 360) + 360) % 360 / 22.5) % 16];

export async function loadWind(v, base = 'data/gurugram_scaled_wind') {
  const [mr, br] = await Promise.all([fetch(`${base}.json?${v}`), fetch(`${base}.bin?${v}`)]);
  if (!mr.ok || !br.ok) return null;
  const meta = await mr.json(), buf = await br.arrayBuffer();
  const n = meta.nx * meta.nz, nb = Math.ceil(n / 8), per = n * 4 + nb, layers = [];
  for (let l = 0; l < meta.layers.length; l++) {
    const o = l * per, E = new Int16Array(buf.slice(o, o + 2 * n)), N = new Int16Array(buf.slice(o + 2 * n, o + 4 * n)), bits = new Uint8Array(buf, o + 4 * n, nb);
    const ux = new Float32Array(n), uz = new Float32Array(n), solid = new Uint8Array(n);
    for (let k = 0; k < n; k++) { ux[k] = E[k] * meta.scale; uz[k] = -N[k] * meta.scale; solid[k] = (bits[k >> 3] >> (7 - (k & 7))) & 1; }
    const [z0, z1, label] = meta.layers[l];
    layers.push({ ux, uz, solid, z0, z1, label, from: meta.approach_from_deg[l] });
  }
  const pr = await fetch(`data/gurugram_probes.json?${v}`).then(r => r.ok ? r.json() : null).catch(() => null);
  return { data: { meta, layers }, probes: pr };
}

export function initWind({ scene, Q, $, data, probes = null, camera = null }) {
  const { meta, layers } = data, NX = meta.nx, NZ = meta.nz, dx = meta.dx;
  const x0 = meta.west, z0 = -meta.north;
  const st = {
    on: Q.get('wind') !== '0',
    U: Q.has('windU') ? Math.max(0.2, +Q.get('windU')) : (meta.uref || 3),
    li: Math.max(0, layers.findIndex(l => +Q.get('windZ') >= l.z0 && +Q.get('windZ') < l.z1)),
  };
  if (!Q.has('windZ')) st.li = 0;

  // ---------------------------------------------------------------- UI (Bristol-style)
  const sec = document.createElement('div'); sec.className = 'sec'; sec.id = 'windSec';
  sec.innerHTML = `
    <div>Wind (surrogate model)</div>
    <div class="sub" style="margin:0 0 4px;font-size:11px">SCALED-UrbanFlow results · viewer build 2026-12-05</div>
    <label class="t"><input type="checkbox" id="wOn"> Show airflow</label>
    <label class="t"><input type="checkbox" id="wStreak" checked> Show as moving streaks</label>
    <label class="t"><input type="checkbox" id="wCol" checked> Speed colours</label>
    <div class="row" style="align-items:center;margin:6px 0">
      <span style="color:var(--dim);font-size:12px;width:92px">Area</span>
      <select id="wArea" style="flex:1" disabled><option>Gurugram tile · ${dx} m cells</option></select>
    </div>
    <div style="font-size:12px;color:var(--dim);margin-top:6px">Height: <b id="wZt" style="color:var(--ink)"></b></div>
    <input type="range" id="wZ" min="0" max="${layers.length - 1}" step="1" aria-label="Height (saved model layer)">
    <div id="wLeg" style="margin:6px 0 2px">
      <div style="height:10px;border-radius:4px;background:linear-gradient(90deg,${RAMP.map(c => `rgb(${c.map(v => v * 255 | 0)})`).join(',')})"></div>
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--dim)"><span>slow</span><span id="wLegMid"></span><span id="wLegMax"></span></div>
    </div>
    <div class="row" style="align-items:center;margin:6px 0">
      <span style="color:var(--dim);font-size:12px;width:92px">Approach wind</span>
      <input id="wU" type="number" min="0.5" max="20" step="0.5" style="flex:1;font:inherit;color:var(--ink);background:rgba(255,255,255,.07);border:1px solid var(--line);border-radius:8px;padding:6px" aria-label="Approach wind speed at 8-12 m upwind (m/s)">
      <span style="color:var(--dim);font-size:12px">m/s</span>
    </div>
    <div class="sub" id="wStat" style="margin:4px 0"></div>
    <div class="row"><button id="wNpy" title="This saved layer as a NumPy array [u_east, v_north, speed] in m/s">Download layer (.npy)</button></div>
    <label class="t" style="margin-top:8px"><input type="checkbox" id="wPr" checked> Probe points (sensor sites)</label>
    <div id="wPrList" style="font-size:11px;line-height:1.45;max-height:190px;overflow:auto"></div>
    <div class="row"><button id="wPrCsv" title="Probe ids, names, latitude/longitude and model values at every layer">Download probes (.csv)</button></div>
    <div class="sub" style="margin:2px 0 0;font-size:11px">SCALED-UrbanFlow (VAE + latent U-Net) run on the shapefile buildings at 4 m voxels, time-averaged; shown here on an ${dx} m grid. Streaks move with the horizontal wind at the chosen height, sped up for display; speed colours show the same layer on the ground. "Approach wind" rescales speeds (wind at 8–12 m upwind). The 2 m layer is an estimate (4–8 m pattern scaled by the model's own profile). Not validated against measurements.</div>`;
  const anchor = document.getElementById('viewSec');
  anchor.parentNode.insertBefore(sec, anchor.nextSibling);
  $('wOn').checked = st.on; $('wZ').value = st.li; $('wU').value = st.U;

  // ---------------------------------------------------------------- scene objects
  const group = new THREE.Group(); group.name = 'wind'; scene.add(group);
  const tex = new THREE.DataTexture(new Uint8Array(NX * NZ * 4), NX, NZ, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter; tex.colorSpace = THREE.SRGBColorSpace;
  // speed colours lie on the ground (as in the Bristol viewer), just above the satellite imagery
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(NX * dx, NZ * dx), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.72, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -8, polygonOffsetUnits: -8 }));
  ground.rotation.x = -Math.PI / 2; ground.position.set(x0 + NX * dx / 2, 0.25, z0 + NZ * dx / 2); ground.renderOrder = 2; group.add(ground);

  const NP = 14000, TL = 12;
  const px = new Float32Array(NP), pz = new Float32Array(NP), life = new Float32Array(NP), trail = new Float32Array(NP * TL * 2);
  const lpos = new Float32Array(NP * (TL - 1) * 6), lcol = new Float32Array(NP * (TL - 1) * 8);
  const lgeo = new THREE.BufferGeometry();
  lgeo.setAttribute('position', new THREE.BufferAttribute(lpos, 3).setUsage(THREE.DynamicDrawUsage));
  lgeo.setAttribute('color', new THREE.BufferAttribute(lcol, 4).setUsage(THREE.DynamicDrawUsage));
  const streaks = new THREE.LineSegments(lgeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, toneMapped: false }));
  streaks.frustumCulled = false; streaks.renderOrder = 3; group.add(streaks);

  const L = () => layers[st.li];
  const vmax = () => Math.max(1, Math.ceil(1.7 * st.U * 2) / 2);
  function labels() {
    const l = L();
    $('wZt').textContent = `${l.label} above ground · approach from ${dirName(l.from)} (${l.from}°)`;
    $('wLegMid').textContent = (vmax() / 2).toFixed(1) + ' m/s'; $('wLegMax').textContent = vmax().toFixed(1) + ' m/s fast';
    $('wStat').textContent = `Saved layer ${st.li + 1} of ${layers.length} · ${NX}×${NZ} cells · ${(NX * dx / 1000).toFixed(1)} × ${(NZ * dx / 1000).toFixed(1)} km`;
  }
  function paint() {
    labels();
    const d = tex.image.data, l = L(), c = [0, 0, 0], vm = vmax();
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
      const k = j * NX + i, o = ((NZ - 1 - j) * NX + i) * 4; // texture row 0 = south edge
      if (l.solid[k]) { d[o + 3] = 0; continue; }
      ramp(Math.hypot(l.ux[k], l.uz[k]) * st.U / vm, c);
      d[o] = c[0] * 255; d[o + 1] = c[1] * 255; d[o + 2] = c[2] * 255; d[o + 3] = 255;
    }
    tex.needsUpdate = true;
  }
  function sample(x, zz) {
    const gx = (x - x0) / dx - 0.5, gz = (zz - z0) / dx - 0.5, i = Math.floor(gx), j = Math.floor(gz);
    if (i < 0 || j < 0 || i >= NX - 1 || j >= NZ - 1) return null;
    const l = L(); if (l.solid[Math.round(gz) * NX + Math.round(gx)]) return null;
    const fx = gx - i, fz = gz - j, k = j * NX + i, a = (1 - fx) * (1 - fz), b = fx * (1 - fz), cc = (1 - fx) * fz, e = fx * fz;
    return [l.ux[k] * a + l.ux[k + 1] * b + l.ux[k + NX] * cc + l.ux[k + NX + 1] * e, l.uz[k] * a + l.uz[k + 1] * b + l.uz[k + NX] * cc + l.uz[k + NX + 1] * e];
  }
  function seed(p) {
    for (let t = 0; t < 20; t++) { const x = x0 + Math.random() * NX * dx, zz = z0 + Math.random() * NZ * dx; if (sample(x, zz)) { px[p] = x; pz[p] = zz; break; } }
    life[p] = 1.5 + Math.random() * 3.5;
    for (let t = 0; t < TL; t++) { trail[(p * TL + t) * 2] = px[p]; trail[(p * TL + t) * 2 + 1] = pz[p]; }
  }
  for (let p = 0; p < NP; p++) seed(p);

  const col = [0, 0, 0];
  function update(dt) {
    ground.visible = st.on && $('wCol').checked;
    streaks.visible = st.on && $('wStreak').checked;
    if (!streaks.visible) return;
    const l = L(), y = Math.max(2, (l.z0 + l.z1) / 2), vm = vmax(), vis = 70; // display speed-up: 1 m/s of model wind -> 45 m/s on screen
    let n = 0;
    for (let p = 0; p < NP; p++) {
      life[p] -= dt;
      const v = sample(px[p], pz[p]);
      if (!v || life[p] <= 0) { seed(p); continue; }
      px[p] += v[0] * st.U * vis / 3 * dt; pz[p] += v[1] * st.U * vis / 3 * dt;
      const b = p * TL * 2; trail.copyWithin(b + 2, b, b + (TL - 1) * 2); trail[b] = px[p]; trail[b + 1] = pz[p];
      ramp(Math.hypot(v[0], v[1]) * st.U / vm, col);
      const fade = Math.min(1, life[p] * 2);
      for (let t = 0; t < TL - 1; t++) {
        const a = b + t * 2, o = n * 6, oc = n * 8;
        lpos[o] = trail[a]; lpos[o + 1] = y; lpos[o + 2] = trail[a + 1];
        lpos[o + 3] = trail[a + 2]; lpos[o + 4] = y; lpos[o + 5] = trail[a + 3];
        lcol[oc] = lcol[oc + 4] = 0.45 + 0.55 * col[0]; lcol[oc + 1] = lcol[oc + 5] = 0.45 + 0.55 * col[1]; lcol[oc + 2] = lcol[oc + 6] = 0.45 + 0.55 * col[2];
        lcol[oc + 3] = (1 - t / (TL - 1)) * fade; lcol[oc + 7] = (1 - (t + 1) / (TL - 1)) * fade;
        n++;
      }
    }
    lgeo.setDrawRange(0, n * 2);
    lgeo.attributes.position.needsUpdate = true; lgeo.attributes.color.needsUpdate = true;
  }

  // ---------------------------------------------------------------- probe points (sensor sites)
  const PR = (probes && probes.probes) || [];
  const prGroup = new THREE.Group(); group.add(prGroup);
  const poleM = new THREE.MeshBasicMaterial({ color: 0xffffff }), headM = new THREE.MeshBasicMaterial({ color: 0xff5a36 });
  const prLbl = [];
  for (const p of PR) {
    p.x = p.east; p.z = -p.north;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(2, 2, 120, 8), poleM); pole.position.set(p.x, 60, p.z); prGroup.add(pole);
    const head = new THREE.Mesh(new THREE.SphereGeometry(8, 16, 12), headM); head.position.set(p.x, 0, p.z); prGroup.add(head); p.head = head;
    const d = document.createElement('div'); d.className = 'lbl'; d.style.cssText = 'background:#ff5a36;color:#fff;font-weight:700'; d.textContent = p.id;
    (document.getElementById('labels') || document.body).appendChild(d); prLbl.push({ p, d });
  }
  const pv = new THREE.Vector3();
  function probeLayer(p) { if (st.li === 0) return p.est2 == null ? null : { s: p.est2, d: (p.layers['2'] || {}).d }; return p.layers[String(st.li + 1)]; } // viewer layer 0 = 2 m estimate, 1 = model layer 2 (4–8 m) ...
  function listProbes() {
    const l = L();
    $('wPrList').innerHTML = PR.map(p => { const v = probeLayer(p);
      return `<div><b style="color:#ff8a6a">${p.id}</b> ${p.name}<br><span style="color:var(--dim)">${p.lat != null ? p.lat.toFixed(5) + '°N ' + p.lon.toFixed(5) + '°E' : ''} · ${v ? `${(v.s * st.U / (probes.uref || 3)).toFixed(2)} m/s from ${Math.round(v.d)}° @ ${l.label}` : 'inside a building at this height'}</span></div>`; }).join('');
  }
  function updateProbes() {
    const on = st.on && $('wPr').checked; prGroup.visible = on;
    const l = L(), y = (l.z0 + l.z1) / 2;
    for (const { p, d } of prLbl) {
      p.head.position.y = y;
      if (!on || !camera) { d.style.display = 'none'; continue; }
      pv.set(p.x, 125, p.z).project(camera);
      if (pv.z > 1 || Math.abs(pv.x) > 1.1 || Math.abs(pv.y) > 1.1) { d.style.display = 'none'; continue; }
      d.style.display = 'block'; d.style.left = ((pv.x + 1) / 2 * innerWidth) + 'px'; d.style.top = ((1 - pv.y) / 2 * innerHeight) + 'px';
    }
  }
  $('wPr').onchange = () => updateProbes();
  $('wPrCsv').onclick = () => {
    const ks = Object.keys(PR[0] ? PR[0].layers : {}).sort((a, b) => a - b);
    const head = ['probe', 'name', 'lat', 'lon', 'east_m_from_tile_centre', 'north_m_from_tile_centre', ...ks.flatMap(k => [`speed_${4 * (k - 1)}-${4 * k}m_ms`, `dir_from_${4 * (k - 1)}-${4 * k}m_deg`])];
    const rows = PR.map(p => [p.id, `"${p.name}"`, p.lat, p.lon, p.east, p.north, ...ks.flatMap(k => p.layers[k] ? [(p.layers[k].s * st.U / (probes.uref || 3)).toFixed(3), p.layers[k].d.toFixed(0)] : ['', ''])]);
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([[head, ...rows].map(r => r.join(',')).join('\n')], { type: 'text/csv' }));
    a.download = `gurugram_SCALED_probes_U-${st.U}ms.csv`; a.click();
  };
  if (!PR.length) { $('wPr').parentNode.style.display = 'none'; $('wPrCsv').parentNode.style.display = 'none'; }

  $('wOn').onchange = () => { st.on = $('wOn').checked; };
  $('wZ').oninput = () => { st.li = +$('wZ').value; paint(); listProbes(); };
  $('wU').onchange = () => { st.U = Math.max(0.2, +$('wU').value || 3); paint(); listProbes(); };
  $('wNpy').onclick = () => {
    const l = L(), data = new Float32Array(NX * NZ * 3); const k3 = st.U / (meta.uref || 3);
    for (let k = 0; k < NX * NZ; k++) {
      const ue = l.ux[k] * (meta.uref || 3) * k3, vn = -l.uz[k] * (meta.uref || 3) * k3, s = l.solid[k];
      data[k * 3] = s ? NaN : ue; data[k * 3 + 1] = s ? NaN : vn; data[k * 3 + 2] = s ? NaN : Math.hypot(ue, vn);
    }
    let h = `{'descr': '<f4', 'fortran_order': False, 'shape': (${NZ}, ${NX}, 3), }`; while ((11 + h.length) % 64) h += ' '; h += '\n';
    const pre = new Uint8Array(10 + h.length); pre.set([0x93, 78, 85, 77, 80, 89, 1, 0, h.length & 255, h.length >> 8]);
    for (let i = 0; i < h.length; i++) pre[10 + i] = h.charCodeAt(i);
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([pre, data.buffer]));
    a.download = `gurugram_SCALED_wind_${l.label.replace(/[^0-9a-z–-]+/gi, '_')}_U-${st.U}ms_dx${dx}m_west${meta.west.toFixed(0)}_north${meta.north.toFixed(0)}.npy`; a.click();
  };
  paint(); if (PR.length) listProbes();
  return {
    update(dt) { update(dt); updateProbes(); },
    at(x, zz, near) { if (!st.on) return null; let v = sample(x, zz); if (!v && near) for (const [a, b] of [[12, 0], [-12, 0], [0, 12], [0, -12], [20, 20], [-20, -20]]) { v = sample(x + a, zz + b); if (v) break; } if (!v) return null; return { speed: Math.hypot(v[0], v[1]) * st.U, z: L().label }; },
    state: st,
  };
}
