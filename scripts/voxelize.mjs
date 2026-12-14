// Voxelize assets/gameworld.glb into two 1 m grids (main axis-aligned + rotated zone).
// Output: public/voxels/{main,rotated}.bin (raw Uint8, index = x + nx*(y + ny*z)), public/voxels/meta.json
// Coordinates here are Rhino-style (x,y horizontal, z up), relative to zones.offsetRhino.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const zones = JSON.parse(fs.readFileSync(path.join(root, 'assets/zones.json'), 'utf8'));
const glb = fs.readFileSync(path.join(root, 'assets/gameworld.glb'));

// Material ids and fill priority (later overwrites earlier).
export const BEDROCK = 7;
const PRIORITY = [1, 2, 4, 3, 5, 6]; // soil < grass < concrete < water < building < walls
const BEDROCK_DEPTH = 3; // soil layers between bedrock and the lowest model voxel

// ---------- read GLB ----------
const jsonLen = glb.readUInt32LE(12);
const gltf = JSON.parse(glb.toString('utf8', 20, 20 + jsonLen));
const binStart = 20 + jsonLen + 8;
function accessor(i) {
  const a = gltf.accessors[i], bv = gltf.bufferViews[a.bufferView];
  const off = binStart + (bv.byteOffset || 0);
  const n = a.count * (a.type === 'VEC3' ? 3 : 1);
  const buf = glb.buffer.slice(glb.byteOffset + off, glb.byteOffset + off + n * 4);
  return a.componentType === 5126 ? new Float32Array(buf) : new Uint32Array(buf);
}
const meshes = gltf.nodes.map(n => {
  const p = gltf.meshes[n.mesh].primitives[0];
  const g = accessor(p.attributes.POSITION), idx = accessor(p.indices);
  // glb (x,y,z) Y-up -> rhino-relative (x, -z, y)
  const pos = new Float32Array(g.length);
  for (let i = 0; i < g.length; i += 3) { pos[i] = g[i]; pos[i + 1] = -g[i + 2]; pos[i + 2] = g[i + 1]; }
  return { id: n.extras.materialId, name: n.name, pos, idx };
});

const off = zones.offsetRhino;
const rz = zones.rotatedZone;
const poly = rz.boundaryRhinoXY.map(([x, y]) => [x - off[0], y - off[1]]);
function inPoly(x, y) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function distToPoly(x, y) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[j], [bx, by] = poly[i];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}
// Cells whose 1x1 square reaches across the seam are kept by both grids (drawn clipped at the curve).
const BAND = 0.75;

const zMin = Math.floor(zones.bounds.min[2]) - BEDROCK_DEPTH - 1; // bedrock layer at k=0
const zMax = Math.ceil(zones.bounds.max[2]) + 1;
const nz = zMax - zMin;

