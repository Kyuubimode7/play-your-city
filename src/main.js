import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildChunkGeometry, CHUNK } from './mesher.js';
import { buildGraph, createSim, WELL_CAPACITY } from './sim.js';
import { createWaterMesh, createWetMesh } from './waterMesh.js';
import { clipToPolygon } from './clip.js';
import { createRainFx } from './rainFx.js';
import { createEditor } from './editor.js';
import { createSaves } from './saves.js';
import { ask } from './ask.js';
import { loadContext } from './context.js';
import { createEnvironment } from './environment.js';

const COLORS = {
  1: '#8d6e4f', // soil
  2: '#6fae4a', // grass
  3: '#3d8fd6', // water
  4: '#b9b9b4', // concrete
  5: '#e3ddd0', // building
  6: '#9e9a92', // walls
  7: '#3a3a3a', // bedrock
};

// The published (GitHub Pages) build is load-only: no save slots, no "Set as default", no saving views.
const STATIC = import.meta.env.PROD;
if (STATIC) document.body.classList.add('static');
const meta = await (await fetch(`${import.meta.env.BASE_URL}voxels/meta.json`, { cache: 'no-store' })).json();
meta.materials[3] = 'recharge well';
const grids = {};
for (const name of Object.keys(meta.grids)) {
  const buf = await (await fetch(`${import.meta.env.BASE_URL}voxels/${name}.bin`, { cache: 'no-store' })).arrayBuffer();
  const mask = await (await fetch(`${import.meta.env.BASE_URL}voxels/${name}.mask.bin`)).arrayBuffer();
  grids[name] = { ...meta.grids[name], vox: new Uint8Array(buf), mask: new Uint8Array(mask) };
}

// ---------- scene ----------
// Phones (touch-only screens) get a view-only mode: no editing UI, lighter rendering.
// Override for testing with ?phone=1 / ?phone=0.
const phoneParam = new URLSearchParams(location.search).get('phone');
const PHONE = phoneParam !== null ? phoneParam === '1'
  : matchMedia('(hover: none) and (pointer: coarse)').matches || navigator.userAgentData?.mobile === true;
if (PHONE) document.body.classList.add('phone');
const renderer = new THREE.WebGLRenderer({ antialias: !PHONE, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, PHONE ? 1.5 : 2)); // phones are often 3x: far too many pixels
renderer.setSize(innerWidth, innerHeight);
renderer.localClippingEnabled = true; // context models are cut at the satellite edge
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color('#cfd8dc');
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.5, 9000);
const controls = new OrbitControls(camera, renderer.domElement);
// plan view uses a true orthographic camera; controls.object is always the active one
const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 20000);
const view = () => controls.object;
scene.add(new THREE.HemisphereLight('#ffffff', '#8a8070', 1.6));
const sun = new THREE.DirectionalLight('#ffffff', 1.4); // plain directional fill light, no shadows
sun.position.set(-200, 300, 150);
scene.add(sun);

// Both grids keep a thin overlap band at the seam; each is cut exactly at THISCURVE in the shader.
const polyXZ = meta.boundary.map(([x, y]) => [x, -y]);
const materials = {
  main: clipToPolygon(new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), polyXZ, false),
  rotated: clipToPolygon(new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), polyXZ, true),
};
const palette = {};
for (const [id, hex] of Object.entries(COLORS)) palette[id] = new THREE.Color(hex);

// Three.js space: X = rhino x, Y = rhino z (up), Z = -rhino y.
// Each grid is a group placed/rotated so its local voxel (i,j,k) maps to world.
const state = { visible: Object.fromEntries(Object.keys(COLORS).map(k => [k, true])), slice: meta.nz, gridOn: { main: true, rotated: true } };
const groups = {};
for (const [name, g] of Object.entries(grids)) {
  const grp = new THREE.Group();
  if (name === 'rotated') {
    grp.position.set(meta.rotated.origin[0], meta.zMin, -meta.rotated.origin[1]);
    grp.rotation.y = THREE.MathUtils.degToRad(meta.rotated.angleDeg);
  } else {
    grp.position.set(0, meta.zMin, 0);
  }
  // offset so local voxel indices start at x0,y0; voxel (i,j,k) occupies x in [x0+i, x0+i+1], rhino y likewise
  const inner = new THREE.Group();
  inner.position.set(g.x0, 0, -g.y0);
  grp.add(inner);
  scene.add(grp);
  groups[name] = { grp, inner, chunks: new Map() };
}

