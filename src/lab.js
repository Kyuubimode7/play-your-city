import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildChunkGeometry, CHUNK } from './mesher.js';
import { buildGraph, createSim } from './sim.js';
import { createWaterMesh, createWetMesh } from './waterMesh.js';
import { createRainFx } from './rainFx.js';
import { buildLabGrid, SCENARIOS, PLATE } from './labPlates.js';
import { pickAvcConfig, createMp4Recorder } from './mp4Writer.js';

// The lab: four small demo plates on a clean background, an axonometric (orthographic) camera,
// the real simulation + raindrops, and a Record button that saves the 3D view as a video.

// lighter, diagram-like colours (same material ids as the game)
const COLORS = { 1: '#a07d58', 2: '#8db36a', 3: '#5fb0e6', 4: '#f3f3f1', 5: '#e3ddd0', 6: '#9e9a92', 7: '#3c3f45' };
const BG = '#cfe7ee';

const grid = buildLabGrid();
const grids = { main: grid };
const meta = { rotated: { angleDeg: 0, origin: [0, 0] } }; // the lab has a single grid; no seam

// ---------- renderer / scene ----------
const canvas = document.getElementById('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: false }); // alpha: transparent recordings
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(BG);
scene.add(new THREE.HemisphereLight('#ffffff', '#9aa4a8', 1.7));
const fill = new THREE.DirectionalLight('#ffffff', 1.2); // fill only, no shadows
fill.position.set(-120, 200, 160);
scene.add(fill);

const palette = {};
for (const [id, hex] of Object.entries(COLORS)) palette[id] = new THREE.Color(hex);
const state = { visible: Object.fromEntries(Object.keys(COLORS).map(k => [k, true])), slice: grid.nz };
const voxMat = new THREE.MeshLambertMaterial({ vertexColors: true });
const world = new THREE.Group();
scene.add(world);
for (let cz = 0; cz < grid.nz; cz += CHUNK)
  for (let cy = 0; cy < grid.ny; cy += CHUNK)
    for (let cx = 0; cx < grid.nx; cx += CHUNK) {
      const geo = buildChunkGeometry(grid, cx, cy, cz, state, palette);
      if (!geo) continue;
      const m = new THREE.Mesh(geo, voxMat);
      m.layers.enable(1); // layer 1: drawn into the outline's depth pass
      world.add(m);
    }

// ---------- simulation + water ----------
const graph = buildGraph(grids, meta);
const sim = createSim(graph, grids);
// darker water than the game, and drawn from a thinner film, so shallow ponding reads clearly in recordings
const WATER_MIN = 0.0005; // m: anything wetter than half a millimetre is drawn
const water = createWaterMesh(graph, sim, 'main', [[-1e5, -1e5], [-1e5 + 1, -1e5], [-1e5, -1e5 + 1]], // nothing to clip
  { shallow: '#4f9fe0', deep: '#174f96', fullDepth: 0.25, minAlpha: 0.7, smooth: 0.03 });
world.add(water.mesh);
const wet = createWetMesh(graph, sim, 'main', [[-1e5, -1e5], [-1e5 + 1, -1e5], [-1e5, -1e5 + 1]]);
world.add(wet.mesh);

// ---------- labels (drawn in 3D so they appear in recordings) ----------
const labels = new THREE.Group();
scene.add(labels);
labels.visible = false; // off by default; the checkbox brings them back
for (const s of SCENARIOS) {
  const cv = document.createElement('canvas'), ctx = cv.getContext('2d');
  cv.width = 512; cv.height = 64;
  ctx.font = '500 34px system-ui, sans-serif'; ctx.fillStyle = '#5b6770'; ctx.textBaseline = 'middle';
  ctx.textAlign = 'center'; ctx.fillText(s.label, 256, 32);
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sp.scale.set(28, 3.5, 1);
  const [ox, oy] = s.origin;
  sp.position.set(ox - 4, 0, -(oy - 4)); // centred under the plate's front corner
  sp.center.set(0.5, 0.5);
  labels.add(sp);
  s.center = new THREE.Vector3(ox + PLATE / 2, 3, -(oy + PLATE / 2));
}

// ---------- axonometric camera ----------
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, -2000, 2000);
const controls = new OrbitControls(cam, canvas);
controls.enableDamping = true;
const AXO = new THREE.Vector3(-1, 1.05, 1).normalize(); // from the front-left, ~37° above the ground
const all = new THREE.Box3().setFromObject(world);
function frame(target, halfSize) {
  controls.target.copy(target);
  cam.position.copy(target).addScaledVector(AXO, 400);
  cam.zoom = 1;
  fitCam(halfSize);
  controls.update();
}
let half = 1;
function fitCam(h = half) {
  half = h;
  const a = innerWidth / innerHeight, hh = a >= 1 ? h : h / a;
  Object.assign(cam, { top: hh, bottom: -hh, left: -hh * a, right: hh * a });
  cam.updateProjectionMatrix();
}
// fit the whole row: project the world's bounding box into the camera's view and size the view to it
function frameAll() {
  frame(all.getCenter(new THREE.Vector3()), 1);
  cam.updateMatrixWorld();
  let mx = 0, my = 0;
  const v = new THREE.Vector3();
  for (let n = 0; n < 8; n++) {
    v.set(n & 1 ? all.max.x : all.min.x, n & 2 ? all.max.y : all.min.y, n & 4 ? all.max.z : all.min.z).applyMatrix4(cam.matrixWorldInverse);
    mx = Math.max(mx, Math.abs(v.x)); my = Math.max(my, Math.abs(v.y));
  }
  const a = innerWidth / innerHeight;
  fitCam(Math.max(my, mx / a) * 1.08 * (a >= 1 ? 1 : a));
}
const framePlate = n => frame(SCENARIOS[n].center, PLATE * 0.72);

