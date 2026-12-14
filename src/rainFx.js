import * as THREE from 'three';

const MAX_DROPS = 4000, MAX_SPLASH = 3000;

/**
 * Visual voxel raindrops around the camera target plus synthesized rain audio.
 * groundAt(x, z) returns the surface height (Three.js Y) at a world XZ point, or null off-map.
 */
export function createRainFx(scene, controls, groundAt) {
  // ---------- drops ----------
  const dropGeo = new THREE.BoxGeometry(0.08, 0.5, 0.08);
  const dropMat = new THREE.MeshBasicMaterial({ color: '#a9cdf5', transparent: true, opacity: 0.75 });
  const drops = new THREE.InstancedMesh(dropGeo, dropMat, MAX_DROPS);
  drops.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  drops.frustumCulled = false;
  drops.count = 0;
  scene.add(drops);
  const dp = new Float32Array(MAX_DROPS * 4); // x, y, z, groundY

  const splashGeo = new THREE.BoxGeometry(0.12, 0.12, 0.12);
  const splashMat = new THREE.MeshBasicMaterial({ color: '#d6ebff', transparent: true, opacity: 0.8 });
  const splashes = new THREE.InstancedMesh(splashGeo, splashMat, MAX_SPLASH);
  splashes.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  splashes.frustumCulled = false;
  scene.add(splashes);
  const sp = new Float32Array(MAX_SPLASH * 7); // x,y,z,vx,vy,vz,life
  let nSplash = 0;

  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3(1, 1, 1);
  let RADIUS = 45, FALL = 22, SIZE = 1;

  function spawn(i, high) {
    const t = controls.target;
    let x, z, g = null;
    for (let tries = 0; tries < 6 && g === null; tries++) {
      const a = Math.random() * Math.PI * 2, r = RADIUS * Math.sqrt(Math.random());
      x = t.x + Math.cos(a) * r; z = t.z + Math.sin(a) * r;
      g = groundAt(x, z);
    }
    if (g === null) g = t.y - 20;
    dp[i * 4] = x; dp[i * 4 + 2] = z; dp[i * 4 + 3] = g;
    const top = g + 8 * SIZE + 25 * SIZE * Math.random();
    dp[i * 4 + 1] = high ? g + Math.random() * 33 * SIZE : top;
  }
  function splash(x, y, z) {
    for (let n = 0; n < 3 && nSplash < MAX_SPLASH; n++, nSplash++) {
      const o = nSplash * 7, a = Math.random() * Math.PI * 2, s = 0.8 + Math.random() * 1.2;
      sp.set([x, y + 0.05, z, Math.cos(a) * s, 1.5 + Math.random() * 1.5, Math.sin(a) * s, 0.35], o);
    }
  }

  // ---------- audio ----------
  let ctx = null, hissGain = null, muted = false, patterDebt = 0, noiseBuf = null;
  function initAudio() {
    if (ctx) return;
    ctx = new AudioContext();
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    let b = 0;
    for (let i = 0; i < d.length; i++) { b = 0.97 * b + 0.03 * (Math.random() * 2 - 1); d[i] = (Math.random() * 2 - 1) * 0.6 + b * 2; }
    const src = ctx.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 400;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 6000;
    hissGain = ctx.createGain(); hissGain.gain.value = 0;
    src.connect(hp).connect(lp).connect(hissGain).connect(ctx.destination);
    src.start();
  }
  function patter(intensity) {
    // short filtered noise ticks = individual drops hitting hard surfaces
    const s = ctx.createBufferSource(); s.buffer = noiseBuf;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass';
    bp.frequency.value = 1800 + Math.random() * 4500; bp.Q.value = 4 + Math.random() * 6;
    const g = ctx.createGain(), now = ctx.currentTime, peak = (0.08 + Math.random() * 0.25) * (0.4 + intensity * 0.6);
    g.gain.setValueAtTime(peak, now); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.03 + Math.random() * 0.05);
    s.connect(bp).connect(g).connect(ctx.destination);
    s.start(now, Math.random() * 1.5, 0.1);
  }

  /** rainMmH: 0 = dry. dt in real seconds. */
  function update(dt, rainMmH, active) {
    dt = Math.min(dt, 0.1);
    const intensity = active ? Math.min(1, rainMmH / 150) : 0;
    // rain area and drop size follow the zoom so drops stay visible from far away
    const cam = controls.object; // perspective, or orthographic in plan view (use the equivalent distance)
    const camDist = cam.isOrthographicCamera ? (cam.top - cam.bottom) / cam.zoom / (2 * Math.tan(THREE.MathUtils.degToRad(25)))
      : cam.position.distanceTo(controls.target);
    RADIUS = Math.min(300, Math.max(30, camDist * 0.9));
    SIZE = Math.max(1, camDist / 45);
    FALL = 22 * Math.sqrt(SIZE);
    const THIN = 0.5 * Math.pow(SIZE, 0.4); // width grows much slower than length
    const want = intensity > 0 ? Math.round(MAX_DROPS * Math.max(0.3, intensity)) : 0;
    // grow / shrink the active drop pool
    while (drops.count < want) spawn(drops.count++, true);
    if (drops.count > want) drops.count = want;
    for (let i = 0; i < drops.count; i++) {
      const o = i * 4;
      dp[o + 1] -= FALL * dt;
      if (dp[o + 1] <= dp[o + 3]) {
        if (Math.random() < 0.35) splash(dp[o], dp[o + 3], dp[o + 2]);
        spawn(i, false);
      }
      m.compose(v.set(dp[o], dp[o + 1], dp[o + 2]), q, sc.set(THIN, SIZE, THIN));
      drops.setMatrixAt(i, m);
    }
    drops.instanceMatrix.needsUpdate = true;

    let w = 0;
    for (let i = 0; i < nSplash; i++) {
      const o = i * 7;
      sp[o + 6] -= dt;
      if (sp[o + 6] <= 0) continue;
      sp[o + 4] -= 9.8 * dt;
      sp[o] += sp[o + 3] * dt; sp[o + 1] += sp[o + 4] * dt; sp[o + 2] += sp[o + 5] * dt;
      if (w !== i) sp.copyWithin(w * 7, o, o + 7);
      const life = sp[w * 7 + 6] / 0.35;
      m.compose(v.set(sp[w * 7], sp[w * 7 + 1], sp[w * 7 + 2]), q, sc.setScalar((0.4 + life * 0.6) * SIZE));
      splashes.setMatrixAt(w++, m);
    }
    sc.setScalar(1);
    nSplash = w; splashes.count = w;
    splashes.instanceMatrix.needsUpdate = true;

    if (ctx) {
      const target = muted ? 0 : intensity * 0.35;
      hissGain.gain.setTargetAtTime(target, ctx.currentTime, 0.4);
      if (!muted && intensity > 0) {
        patterDebt += dt * (6 + 60 * intensity);
        while (patterDebt > 1) { patter(intensity); patterDebt--; }
      } else patterDebt = 0;
    }
  }

  return {
    update,
    initAudio, // call from a user click (browsers block audio until then)
    setMuted(v) { muted = v; if (v) initAudio(); },
    get muted() { return muted; },
  };
}