function buildChunk(name, cx, cy, cz) {
  const { inner, chunks } = groups[name], key = `${cx},${cy},${cz}`;
  const old = chunks.get(key);
  if (old) { old.geometry.dispose(); inner.remove(old); chunks.delete(key); }
  const geo = buildChunkGeometry(grids[name], cx, cy, cz, state, palette);
  if (geo) {
    const m = new THREE.Mesh(geo, materials[name]);
    m.userData.chunk = true; inner.add(m); chunks.set(key, m);
  }
}
function rebuild() {
  for (const [name, g] of Object.entries(grids)) {
    for (let cz = 0; cz < g.nz; cz += CHUNK)
      for (let cy = 0; cy < g.ny; cy += CHUNK)
        for (let cx = 0; cx < g.nx; cx += CHUNK) buildChunk(name, cx, cy, cz);
    groups[name].grp.visible = state.gridOn[name];
  }
}
// remesh the chunk holding (i,j,k) plus any neighbour chunk that shares a face with it
// chunks touched by edits are collected here and rebuilt once (flushRemesh), so big brushes stay fast
const dirty = new Set();
function flushRemesh() {
  for (const key of dirty) { const [name, ...c] = key.split(','); buildChunk(name, ...c.map(Number)); }
  dirty.clear();
}
function remeshAround(name, i, j, k) {
  const g = grids[name], set = dirty;
  for (const [di, dj, dk] of [[0, 0, 0], [-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]]) {
    const a = i + di, b = j + dj, c = k + dk;
    if (a < 0 || b < 0 || c < 0 || a >= g.nx || b >= g.ny || c >= g.nz) continue;
    set.add(`${name},${a - (a % CHUNK)},${b - (b % CHUNK)},${c - (c % CHUNK)}`);
  }
}

const t0 = performance.now();
rebuild();
console.info(`meshed in ${(performance.now() - t0).toFixed(0)} ms`);

// ---------- camera ----------
function fitOrtho(halfH) {
  const a = innerWidth / innerHeight;
  Object.assign(ortho, { top: halfH, bottom: -halfH, left: -halfH * a, right: halfH * a });
  ortho.updateProjectionMatrix();
}
const box = new THREE.Box3().setFromObject(scene);
const center = box.getCenter(new THREE.Vector3());
const size = box.getSize(new THREE.Vector3()).length();
controls.target.copy(center);
// cloudy sky + a ground plane that fades into the horizon (visual only, built after the bounds above)
const env = createEnvironment(scene, camera, { center, groundY: 10 });
let overcast = 0;
// Sky on/off (Settings). Off = a plain background in the horizon colour and no sky rendering at all. Remembered.
let skyOn = localStorage.getItem('sky') !== 'off';
const plainSky = new THREE.Color();
camera.position.copy(center).add(new THREE.Vector3(-0.35, 0.45, 0.6).multiplyScalar(size));
// the camera (3D pose, plan view on/off and plan zoom) survives reloads: saved on every move and when the page closes
let plan = false; // plan view on/off (see setPlan)
const savedCam = (() => { try { return JSON.parse(localStorage.getItem('cam')); } catch { return null; } })();
if (savedCam) {
  camera.position.fromArray(savedCam.p);
  controls.target.fromArray(savedCam.t);
}
controls.update();
function saveCam() {
  localStorage.setItem('cam', JSON.stringify({ p: camera.position.toArray(), t: controls.target.toArray(), plan, half: ortho.top / ortho.zoom }));
}
controls.addEventListener('change', () => saveCam());
addEventListener('pagehide', () => saveCam());

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  fitOrtho(ortho.top);
  renderer.setSize(innerWidth, innerHeight);
});
// ---------- rain simulation ----------
const tg = performance.now();
const graph = buildGraph(grids, meta);
const sim = createSim(graph, grids);
const water = {}, wetMeshes = [];
for (const name of Object.keys(grids)) {
  water[name] = createWaterMesh(graph, sim, name, polyXZ);
  groups[name].inner.add(water[name].mesh);
  const wet = createWetMesh(graph, sim, name, polyXZ); // darkens soil/grass that has soaked up water
  groups[name].inner.add(wet.mesh);
  wetMeshes.push(wet);
}
const outlets = graph.outlet.reduce((a, b) => a + b, 0);
console.info(
  `${graph.N.toLocaleString()} columns, ${graph.seamLinks} seam links, ${outlets} outlets\ngraph built in ${(performance.now() - tg).toFixed(0)} ms`);