function resize() {
  renderer.setSize(innerWidth, innerHeight, false);
  fitCam();
}
addEventListener('resize', resize);
resize();
frameAll();

// ---------- rain ----------
const groundAt = (X, Z) => {
  const i = Math.floor(X), j = Math.floor(-Z);
  if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) return null;
  const k = graph.colId.main[i + grid.nx * j];
  return k >= 0 ? sim.ground[k] + sim.water[k] : null;
};
const rainFx = createRainFx(scene, controls, groundAt);
rainFx.setMuted(true);

const $ = id => document.getElementById(id);
const ui = { speed: $('speed'), evap: $('evap') };
const label = () => {
  $('speedVal').textContent = `${ui.speed.value}×`;
  $('evapVal').textContent = `${ui.evap.value} mm/h`;
  for (const el of [ui.speed, ui.evap]) el.style.setProperty('--fill', `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
  sim.evaporation = +ui.evap.value;
};
ui.speed.oninput = ui.evap.oninput = label;
label();
$('reset').onclick = () => { sim.reset(); water.update(WATER_MIN); wet.update(); };
// on/off buttons in the settings panel
const toggle = (id, name, on, set) => {
  const b = $(id), show = () => { b.textContent = `${name}: ${on ? 'ON' : 'OFF'}`; b.classList.toggle('on', on); };
  b.onclick = () => { on = !on; set(on); show(); };
  set(on); show();
};
let showDrops = true, showOutline = true, showRainCtl = true, transparentRec = false; // true would record WebM with alpha (MP4 can't carry transparency)
toggle('labels', 'Labels', false, v => (labels.visible = v));
toggle('outline', 'Outline', true, v => (showOutline = v));
toggle('drops', 'Raindrops', true, v => (showDrops = v));
toggle('rainSliderBtn', 'Rain slider', true, v => (showRainCtl = v));
// settings dropdown: the gear opens it; a click anywhere else closes it
const panel = $('settingsPanel');
$('settingsBtn').onclick = e => { e.stopPropagation(); panel.style.display = panel.style.display === 'none' ? '' : 'none'; };
panel.onclick = e => e.stopPropagation();
addEventListener('pointerdown', e => { if (!e.target.closest('.dropWrap')) panel.style.display = 'none'; });
$('viewAll').onclick = frameAll;
SCENARIOS.forEach((s, n) => {
  const b = document.createElement('button');
  b.className = 'mcbtn';
  b.textContent = { broken: 'Broken', decon: 'Deconc.', contour: 'Contour', channel: 'Channel' }[s.id] ?? s.label;
  b.title = `${s.label} (${n + 1})`;
  b.onclick = () => framePlate(n);
  $('plates').appendChild(b);
});
addEventListener('keydown', e => {
  if (e.target.closest?.('input')) return;
  if (e.key === 'h' || e.key === 'H') document.body.classList.toggle('hideUi');
  if (e.key >= '1' && e.key <= '4') framePlate(+e.key - 1);
  if (e.key === '0') frameAll();
  if (e.key === 'r' || e.key === 'R') toggleRecord();
});

// ---------- recording: the canvas only (no UI), saved as a video file ----------
let rec = null, chunks = [];
// Recordings are cropped to the plates + the rain slider, with the pale-blue background (MP4).
// Only WebM (VP9/VP8) can carry transparency; MP4 is used when the background is kept.
const recCanvas = document.createElement('canvas'), recCtx = recCanvas.getContext('2d', { alpha: true });
let crop = null; // device px rect of the WebGL canvas copied into each video frame
function pickType() {
  const list = transparentRec
    ? ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    : ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const t of list) if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
  return '';
}
// screen-space box (css px) around every plate (top and bottom) and the rain slider, with a margin
function recordBounds() {
  cam.updateMatrixWorld();
  const W = canvas.clientWidth, H = canvas.clientHeight, v = new THREE.Vector3();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  for (const sc of SCENARIOS)
    for (const y of [0, all.max.y])
      for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        v.set(sc.origin[0] + dx * PLATE, y, -(sc.origin[1] + dz * PLATE)).project(cam);
        add((v.x * 0.5 + 0.5) * W, (-v.y * 0.5 + 0.5) * H);
      }
  if (showRainCtl) { const r = rainCtl.rect; add(r.x, r.y); add(r.x + r.w, r.y + r.h); }
  const m = 16;
  x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(W, x1 + m); y1 = Math.min(H, y1 + m);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function saveBlob(blob, ext) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `play-your-city-lab-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  $('recMsg').textContent = `Saved ${a.download} (${(blob.size / 1e6).toFixed(1)} MB)`;
}
let mp4 = null, starting = false;
async function toggleRecord() {
  const btn = $('rec');
  if (starting) return;
  const done = () => {
    rec = mp4 = crop = null; btn.textContent = '● Record'; btn.classList.remove('rec');
    scene.background = new THREE.Color(BG);
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); resize();
  };
  if (mp4) { // stop: finish the file
    const r = mp4; mp4 = null; crop = null;
    $('recMsg').textContent = 'Saving…';
    try { saveBlob(await r.finish(), 'mp4'); } catch (e) { $('recMsg').textContent = `Recording failed: ${e.message}`; }
    done();
    return;
  }
  if (rec) { rec.stop(); return; }
  renderer.setPixelRatio(Math.max(1, Math.min(2, 1920 / innerWidth))); resize(); // sharp but at most 1920 px wide (the encoder is the bottleneck)
  const b = recordBounds(), pr = renderer.getPixelRatio();
  const c = { x: Math.round(b.x * pr), y: Math.round(b.y * pr), w: Math.round(b.w * pr) & ~1, h: Math.round(b.h * pr) & ~1 }; // even sizes for H.264
  recCanvas.width = c.w; recCanvas.height = c.h;
  if (transparentRec) scene.background = null;
  // preferred: our own H.264 encode + a standard MP4 (PowerPoint can insert it)
  starting = true;
  const cfg = transparentRec ? null : await pickAvcConfig(c.w, c.h, 12e6, 30);
  starting = false;
  if (cfg) {
    mp4 = createMp4Recorder(cfg);
    crop = c;
    btn.textContent = '■ Stop'; btn.classList.add('rec');
    $('recMsg').textContent = `Recording ${c.w}×${c.h} MP4… R or Stop saves`;
    return;
  }
  // fallback: the browser's MediaRecorder (its MP4s are fragmented, which PowerPoint can't insert)
  const type = pickType();
  if (!type) { $('recMsg').textContent = 'This browser cannot record the canvas.'; done(); return; }
  crop = c;
  chunks = [];
  rec = new MediaRecorder(recCanvas.captureStream(60), { mimeType: type, videoBitsPerSecond: 16e6 });
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  rec.onstop = () => { saveBlob(new Blob(chunks, { type: type.split(';')[0] }), type.includes('mp4') ? 'mp4' : 'webm'); done(); };
  rec.start(250);
  btn.textContent = '■ Stop'; btn.classList.add('rec');
  $('recMsg').textContent = `Recording ${c.w}×${c.h} (browser recorder)… R or Stop saves`;
}
// copy the cropped part of the frame just drawn into the video canvas
function captureFrame() {
  if (!crop) return;
  recCtx.clearRect(0, 0, crop.w, crop.h);
  recCtx.drawImage(canvas, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
  mp4?.addFrame(recCanvas);
}
$('rec').onclick = toggleRecord;

// ---------- silhouette outline ----------
// The voxels alone are drawn into a depth texture; a full-screen pass then paints a dark band on the
// background pixels within OUTLINE px of a voxel, so each plate gets a clean outer silhouette.
const OUTLINE = 2.2, OUTLINE_COLOR = new THREE.Color('#3a4046');
const depthRT = new THREE.WebGLRenderTarget(1, 1, { depthTexture: new THREE.DepthTexture(1, 1) });
const depthMat = new THREE.MeshBasicMaterial();
const outlineMat = new THREE.ShaderMaterial({
  uniforms: { tDepth: { value: depthRT.depthTexture }, texel: { value: new THREE.Vector2() }, radius: { value: 2 }, color: { value: OUTLINE_COLOR } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `
    uniform sampler2D tDepth; uniform vec2 texel; uniform float radius; uniform vec3 color; varying vec2 vUv;
    void main() {
      if (texture2D(tDepth, vUv).r < 1.0) discard; // on a voxel: no outline
      // walk out along 8 directions, one pixel at a time, stopping at the first voxel (cheap: <= 40 reads)
      float near = 1e3;
      for (int i = 0; i < 8; i++) {
        float ang = float(i) * 0.785398;
        vec2 dir = vec2(cos(ang), sin(ang));
        for (int k = 1; k <= 5; k++) {
          float d = float(k);
          if (d > radius + 1.0 || d >= near) break;
          if (texture2D(tDepth, vUv + dir * d * texel).r < 1.0) { near = d; break; }
        }
      }
      float a = clamp(radius - near + 0.5, 0.0, 1.0);
      if (a <= 0.0) discard;
      gl_FragColor = vec4(color, a);
      #include <colorspace_fragment>
    }`,
  transparent: true, depthTest: false, depthWrite: false,
});
const outlineScene = new THREE.Scene(), outlineCam = new THREE.Camera();
outlineScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), outlineMat));
const bufSize = new THREE.Vector2();
function renderOutline() {
  renderer.getDrawingBufferSize(bufSize);
  if (depthRT.width !== bufSize.x || depthRT.height !== bufSize.y) depthRT.setSize(bufSize.x, bufSize.y);
  outlineMat.uniforms.texel.value.set(1 / bufSize.x, 1 / bufSize.y);
  outlineMat.uniforms.radius.value = Math.min(5, OUTLINE * renderer.getPixelRatio());
  const bg = scene.background;
  scene.background = null; scene.overrideMaterial = depthMat; cam.layers.set(1);
  renderer.setRenderTarget(depthRT); renderer.clear(); renderer.render(scene, cam);
  renderer.setRenderTarget(null);
  scene.background = bg; scene.overrideMaterial = null; cam.layers.set(0);
}