// ---------- grid definitions ----------
const th = (rz.angleDeg * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
const ro = [rz.originRhino[0] - off[0], rz.originRhino[1] - off[1]];
const toRot = (x, y) => { const dx = x - ro[0], dy = y - ro[1]; return [dx * c + dy * s, -dx * s + dy * c]; };
const fromRot = (u, v) => [ro[0] + u * c - v * s, ro[1] + u * s + v * c];

function gridDef(name) {
  if (name === 'main') {
    const x0 = Math.floor(zones.bounds.min[0]), y0 = Math.floor(zones.bounds.min[1]);
    return {
      name, x0, y0,
      nx: Math.ceil(zones.bounds.max[0]) - x0, ny: Math.ceil(zones.bounds.max[1]) - y0,
      xf: (x, y) => [x, y], owns: (x, y) => !inPoly(x, y),
    };
  }
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (const [x, y] of poly) { const [u, v] = toRot(x, y); u0 = Math.min(u0, u); v0 = Math.min(v0, v); u1 = Math.max(u1, u); v1 = Math.max(v1, v); }
  u0 = Math.floor(u0) - 1; v0 = Math.floor(v0) - 1;
  return {
    name, x0: u0, y0: v0, nx: Math.ceil(u1) + 1 - u0, ny: Math.ceil(v1) + 1 - v0,
    xf: toRot, owns: (x, y) => inPoly(...fromRot(x, y)) ,
    ownsLocal: true,
  };
}

function voxelize(def) {
  const { nx, ny, x0, y0 } = def;
  const vox = new Uint8Array(nx * ny * nz);
  for (const id of PRIORITY) {
    const m = meshes.find(m => m.id === id);
    if (!m) continue;
    // per-column list of crossing heights
    const cols = new Map();
    const P = new Float32Array(m.pos.length);
    for (let i = 0; i < m.pos.length; i += 3) {
      const [u, v] = def.xf(m.pos[i], m.pos[i + 1]);
      P[i] = u - x0; P[i + 1] = v - y0; P[i + 2] = m.pos[i + 2] - zMin;
    }
    for (let t = 0; t < m.idx.length; t += 3) {
      const a = m.idx[t] * 3, b = m.idx[t + 1] * 3, d = m.idx[t + 2] * 3;
      const ax = P[a], ay = P[a + 1], bx = P[b], by = P[b + 1], cx = P[d], cy = P[d + 1];
      const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(den) < 1e-12) continue; // vertical triangle
      const i0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), i1 = Math.min(nx - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
      const j0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), j1 = Math.min(ny - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        // tiny jitter avoids hitting shared edges exactly twice
        const px = i + 0.5 + 1.3e-5, py = j + 0.5 + 2.9e-5;
        const w1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den;
        const w2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den;
        const w3 = 1 - w1 - w2;
        const eps = -1e-7; // inclusive edges; duplicates are merged below
        if (w1 < eps || w2 < eps || w3 < eps) continue;
        const z = w1 * P[a + 2] + w2 * P[b + 2] + w3 * P[d + 2];
        const k = i + nx * j;
        let l = cols.get(k); if (!l) cols.set(k, (l = []));
        // upward ray: face pointing down (den<0) = entering (+1), pointing up = leaving (-1)
        l.push(z, den > 0 ? -1 : 1);
      }
    }
    for (const [k, raw] of cols) {
      const l = [];
      for (let n = 0; n < raw.length; n += 2) l.push([raw[n], raw[n + 1]]);
      l.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
      // merge duplicate hits (same height, same direction) from shared edges/vertices
      const h = [];
      for (const e of l) {
        const last = h[h.length - 1];
        if (last && Math.abs(last[0] - e[0]) < 1e-4 && last[1] === e[1]) continue;
        h.push(e);
      }
      const i = k % nx, j = (k / nx) | 0;
      let w = 0, start = 0;
      for (const [z, sgn] of h) {
        const was = w > 0;
        w += sgn;
        if (!was && w > 0) start = z;
        else if (was && w <= 0) {
          const za = Math.max(0, Math.ceil(start - 0.5)), zb = Math.min(nz - 1, Math.floor(z - 0.5));
          for (let q = za; q <= zb; q++) vox[i + nx * (j + ny * q)] = id;
        }
      }
    }
  }
  // ownership mask + bedrock/soil base
  let count = 0;
  const mask = new Uint8Array(nx * ny); // 1 = owned (simulated), 2 = seam band (drawn only)
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const owned = def.owns(i + 0.5 + x0, j + 0.5 + y0);
    const [wx, wy] = def.name === 'rotated' ? fromRot(i + 0.5 + x0, j + 0.5 + y0) : [i + 0.5 + x0, j + 0.5 + y0];
    const band = !owned && distToPoly(wx, wy) < BAND;
    mask[i + nx * j] = owned ? 1 : band ? 2 : 0;
    if (!owned && !band) { for (let z = 0; z < nz; z++) vox[i + nx * (j + ny * z)] = 0; continue; }
    let lowest = -1;
    for (let z = 1; z < nz; z++) if (vox[i + nx * (j + ny * z)]) { lowest = z; break; }
    if (lowest < 0) continue; // outside the modelled footprint
    vox[i + nx * j] = BEDROCK;
    for (let z = 1; z < lowest; z++) vox[i + nx * (j + ny * z)] = 1;
  }
  for (const v of vox) if (v) count++;
  return { vox, count, mask };
}

const outDir = path.join(root, 'public/voxels');
fs.mkdirSync(outDir, { recursive: true });
const meta = {
  voxelSize: 1, nz, zMin, offsetRhino: off,
  materials: { ...zones.materials, [BEDROCK]: 'bedrock' },
  rotated: { angleDeg: rz.angleDeg, origin: ro },
  boundary: poly,
  grids: {},
};
for (const name of ['main', 'rotated']) {
  const t = Date.now();
  const def = gridDef(name);
  const { vox, count, mask } = voxelize(def);
  fs.writeFileSync(path.join(outDir, `${name}.bin`), vox);
  fs.writeFileSync(path.join(outDir, `${name}.mask.bin`), mask);
  meta.grids[name] = { nx: def.nx, ny: def.ny, nz, x0: def.x0, y0: def.y0, solid: count };
  console.log(`${name}: ${def.nx}x${def.ny}x${nz}, ${count} solid voxels, ${Date.now() - t} ms`);
}
fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 1));