const STEP_SECONDS = 2; // simulated seconds per step
const ui = {
  reset: document.getElementById('reset'),
  rain: document.getElementById('rain'), speed: document.getElementById('speed'),
  info: document.getElementById('simInfo'),
};
const running = true; // the sim always runs; it rains whenever the intensity slider is above 0
// ---------- rain effects ----------
const rth = THREE.MathUtils.degToRad(meta.rotated.angleDeg), rc = Math.cos(rth), rs = Math.sin(rth), ro = meta.rotated.origin;
function groundAt(X, Z) {
  const x = X, y = -Z;
  const dx = x - ro[0], dy = y - ro[1];
  for (const [name, u, v] of [['rotated', dx * rc + dy * rs, -dx * rs + dy * rc], ['main', x, y]]) {
    const g = grids[name], i = Math.floor(u - g.x0), j = Math.floor(v - g.y0);
    if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) continue;
    const k = graph.colId[name][i + g.nx * j];
    if (k >= 0) return meta.zMin + sim.ground[k] + sim.water[k];
  }
  return null;
}
const rainFx = createRainFx(scene, controls, groundAt);
const soundBtn = document.getElementById('sound');
soundBtn.onclick = () => { rainFx.initAudio(); rainFx.setMuted(!rainFx.muted); soundBtn.textContent = rainFx.muted ? 'Sound: OFF' : 'Sound: ON'; };

let raining = false;
ui.reset.onclick = () => { sim.reset(); redrawWater(); };
const label = () => {
  raining = +ui.rain.value > 0;
  if (raining) rainFx.initAudio(); // audio may only start after a user gesture; the slider is one
  document.getElementById('rainVal').textContent = raining ? `${ui.rain.value} mm/h` : 'no rain';
  document.getElementById('speedVal').textContent = `${ui.speed.value}×`;
};
ui.rain.value = 50; // start raining at 50 mm/h (set here too: browsers can restore an old slider value on reload)
ui.rain.oninput = ui.speed.oninput = label;
ui.rain.onchange = ui.speed.onchange = label;
label();
function redrawWater() { for (const w of Object.values(water)) w.update(0.002); for (const w of wetMeshes) w.update(); }

function fmtTime(s) { const m = Math.floor(s / 60); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; }
function simFrame() {
  if (!running) return;
  const rain = raining ? +ui.rain.value : 0;
  for (let n = 0; n < +ui.speed.value; n++) sim.step(STEP_SECONDS, rain);
  redrawWater();
  let stored = 0, wet = 0, deepest = 0;
  for (let k = 0; k < graph.N; k++) { const w = sim.water[k]; stored += w; if (w > 0.002) wet++; if (w > deepest) deepest = w; }
  const s = sim.stats;
  ui.info.textContent =
    `${raining ? `raining ${ui.rain.value} mm/h` : 'NOT raining (draining)'}\ntime ${fmtTime(s.time)}\nrain fallen ${(s.rained * 1000 / graph.N).toFixed(1)} mm avg\n` +
    `on surface ${stored.toFixed(0)} m³, drained ${s.outflow.toFixed(0)} m³\n` +
    `soaked in ${s.infiltrated.toFixed(0)} m³, evaporated ${s.evaporated.toFixed(1)} m³\n` +
    (() => { const w = sim.wellSummary(); return `wells ${w.count}: holding ${w.stored.toFixed(1)}/${w.cap.toFixed(0)} m³, recharged ${s.recharged.toFixed(1)} m³\n`; })() +
    `wet columns ${wet.toLocaleString()}, deepest ${deepest.toFixed(2)} m`;
}

let last = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now();
  rainFx.update((now - last) / 1000, +ui.rain.value, running && raining);
  last = now;
  // clouds follow rain intensity (0-200 mm/h slider; ~80 mm/h = full overcast); clear with sun when it's not raining
  overcast += ((running && raining ? Math.min(1, Math.sqrt(+ui.rain.value / 80)) : 0) - overcast) * 0.01;
  env.setOvercast(overcast); env.update();
  simFrame(); controls.update(); if (skyOn && view() === camera) env.renderSky(renderer); // plan view looks straight down: no sky
  else scene.background = plainSky.copy(env.sky.material.uniforms.uHorizon.value);
  renderer.render(scene, view()); });
