import * as THREE from 'three';
import { clipToPolygon } from './clip.js';

// One quad per column of a grid, drawn at the water surface in that grid's local frame.
// Seam-band columns mirror the water level of the nearest simulated column; the shader clips at the seam.
// opts (optional): shallow/deep colours, fullDepth (m at which it reaches the deep colour), minAlpha
export function createWaterMesh(graph, sim, gridName, polyXZ, opts = {}) {
  const cols = [];
  graph.nodes.forEach((n, k) => n.name === gridName && cols.push({ i: n.i, j: n.j, k, band: null }));
  for (const b of graph.band) if (b.name === gridName) cols.push({ i: b.i, j: b.j, k: b.mirror, band: b });

  const pos = new Float32Array(cols.length * 12);
  const col = new Float32Array(cols.length * 16);
  const idx = new Uint32Array(cols.length * 6);
  cols.forEach((_, q) => { const b = q * 4; idx.set([b, b + 2, b + 1, b, b + 3, b + 2], q * 6); });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 4).setUsage(THREE.DynamicDrawUsage));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  const mat = clipToPolygon(
    new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide }),
    polyXZ, gridName === 'rotated');
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;

  const shallow = new THREE.Color(opts.shallow ?? '#9fd3ff'), deep = new THREE.Color(opts.deep ?? '#0b3d91'), tmp = new THREE.Color();
  const FULL = opts.fullDepth ?? 0.5, A0 = opts.minAlpha ?? 0.45;
  // opts.smooth (0..1): ease the drawn depth towards the simulated one each frame, so thin films that the sim
  // nudges back and forth between neighbours don't flicker on and off; shown cells also get a little hysteresis.
  const SM = opts.smooth ?? 0, shownW = new Float32Array(cols.length), on = new Uint8Array(cols.length);
  function update(minDepth) {
    for (let q = 0; q < cols.length; q++) {
      const c = cols[q], level = sim.ground[c.k] + sim.water[c.k];
      const ground = c.band ? c.band.ground : sim.ground[c.k];
      let w = level - ground;
      const p = q * 12;
      if (SM) {
        w = shownW[q] += (Math.max(0, w) - shownW[q]) * SM;
        on[q] = w > (on[q] ? minDepth * 0.35 : minDepth * 1.2) ? 1 : 0;
        if (!on[q]) { pos.fill(0, p, p + 12); continue; }
      } else if (sim.water[c.k] < minDepth || w < minDepth) { pos.fill(0, p, p + 12); continue; }
      const y = ground + w + 0.02;
      const x0 = c.i, x1 = c.i + 1, z0 = -c.j, z1 = -(c.j + 1);
      pos[p] = x0; pos[p + 1] = y; pos[p + 2] = z0;
      pos[p + 3] = x1; pos[p + 4] = y; pos[p + 5] = z0;
      pos[p + 6] = x1; pos[p + 7] = y; pos[p + 8] = z1;
      pos[p + 9] = x0; pos[p + 10] = y; pos[p + 11] = z1;
      const t = Math.min(1, w / FULL);
      tmp.copy(shallow).lerp(deep, t);
      const a = A0 + (0.9 - A0) * t;
      for (let v = 0; v < 4; v++) col.set([tmp.r, tmp.g, tmp.b, a], q * 16 + v * 4);
    }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.color.needsUpdate = true;
  }
  return { mesh, update };
}

// Wetness: a dark, translucent quad on the top of every soil/grass column, stronger the more water it has soaked up.
export function createWetMesh(graph, sim, gridName, polyXZ) {
  const cols = [];
  graph.nodes.forEach((n, k) => n.name === gridName && cols.push({ i: n.i, j: n.j, k }));
  const pos = new Float32Array(cols.length * 12), alpha = new Float32Array(cols.length * 4);
  const idx = new Uint32Array(cols.length * 6);
  cols.forEach((_, q) => { const b = q * 4; idx.set([b, b + 2, b + 1, b, b + 3, b + 2], q * 6); });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('alpha', new THREE.BufferAttribute(alpha, 1).setUsage(THREE.DynamicDrawUsage));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  const mat = clipToPolygon(new THREE.MeshBasicMaterial({ color: '#2b1d10', transparent: true, depthWrite: false, side: THREE.DoubleSide }),
    polyXZ, gridName === 'rotated');
  const compile = mat.onBeforeCompile;
  mat.onBeforeCompile = sh => {
    compile?.(sh);
    sh.vertexShader = 'attribute float alpha;\nvarying float vA;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvA = alpha;');
    sh.fragmentShader = 'varying float vA;\n' + sh.fragmentShader.replace('#include <opaque_fragment>', '#include <opaque_fragment>\ngl_FragColor.a *= vA;');
  };
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0.5;
  const MAX = 0.45; // alpha when fully soaked
  function update() {
    for (let q = 0; q < cols.length; q++) {
      const c = cols[q], w = sim.wetness(c.k), p = q * 12;
      if (w < 0.02) { pos.fill(0, p, p + 12); continue; }
      const y = sim.ground[c.k] + 0.01, x0 = c.i, x1 = c.i + 1, z0 = -c.j, z1 = -(c.j + 1);
      pos.set([x0, y, z0, x1, y, z0, x1, y, z1, x0, y, z1], p);
      alpha.fill(MAX * Math.min(1, w), q * 4, q * 4 + 4);
    }
    geo.attributes.position.needsUpdate = true;
    geo.attributes.alpha.needsUpdate = true;
  }
  return { mesh, update };
}
