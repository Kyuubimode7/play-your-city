import * as THREE from 'three';

// Purely visual surroundings beyond the satellite: an overcast sky dome with slowly drifting clouds,
// and a huge ground plane that fades into the sky's horizon colour. The sun is only drawn in the sky: no lighting, no shadows.
const CLEAR = new THREE.Color('#d4e6f2'), GREY = new THREE.Color('#c3cacf');
const HORIZON = CLEAR.clone();

// Noise is precomputed once into a small tiling texture, so the sky and ground cost one texture read per pixel
// (computing fbm per pixel every frame was what made the app lag).
const NOISE_SIZE = 256, NOISE_CELLS = 8; // lattice cells across one tile, per octave doubled
function makeNoiseTexture() {
  const N = NOISE_SIZE, out = new Float32Array(N * N);
  let seed = 1337;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let amp = 0.5, norm = 0;
  for (let o = 0, cells = NOISE_CELLS; o < 5; o++, cells *= 2, amp *= 0.5) {
    const lat = Float32Array.from({ length: cells * cells }, rnd);
    const L = (x, y) => lat[(x % cells) + cells * (y % cells)];
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const fx = (x / N) * cells, fy = (y / N) * cells, ix = Math.floor(fx), iy = Math.floor(fy);
      let u = fx - ix, v = fy - iy;
      u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v);
      const a = L(ix, iy) + (L(ix + 1, iy) - L(ix, iy)) * u, b = L(ix, iy + 1) + (L(ix + 1, iy + 1) - L(ix, iy + 1)) * u;
      out[x + N * y] += amp * (a + (b - a) * v);
    }
    norm += amp;
  }
  const data = new Uint8Array(N * N);
  for (let n = 0; n < data.length; n++) data[n] = Math.round((out[n] / norm) * 255);
  const tex = new THREE.DataTexture(data, N, N, THREE.RedFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}
const NOISE = /* glsl */`
  uniform sampler2D uNoise;
  float fbm(vec2 p) { return texture2D(uNoise, p / 8.0).r; }
`;