// ---------- editor ----------
const bandAt = new Map(graph.band.map(b => [`${b.name},${b.i},${b.j}`, b]));
const toWorldXY = (name, u, v) => name === 'rotated' ? [ro[0] + u * rc - v * rs, ro[1] + u * rs + v * rc] : [u, v];
const toGridIJ = (name, x, y) => {
  const g = grids[name];
  const [u, v] = name === 'rotated' ? [(x - ro[0]) * rc + (y - ro[1]) * rs, -(x - ro[0]) * rs + (y - ro[1]) * rc] : [x, y];
  return [Math.floor(u - g.x0), Math.floor(v - g.y0)];
};
const BEDROCK = 7, LOCKED = new Set([BEDROCK, 5]); // bedrock + building concrete can't be broken or placed
// mode: 'place' (empty cell), 'replace' (swap an existing, unlocked block), v = 0 breaks
function canEdit(name, i, j, k, v, mode = 'place') {
  const g = grids[name];
  if (i < 0 || j < 0 || k < 1 || i >= g.nx || j >= g.ny || k >= g.nz) return false;
  const c = i + g.nx * j;
  if (g.mask[c] !== 1 || !g.vox[c]) return false; // owned column inside the world footprint
  const cur = g.vox[c + g.nx * g.ny * k];
  if (LOCKED.has(v)) return false;
  if (v === 0) return cur !== 0 && !LOCKED.has(cur);
  if (mode === 'replace') return cur !== 0 && !LOCKED.has(cur) && cur !== v;
  return cur === 0;
}
function columnTop(g, c) {
  for (let z = g.nz - 1; z >= 0; z--) if (g.vox[c + g.nx * g.ny * z]) return z + 1;
  return 0;
}
function writeVoxel(name, i, j, k, v) {
  const g = grids[name], c = i + g.nx * j;
  g.vox[c + g.nx * g.ny * k] = v;
  remeshAround(name, i, j, k);
  const node = graph.colId[name][c];
  if (node >= 0) sim.updateColumn(node);
  const b = bandAt.get(`${name},${i},${j}`);
  if (b) b.ground = columnTop(g, c);
}
const undoStack = [], redoStack = [];
// one entry per click: every voxel changed (incl. seam-band mirrors) with its old value
function applyCell(name, i, j, k, v, changes) {
  const g = grids[name];
  const old = g.vox[i + g.nx * (j + g.ny * k)];
  writeVoxel(name, i, j, k, v);
  changes.push([name, i, j, k, old]);
  // keep the other grid's seam-band copy in step so the clipped view matches
  const [x, y] = toWorldXY(name, g.x0 + i + 0.5, g.y0 + j + 0.5);
  const other = name === 'main' ? 'rotated' : 'main', og = grids[other];
  const [oi, oj] = toGridIJ(other, x, y);
  if (oi >= 0 && oj >= 0 && oi < og.nx && oj < og.ny && og.mask[oi + og.nx * oj] === 2) {
    changes.push([other, oi, oj, k, og.vox[oi + og.nx * (oj + og.ny * k)]]);
    writeVoxel(other, oi, oj, k, v);
  }
}
function editCells(name, cells, v, mode = 'place') {
  const changes = [];
  for (const [i, j, k] of cells) if (canEdit(name, i, j, k, v, mode)) applyCell(name, i, j, k, v, changes);
  flushRemesh();
  if (!changes.length) return 0;
  undoStack.push(changes);
  if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0; // a new edit drops the redo history
  redrawWater();
  updateEditInfo();
  return changes.length;
}
function setVoxel(name, i, j, k, v) { return editCells(name, [[i, j, k]], v); }
// write an entry's stored values back (last first) and return the inverse entry, so undo and redo are the same step
function swapIn(changes) {
  const back = [];
  for (let n = changes.length - 1; n >= 0; n--) {
    const [name, i, j, k, v] = changes[n], g = grids[name];
    back.push([name, i, j, k, g.vox[i + g.nx * (j + g.ny * k)]]);
    writeVoxel(name, i, j, k, v);
  }
  return back;
}
function undo() { step(undoStack, redoStack); }
function redo() { step(redoStack, undoStack); }
function step(from, to) {
  const changes = from.pop();
  if (!changes) return;
  to.push(swapIn(changes));
  flushRemesh();
  redrawWater();
  editor.redrawSel(); editor.refresh();
  updateEditInfo();
}
const editor = createEditor({ grids, groups, state, camera, dom: renderer.domElement, palette, canEdit, editCells, controls });
if (PHONE) { editor.setEnabled(false); ui.speed.value = 3; label(); ui.speed.fill?.(); } // view only; a lighter sim

