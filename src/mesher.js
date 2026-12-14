import * as THREE from 'three';

export const CHUNK = 32;
const AO_LEVELS = [0.5, 0.68, 0.84, 1];

// Faces in grid-local Rhino coords (x=i, y=j, z=k up), corners CCW seen from outside.
const FACES = [
  { d: [1, 0, 0], c: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] },
  { d: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  { d: [0, 1, 0], c: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]] },
  { d: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { d: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { d: [0, 0, -1], c: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]] },
];
// n = normal axis, u/v = the two in-plane axes (a = both, for AO lookups)
for (const f of FACES) {
  f.n = f.d.findIndex(x => x !== 0);
  f.a = [0, 1, 2].filter(x => x !== f.n);
  [f.u, f.v] = f.a;
}

/**
 * Builds a face-culled, greedy-merged mesh for one chunk. Output is in Three.js space
 * (X = x, Y = z up, Z = -y), relative to the grid's local origin.
 * Greedy meshing: per face direction and slice, neighbouring faces of the same material whose four AO corners
 * are all the same level merge into one rectangle. Faces with uneven AO (next to walls/edges) stay 1x1 so the
 * ambient-occlusion gradients look exactly as before.
 */
export function buildChunkGeometry(g, cx, cy, cz, state, palette) {
  const { nx, ny, vox } = g;
  const nz = Math.min(g.nz, state.slice);
  const shown = (i, j, k) => {
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return 0;
    const v = vox[i + nx * (j + ny * k)];
    return v && state.visible[v] ? v : 0;
  };
  const lo = [cx, cy, cz], hi = [Math.min(cx + CHUNK, nx), Math.min(cy + CHUNK, ny), Math.min(cz + CHUNK, nz)];
  const pos = [], nor = [], col = [], idx = [];
  const key = new Int32Array(CHUNK * CHUNK), aos = new Uint8Array(CHUNK * CHUNK * 4);
  const p = [0, 0, 0], ao = [0, 0, 0, 0];

  function faceAO(f, i, j, k) {
    const ni = i + f.d[0], nj = j + f.d[1], nk = k + f.d[2];
    for (let q = 0; q < 4; q++) {
      const c = f.c[q], s1 = [0, 0, 0], s2 = [0, 0, 0];
      s1[f.a[0]] = c[f.a[0]] ? 1 : -1; s2[f.a[1]] = c[f.a[1]] ? 1 : -1;
      const side1 = shown(ni + s1[0], nj + s1[1], nk + s1[2]) ? 1 : 0;
      const side2 = shown(ni + s2[0], nj + s2[1], nk + s2[2]) ? 1 : 0;
      const corner = shown(ni + s1[0] + s2[0], nj + s1[1] + s2[1], nk + s1[2] + s2[2]) ? 1 : 0;
      ao[q] = side1 && side2 ? 0 : 3 - (side1 + side2 + corner);
    }
  }
  function emit(f, v, i, j, k, w, h, a4) {
    const base = pos.length / 3, color = palette[v];
    const shade = f.d[2] === 1 ? 1 : f.d[2] === -1 ? 0.65 : f.d[0] !== 0 ? 0.88 : 0.82;
    for (let q = 0; q < 4; q++) {
      const c = f.c[q];
      const ext = [c[0], c[1], c[2]];
      ext[f.u] *= w; ext[f.v] *= h;
      const l = shade * AO_LEVELS[a4[q]];
      pos.push(i + ext[0], k + ext[2], -(j + ext[1]));
      nor.push(f.d[0], f.d[2], -f.d[1]);
      col.push(color.r * l, color.g * l, color.b * l);
    }
    // flip the quad diagonal so AO gradients don't show a seam
    if (a4[0] + a4[2] < a4[1] + a4[3]) idx.push(base + 1, base + 2, base + 3, base + 1, base + 3, base);
    else idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  for (const f of FACES) {
    const n = f.n, u = f.u, vv = f.v;
    const W = hi[u] - lo[u], H = hi[vv] - lo[vv];
    for (let sl = lo[n]; sl < hi[n]; sl++) {
      // 1) mask of faces in this slice: key = material*8 + level when AO is uniform (mergeable), or -1 (single)
      key.fill(0);
      for (let b = 0; b < H; b++) for (let a = 0; a < W; a++) {
        p[n] = sl; p[u] = lo[u] + a; p[vv] = lo[vv] + b;
        const v = shown(p[0], p[1], p[2]);
        if (!v || shown(p[0] + f.d[0], p[1] + f.d[1], p[2] + f.d[2])) continue;
        faceAO(f, p[0], p[1], p[2]);
        const m = a + W * b;
        aos.set(ao, m * 4);
        key[m] = ao[0] === ao[1] && ao[1] === ao[2] && ao[2] === ao[3] ? v * 8 + ao[0] + 1 : -v;
      }
      // 2) greedy rectangles over equal keys
      for (let b = 0; b < H; b++) for (let a = 0; a < W; a++) {
        const m = a + W * b, kk = key[m];
        if (kk === 0) continue;
        let w = 1, h = 1;
        if (kk > 0) {
          while (a + w < W && key[m + w] === kk) w++;
          grow: while (b + h < H) {
            for (let x = 0; x < w; x++) if (key[a + x + W * (b + h)] !== kk) break grow;
            h++;
          }
        }
        p[n] = sl; p[u] = lo[u] + a; p[vv] = lo[vv] + b;
        emit(f, kk > 0 ? (kk - 1) >> 3 : -kk, p[0], p[1], p[2], w, h, aos.subarray(m * 4, m * 4 + 4));
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) key[a + x + W * (b + y)] = 0;
      }
    }
  }
  if (!idx.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  return geo;
}