export function createEnvironment(scene, camera, { center, groundY }) {
  scene.background = HORIZON.clone();
  const noise = makeNoiseTexture();

  // ---------- sky: pixel-art sun + clouds ----------
  // uRain 0..1: 0 = clear blue sky with the sun and a few small clouds, 1 = full grey overcast, no sun.
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false,
    uniforms: {
      uTime: { value: 0 }, uRain: { value: 0 }, uHorizon: { value: HORIZON }, uNoise: { value: noise },
      uSunDir: { value: new THREE.Vector3(-0.45, 0.28, -0.74).normalize() },
    },
    vertexShader: `varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: NOISE + `
      uniform float uTime, uRain; uniform vec3 uHorizon, uSunDir; varying vec3 vDir;
      const float PIX = 0.012; // size of one sky "pixel", in radians
      void main() {
        vec3 d = normalize(vDir);
        float h = max(d.y, 0.0);
        // banded gradient (posterized like a pixel-art backdrop)
        float hb = floor(pow(h, 0.55) * 10.0 + 0.5) / 10.0;
        vec3 zenith = mix(vec3(0.42, 0.66, 0.90), vec3(0.50, 0.56, 0.62), uRain);
        vec3 col = mix(uHorizon, zenith, hb);

        // sun: a chunky pixel disc with two rings of glow, snapped to the sky pixel grid
        vec3 sd = normalize(uSunDir);
        vec3 su = normalize(cross(sd, vec3(0.0, 1.0, 0.0))), sv = cross(su, sd);
        vec2 q = vec2(dot(d, su), dot(d, sv)) / (PIX * 0.7);
        q = floor(q) + 0.5;
        float rs = length(q) * (dot(d, sd) > 0.0 ? 1.0 : 1e3);
        float sunVis = 1.0 - smoothstep(0.15, 0.6, uRain);
        vec3 sunCol = rs < 3.5 ? vec3(1.0, 0.95, 0.70) : rs < 5.0 ? vec3(1.0, 0.86, 0.50) : rs < 7.0 ? mix(col, vec3(1.0, 0.92, 0.70), 0.45) : col;
        col = mix(col, sunCol, sunVis);

        // clouds on a flat layer overhead, sampled on a pixel grid with 3 flat tones
        vec2 p = d.xz / (d.y + 0.12) * 0.9;
        p = floor(p / (PIX * 2.2)) * (PIX * 2.2);
        p += vec2(uTime * 0.004, uTime * 0.0015);
        float cover = mix(0.72, 0.22, uRain);
        float f = fbm(p * 1.8);
        float c = step(cover, f);
        float edge = step(cover + 0.06, f), core = step(cover + 0.16, f);
        vec3 light = mix(vec3(0.98, 0.99, 1.0), vec3(0.78, 0.80, 0.83), uRain);
        vec3 mid = mix(vec3(0.86, 0.89, 0.93), vec3(0.62, 0.65, 0.69), uRain);
        vec3 dark = mix(vec3(0.74, 0.78, 0.84), vec3(0.47, 0.50, 0.55), uRain);
        vec3 cloud = core > 0.5 ? (uRain > 0.5 ? dark : light) : edge > 0.5 ? mid : (uRain > 0.5 ? mid : dark);
        col = mix(col, cloud, c * step(0.02, h));
        if (d.y < 0.03) col = uHorizon; // flat haze band at the horizon
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  // The sky is drawn at 1/4 resolution into a small texture (pixel art anyway, so nearest-upscaled it looks the same)
  // and shown as the scene background: 1/16 of the pixel work of drawing it full screen.
  const SKY_DIV = 4;
  const sky = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), skyMat);
  sky.frustumCulled = false;
  const skyScene = new THREE.Scene(); skyScene.add(sky);
  const skyCam = new THREE.PerspectiveCamera();
  const skyRT = new THREE.WebGLRenderTarget(1, 1, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
  const size = new THREE.Vector2();
  function renderSky(renderer) {
    renderer.getDrawingBufferSize(size);
    const w = Math.max(1, Math.ceil(size.x / SKY_DIV)), h = Math.max(1, Math.ceil(size.y / SKY_DIV));
    if (skyRT.width !== w || skyRT.height !== h) skyRT.setSize(w, h);
    skyCam.copy(camera); skyCam.position.set(0, 0, 0); skyCam.near = 1; skyCam.far = 1000; skyCam.updateProjectionMatrix();
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(skyRT); renderer.render(skyScene, skyCam); renderer.setRenderTarget(prev);
    scene.background = skyRT.texture;
  }

  // ---------- horizon ground ----------
  const groundMat = new THREE.ShaderMaterial({
    uniforms: { uNoise: { value: noise }, uCenter: { value: new THREE.Vector2(center.x, center.z) }, uHorizon: { value: HORIZON }, uGround: { value: new THREE.Color('#8c8a76') } },
    vertexShader: `varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: NOISE + `
      uniform vec2 uCenter; uniform vec3 uHorizon, uGround; varying vec3 vW;
      void main() {
        float r = distance(vW.xz, uCenter);
        float n = fbm(vW.xz * 0.004) * 0.25 + fbm(vW.xz * 0.03 + 3.7) * 0.12;
        vec3 col = uGround * (0.85 + n);
        gl_FragColor = vec4(mix(col, uHorizon, smoothstep(350.0, 2600.0, r)), 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const ground = new THREE.Mesh(new THREE.CircleGeometry(3900, 96), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(center.x, groundY, center.z);
  ground.renderOrder = -5;
  scene.add(ground);

  const clock = new THREE.Clock();
  return {
    sky, ground, renderSky,
    update() { skyMat.uniforms.uTime.value = clock.getElapsedTime(); },
    // 0 = clear with sun, 1 = full overcast. The horizon (sky haze, background, far ground) follows too.
    setOvercast(t) {
      skyMat.uniforms.uRain.value = t;
      HORIZON.copy(CLEAR).lerp(GREY, t);
    },
  };
}