// ---------- hotbar ----------
const PICKAXE_SVG = `<svg viewBox="0 0 16 16" shape-rendering="crispEdges">
  <path fill="#6b4a2b" d="M3 12h2v2H3zM5 10h2v2H5zM7 8h2v2H7zM9 6h2v2H9z"/>
  <path fill="#8a6a43" d="M4 11h1v1H4zM6 9h1v1H6zM8 7h1v1H8z"/>
  <path fill="#9aa3ad" d="M6 2h5v1H6zM11 3h2v1h-2zM13 4h1v3h-1zM14 7h1v4h-1zM5 3h1v1H5z"/>
  <path fill="#d5dbe1" d="M7 3h4v1H7zM11 4h2v1h-2zM12 5h1v2h-1zM13 7h1v3h-1z"/>
  <path fill="#5e6670" d="M10 5h2v1h-2zM11 6h1v1h-1z"/></svg>`;
const shade = (hex, f) => '#' + new THREE.Color(hex).multiplyScalar(f).getHexString();
const cubeSvg = hex => `<svg viewBox="0 0 32 32"><path fill="${hex}" d="M16 3 29 9.5 16 16 3 9.5z"/>
  <path fill="${shade(hex, 0.78)}" d="M3 9.5 16 16v13L3 22.5z"/><path fill="${shade(hex, 0.6)}" d="M29 9.5 16 16v13l13-6.5z"/>
  <path fill="none" stroke="#0004" stroke-width=".8" d="M16 3 29 9.5v13L16 29 3 22.5v-13zM16 16 3 9.5M16 16l13-6.5M16 16v13"/></svg>`;
const SELECT_SVG = `<svg viewBox="0 0 32 32"><rect x="4" y="4" width="20" height="20" fill="#2fd6ff33" stroke="#2fd6ff" stroke-width="2" stroke-dasharray="4 3"/>
  <path d="M17 15 28 20l-5 1.6 3.6 4.6-2.2 1.7-3.6-4.6L18 27z" fill="#fff" stroke="#222" stroke-width="1.2" stroke-linejoin="round"/></svg>`;
const SLOTS = [{ tool: 'select', name: 'Select' }, { tool: 'pick', name: 'Pickaxe' }, ...[1, 2, 3, 4, 6].map(id => ({ tool: 'block', id, name: meta.materials[id] }))];
const hotbar = document.getElementById('hotbar'), slotEls = [];
SLOTS.forEach((s, n) => {
  const el = document.createElement('button');
  el.className = 'slot';
  el.title = `${s.name} (${n + 1})`;
  el.innerHTML = s.tool === 'select' ? SELECT_SVG : s.tool === 'pick' ? PICKAXE_SVG : cubeSvg(COLORS[s.id]);
  el.onclick = () => selectSlot(n);
  hotbar.appendChild(el); slotEls.push(el);
});
const slotLabel = document.getElementById('slotLabel');
let slot = 0;
function selectSlot(n) {
  slot = (n + SLOTS.length) % SLOTS.length;
  const s = SLOTS[slot];
  editor.tool = s.tool;
  if (s.tool === 'block') editor.material = s.id;
  slotEls.forEach((el, k) => el.classList.toggle('on', k === slot));
  slotLabel.textContent = s.name;
  slotLabel.classList.remove('fade'); void slotLabel.offsetWidth; slotLabel.classList.add('fade');
  editor.refresh(); updateEditInfo();
}
// mouse wheel over the hotbar scrolls slots, like Minecraft (the canvas wheel stays zoom)
hotbar.addEventListener('wheel', e => { e.preventDefault(); selectSlot(slot + Math.sign(e.deltaY)); }, { passive: false });