// ---------- rain slider, drawn into the canvas (diegetic: it is part of the recording) ----------
// It sits under the plates (follows them as the camera moves) and is dragged with the mouse.
const RAIN_MAX = 40;
const rainCtl = (() => {
  const H = 58, cv = document.createElement('canvas'), ctx = cv.getContext('2d');
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = tex.magFilter = THREE.LinearFilter; tex.generateMipmaps = false;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
  const hud = new THREE.Scene(), hudCam = new THREE.OrthographicCamera(0, 1, 0, -1, -1, 1);
  hud.add(mesh);
  const st = { value: 0, rect: { x: 0, y: 0, w: 0, h: H }, drawn: '' };
  const SLOT = { y: 26, h: 26 }, PAD = 2; // slot position inside the element (css px)
  const cloud = [[4, 3, 5, 1], [3, 4, 8, 1], [2, 5, 11, 1], [1, 6, 14, 3], [2, 9, 12, 1]], drops = [[3, 11], [7, 11], [11, 11], [5, 13], [9, 13], [13, 12]];
  function draw(w, dpr) {
    const key = `${st.value}|${w}|${dpr}`;
    if (key === st.drawn) return;
    st.drawn = key;
    const cw = Math.round(w * dpr), ch = Math.round(H * dpr);
    // a texture's GPU size is fixed on first upload: when the canvas changes size (window resize, or the
    // higher pixel ratio while recording), drop the old GPU texture so it is re-created at the new size
    if (cw !== cv.width || ch !== cv.height) { cv.width = cw; cv.height = ch; tex.dispose(); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, H);
    // cloud icon + caption + value
    const px = 1.25;
    ctx.fillStyle = '#5b6770';
    for (const [x, y, ww, hh] of cloud) ctx.fillRect(x * px, y * px - 2, ww * px, hh * px);
    ctx.fillStyle = '#3f7fdc';
    for (const [x, y] of drops) ctx.fillRect(x * px, y * px - 2, px, 2 * px);
    ctx.font = "bold 15px 'Courier New', monospace"; ctx.textBaseline = 'middle'; ctx.fillStyle = '#3a4046';
    ctx.textAlign = 'left'; ctx.fillText('RAIN', 26, 10);
    ctx.textAlign = 'right'; ctx.fillText(st.value ? `${st.value} mm/h` : 'no rain', w, 10);
    // slot, blue fill, stone knob
    const t = st.value / RAIN_MAX, x0 = PAD, x1 = w - PAD, y = SLOT.y, h = SLOT.h;
    ctx.fillStyle = '#000'; ctx.fillRect(0, y - 2, w, h + 4);
    ctx.fillStyle = '#2a2a2a'; ctx.fillRect(x0, y, x1 - x0, h);
    ctx.fillStyle = '#3f7fdc'; ctx.fillRect(x0, y, (x1 - x0) * t, h);
    ctx.fillStyle = '#111'; ctx.fillRect(x0, y, x1 - x0, 2);
    const kw = 14, kx = x0 + (x1 - x0 - kw) * t;
    ctx.fillStyle = '#000'; ctx.fillRect(kx - 2, y - 4, kw + 4, h + 8);
    ctx.fillStyle = '#8b8b8b'; ctx.fillRect(kx, y - 2, kw, h + 4);
    ctx.fillStyle = '#c6c6c6'; ctx.fillRect(kx, y - 2, kw, 2); ctx.fillRect(kx, y - 2, 2, h + 4);
    ctx.fillStyle = '#555'; ctx.fillRect(kx, y + h, kw, 2); ctx.fillRect(kx + kw - 2, y - 2, 2, h + 4);
    tex.needsUpdate = true;
  }
  // place it under the plates: project the world box, centre on it, a little below its lowest point
  const v = new THREE.Vector3();
  function layout() {
    const W = canvas.clientWidth, Hc = canvas.clientHeight;
    let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const sc of SCENARIOS) // the bottom corners of every plate
      for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        v.set(sc.origin[0] + dx * PLATE, 0, -(sc.origin[1] + dz * PLATE)).project(cam);
        const sx = (v.x * 0.5 + 0.5) * W, sy = (-v.y * 0.5 + 0.5) * Hc;
        minX = Math.min(minX, sx); maxX = Math.max(maxX, sx); maxY = Math.max(maxY, sy);
      }
    const footer = document.body.classList.contains('hideUi') ? 0 : 83;
    const w = Math.max(220, Math.min(W - 40, (maxX - minX) * 0.8));
    const x = Math.max(20, Math.min(W - 20 - w, (minX + maxX) / 2 - w / 2));
    const y = Math.max(20, Math.min(Hc - footer - H - 16, maxY + 36));
    st.rect = { x, y, w, h: H };
    draw(w, renderer.getPixelRatio());
    Object.assign(hudCam, { left: 0, right: W, top: 0, bottom: -Hc });
    hudCam.updateProjectionMatrix();
    mesh.scale.set(w, H, 1);
    mesh.position.set(x + w / 2, -(y + H / 2), 0);
  }
  function render() {
    layout();
    renderer.autoClear = false; renderer.render(hud, hudCam); renderer.autoClear = true;
  }
  // dragging (captured before OrbitControls sees the pointer)
  let drag = false;
  const setFrom = e => {
    const r = canvas.getBoundingClientRect(), t = (e.clientX - r.left - st.rect.x - PAD) / (st.rect.w - 2 * PAD);
    st.value = Math.round(Math.max(0, Math.min(1, t)) * RAIN_MAX);
  };
  const inside = e => {
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, R = st.rect;
    return x >= R.x - 8 && x <= R.x + R.w + 8 && y >= R.y && y <= R.y + R.h + 6;
  };
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !inside(e)) return;
    e.stopImmediatePropagation(); e.preventDefault();
    drag = true; setFrom(e);
    canvas.setPointerCapture?.(e.pointerId);
  }, { capture: true });
  addEventListener('pointermove', e => {
    if (drag) setFrom(e);
    canvas.style.cursor = drag || inside(e) ? 'pointer' : '';
  });
  addEventListener('pointerup', e => { if (drag) setFrom(e); drag = false; });
  return { get rect() { return st.rect; }, get value() { return st.value; }, set value(x) { st.value = Math.max(0, Math.min(RAIN_MAX, Math.round(x))); }, render };
})();
// ---------- loop ----------
let last = performance.now();
renderer.setAnimationLoop(() => {
  // while recording an MP4, wait for the encoder and advance exactly one video frame (1/30 s) at a time
  const now = performance.now();
  if (mp4 && (mp4.busy() || now - last < 1000 / 30 - 1)) return; // and never faster than real time
  const dt = mp4 ? 1 / 30 : Math.min(0.1, (now - last) / 1000);
  last = now;
  const rain = rainCtl.value;
  for (let n = 0; n < +ui.speed.value; n++) sim.step(2, rain);
  water.update(WATER_MIN);
  wet.update();
  rainFx.update(dt, rain, showDrops && rain > 0);
  controls.update();
  if (showOutline) renderOutline();
  renderer.render(scene, cam);
  if (showOutline) { renderer.autoClear = false; renderer.render(outlineScene, outlineCam); renderer.autoClear = true; }
  if (showRainCtl) rainCtl.render();
  captureFrame();
});

window.__lab = { recState: () => ({ mp4: mp4 && { ...mp4.stats }, rec: !!rec, starting, crop }), rainCtl, scene, cam, controls, sim, graph, grid, frameAll, framePlate, renderer };