const editInfo = { textContent: '' }; // build info panel removed; kept for the hover/undo text
const statsBtn = document.getElementById('statsBtn');
statsBtn.onclick = () => {
  const show = ui.info.style.display === 'none';
  ui.info.style.display = show ? 'block' : 'none';
  statsBtn.textContent = show ? 'Hide stats ▴' : 'Show stats ▾';
};
function updateEditInfo() {
  const h = editor.hit;
  editInfo.textContent = `${SLOTS[slot].name} · ${undoStack.length} undo steps` +
    (h ? `\nhover: ${meta.materials[grids[h.name].vox[h.i + grids[h.name].nx * (h.j + grids[h.name].ny * h.k)]] ?? '-'} (${h.name} ${h.i},${h.j},${h.k})` : '') +
    (() => {
      if (!h) return '';
      const n = graph.colId[h.name][h.i + grids[h.name].nx * h.j];
      if (n < 0 || !sim.wellBlocks[n]) return '';
      return `\nrecharge well: ${sim.wellStore[n].toFixed(2)} / ${(sim.wellBlocks[n] * WELL_CAPACITY).toFixed(0)} m³`;
    })();
}
renderer.domElement.addEventListener('pointermove', () => updateEditInfo());
addEventListener('keydown', e => {
  if (e.target.closest?.('input,select,textarea')) return;
  if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) { e.preventDefault(); redo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
  if (e.key >= '1' && e.key <= String(SLOTS.length)) selectSlot(+e.key - 1);
  const key = e.key.toLowerCase();
  if (e.key === 'Escape') editor.clearSel();
  if (key === 'p' && !e.ctrlKey && !e.metaKey) setPlan(!plan);
});
selectSlot(1); // start on the pickaxe

// on-screen undo / redo (bottom left), mainly for touch screens without a keyboard
const UNDO_SVG = `<svg viewBox="0 0 16 16" shape-rendering="crispEdges"><path fill="#fff" d="M2 6h2v2H2zM4 4h2v6H4zM6 6h6v2H6zM12 7h2v5h-2zM6 3h1v1H6zM6 9h1v1H6zM9 11h3v1H9z"/></svg>`;
const histBar = document.getElementById('history');
for (const [svg, fn, title, flip] of [[UNDO_SVG, undo, 'Undo (Ctrl+Z)', false], [UNDO_SVG, redo, 'Redo (Ctrl+Y)', true]]) {
  const el = document.createElement('button');
  el.className = 'slot';
  el.title = title;
  el.innerHTML = svg;
  if (flip) el.firstChild.style.transform = 'scaleX(-1)';
  el.onclick = fn;
  histBar.appendChild(el);
}

// ---------- save slots ----------
function worldChanged() {
  rebuild();
  for (let k = 0; k < graph.N; k++) sim.updateColumn(k);
  for (const b of graph.band) b.ground = columnTop(grids[b.name], b.i + grids[b.name].nx * b.j);
  undoStack.length = redoStack.length = 0;
  sim.reset();
  redrawWater();
  editor.redrawSel(); editor.refresh();
}
const saves = createSaves({ grids, meta, onWorldChanged: worldChanged });
// sliders show their filled part in blue (CSS reads --fill)
for (const el of document.querySelectorAll('.mcslider')) {
  const fill = () => el.style.setProperty('--fill', `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
  el.addEventListener('input', fill); fill();
  el.fill = fill;
}
const skyBtn = document.getElementById('skyBtn');
const showSky = () => (skyBtn.textContent = skyOn ? 'Sky: ON' : 'Sky: OFF');
skyBtn.onclick = () => { skyOn = !skyOn; localStorage.setItem('sky', skyOn ? 'on' : 'off'); showSky(); };
showSky();
// dropdowns (saves in the header, settings in the footer): one open at a time, closed by a click elsewhere
function dropdown(btn, panel, onOpen) {
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const open = panel.style.display === 'none';
    document.querySelectorAll('.drop').forEach(p => (p.style.display = 'none'));
    panel.style.display = open ? 'block' : 'none';
    if (open) onOpen?.();
  });
  panel.addEventListener('click', e => e.stopPropagation());
}
addEventListener('click', () => document.querySelectorAll('.drop').forEach(p => (p.style.display = 'none')));
dropdown(document.getElementById('settingsBtn'), document.getElementById('settingsPanel'));
// ---------- plan view: a true orthographic, top-down camera (north up) ----------
// Left drag pans instead of orbiting; wheel zooms. Editing still works (the editor raycasts with controls.object).
const planBtn = document.getElementById('planBtn');
let before3d = null;
function setPlan(on, keepPose = false) {
  if (on === plan) return;
  plan = on;
  if (on) {
    before3d = { p: camera.position.clone(), t: controls.target.clone() };
    const t = controls.target, ext = box.getSize(new THREE.Vector3());
    if (!keepPose) {
      t.y = center.y;
      fitOrtho(0.55 * Math.max(ext.z, ext.x / (innerWidth / innerHeight)));
      ortho.zoom = 1;
    }
    ortho.position.set(t.x, t.y + 3000, t.z + 0.01);
    ortho.updateProjectionMatrix();
    controls.object = ortho;
    Object.assign(controls, { minPolarAngle: 0, maxPolarAngle: 0, minAzimuthAngle: 0, maxAzimuthAngle: 0, screenSpacePanning: true });
    controls.mouseButtons.LEFT = THREE.MOUSE.PAN; controls.touches.ONE = THREE.TOUCH.PAN;
  } else {
    controls.object = camera;
    Object.assign(controls, { minPolarAngle: 0, maxPolarAngle: Math.PI, minAzimuthAngle: -Infinity, maxAzimuthAngle: Infinity });
    controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE; controls.touches.ONE = THREE.TOUCH.ROTATE;
    if (before3d && !keepPose) { camera.position.copy(before3d.p); controls.target.copy(before3d.t); }
  }
  controls.update();
  editor.refresh();
  planBtn.classList.toggle('on', plan);
  saveCam();
}
planBtn.onclick = e => { e.stopPropagation(); setPlan(!plan); };
if (savedCam?.plan) { fitOrtho(savedCam.half); ortho.zoom = 1; setPlan(true, true); }

// ---------- fullscreen view: just the model, plus a cross to leave ----------
// Uses the browser's real fullscreen where it exists (not on iPhone Safari); the UI is hidden either way.
function setFullscreen(on) {
  document.body.classList.toggle('fs', on);
  const el = document.documentElement;
  if (on && !document.fullscreenElement) el.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
  if (!on && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  dispatchEvent(new Event('resize'));
}
document.getElementById('fsBtn').onclick = () => setFullscreen(true);
document.getElementById('fsExit').onclick = () => setFullscreen(false);
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('fs')) setFullscreen(false); });
addEventListener('keydown', e => {
  if (e.target.closest?.('input')) return;
  if (e.key === 'f' || e.key === 'F') setFullscreen(!document.body.classList.contains('fs'));
  else if (e.key === 'Escape' && document.body.classList.contains('fs')) setFullscreen(false);
});

// ---------- saved camera views (saves/views.json, 5 slots) ----------
const viewSlots = document.getElementById('viewSlots'), viewMsg = document.getElementById('viewMsg');
async function refreshViews() {
  let views;
  try { views = await (await fetch(STATIC ? `${import.meta.env.BASE_URL}saves/views.json` : '/api/views', { cache: 'no-store' })).json(); }
  catch { viewMsg.textContent = STATIC ? 'No saved views.' : 'Views need the dev server.'; return; }
  viewSlots.innerHTML = '';
  views.forEach((v, n) => {
    const row = document.createElement('div');
    row.className = 'slotRow';
    row.innerHTML = `<span class="slotName">${n + 1}</span><span class="slotDesc">${v ? `${fmtDate(v.savedAt)} · ${v.plan ? 'plan' : '3D'}` : '<i>empty</i>'}</span>`;
    const sv = document.createElement('button'); sv.className = 'mcbtn'; sv.textContent = 'Save';
    sv.onclick = async () => {
      if (v && !(await ask(`Overwrite view ${n + 1}?`, 'Overwrite'))) return;
      views[n] = { p: camera.position.toArray(), t: controls.target.toArray(), plan, half: ortho.top / ortho.zoom, savedAt: new Date().toISOString() };
      const r = await fetch('/api/views', { method: 'PUT', body: JSON.stringify(views) });
      viewMsg.textContent = r.ok ? `Saved view ${n + 1}` : 'Could not save the view.';
      refreshViews();
    };
    const go = document.createElement('button'); go.className = 'mcbtn'; go.textContent = 'Go'; go.disabled = !v;
    go.onclick = () => {
      setPlan(false, true);
      controls.target.fromArray(v.t);
      if (v.plan) { fitOrtho(v.half || ortho.top); ortho.zoom = 1; setPlan(true, true); }
      else { camera.position.fromArray(v.p); controls.update(); }
      viewMsg.textContent = `View ${n + 1}`;
    };
    if (STATIC) row.append(go); else row.append(sv, go); // the published site is load-only
    viewSlots.appendChild(row);
  });
}
const slotsEl = document.getElementById('slots'), saveMsg = document.getElementById('saveMsg');
const say = t => { saveMsg.textContent = t; };
const fmtDate = iso => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
async function refreshSlots() {
  let list;
  try { list = await saves.list(); } catch (e) { say(e.message); return; }
  slotsEl.innerHTML = '';
  for (const s of list) {
    const row = document.createElement('div');
    row.className = 'slotRow';
    const old = !s.empty && s.defaultVersion !== saves.defaultVersion();
    row.innerHTML = `<span class="slotName">${s.slot}</span><span class="slotDesc">${s.empty ? '<i>empty</i>' : `${fmtDate(s.savedAt)} · ${s.edits} voxels${old ? ' · <b title="saved on an older default world">old</b>' : ''}`}</span>`;
    const sv = document.createElement('button'); sv.className = 'mcbtn'; sv.textContent = 'Save';
    sv.onclick = async () => {
      if (!s.empty && !(await ask(`Overwrite slot ${s.slot}?`, 'Overwrite'))) return;
      try { const n = await saves.save(s.slot); say(`Saved slot ${s.slot} (${n} changed voxels)`); } catch (e) { say(e.message); }
      refreshSlots();
    };
    const ld = document.createElement('button'); ld.className = 'mcbtn'; ld.textContent = 'Load'; ld.disabled = s.empty;
    ld.onclick = async () => {
      try { const r = await saves.load(s.slot); if (r) say(`Loaded slot ${s.slot}`); } catch (e) { say(e.message); }
    };
    if (STATIC) row.append(ld); else row.append(sv, ld); // the published site is load-only
    slotsEl.appendChild(row);
  }
}
document.getElementById('setDefault').onclick = async () => {
  const n = saves.diff().count;
  if (!n) { say('No changes from the default world.'); return; }
  if (!(await ask(`Make the current world (${n} changed voxels) the new default?
Every fresh load will start from it. The previous default is backed up in public/voxels/backup/.`, 'Set as default'))) return;
  try { await saves.setDefault(); undoStack.length = redoStack.length = 0; say('Current world is now the default.'); refreshSlots(); } catch (e) { say(e.message); }
};
document.getElementById('resetWorld').onclick = async () => {
  if (saves.diff().count && !(await ask('Discard all unsaved changes and go back to the default world?', 'Discard'))) return;
  saves.resetToDefault(); say('Back to the default world.');
};
const worldPanel = document.getElementById('worldPanel'), worldBtn = document.getElementById('worldBtn');
dropdown(worldBtn, worldPanel, refreshSlots);
dropdown(document.getElementById('viewsBtn'), document.getElementById('viewsPanel'), refreshViews);

// ---------- visual-only surroundings (satellite + Rhino context models) ----------
function insideGame(x, y) {
  const dx = x - ro[0], dy = y - ro[1];
  for (const [name, u, v] of [['rotated', dx * rc + dy * rs, -dx * rs + dy * rc], ['main', x, y]]) {
    const g = grids[name], i = Math.floor(u - g.x0), j = Math.floor(v - g.y0);
    if (i >= 0 && j >= 0 && i < g.nx && j < g.ny && g.mask[i + g.nx * j] === 1 && g.vox[i + g.nx * j]) return true;
  }
  return false;
}
// voxel ground height (Three Y) ignoring buildings/walls, for draping the satellite
function gameGround(x, y) {
  const dx = x - ro[0], dy = y - ro[1];
  for (const [name, u, v] of [['rotated', dx * rc + dy * rs, -dx * rs + dy * rc], ['main', x, y]]) {
    const g = grids[name], i = Math.floor(u - g.x0), j = Math.floor(v - g.y0);
    if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) continue;
    const c = i + g.nx * j;
    if (g.mask[c] !== 1 || !g.vox[c]) continue;
    for (let k = g.nz - 1; k >= 0; k--) {
      const m = g.vox[c + g.nx * g.ny * k];
      if (m && m !== 5 && m !== 6) return meta.zMin + k + 1;
    }
  }
  return null;
}
const contextReady = loadContext(scene, meta, insideGame, gameGround);

window.__app = { scene, camera, ortho, controls, grids, meta, graph, sim, editor, setVoxel, editCells, undo, redo, renderer, PHONE, setPlan, saves, contextReady, env };
