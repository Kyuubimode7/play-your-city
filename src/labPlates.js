// Four procedural demo plates for the lab (lab.html), in one voxel grid "main".
// Each plate: a 2-voxel dark base (bedrock) with a white concrete top, plus a scenario on it.
// Coordinates: i = x (right), j = rhino y (away from the default camera), k = up.

export const PLATE = 26, GAP = 5, NZ = 12;
const B = 2; // index of the base concrete layer: the plain plate surface sits at height B + 1

// materials (same ids as the game): 1 soil, 2 grass, 3 recharge well, 4 concrete, 7 bedrock (plate base)
const SOIL = 1, GRASS = 2, WELL = 3, CONC = 4, BASE = 7;

// small deterministic random, so the plates look the same every time
function rng(seed) { return () => ((seed = (seed * 16807) % 2147483647) / 2147483647); }

// Layout: one continuous row, left to right on screen.
export const SCENARIOS = [
  { id: 'broken', label: 'Broken Concrete' },
  { id: 'decon', label: 'Deconcretization' },
  { id: 'contour', label: 'Contoured Surface' },
  { id: 'channel', label: 'Water Channel' },
];

export function buildLabGrid() {
  // plates sit in a screen-aligned row for the default axo camera (looking from the front-left at 45°):
  // screen-right is (+i, -j), so the row runs along that diagonal of the grid
  const n = SCENARIOS.length, S = PLATE + GAP, nx = GAP + n * S, ny = nx, nz = NZ;
  const vox = new Uint8Array(nx * ny * nz), mask = new Uint8Array(nx * ny);
  const set = (i, j, k, v) => { vox[i + nx * (j + ny * k)] = v; };

  SCENARIOS.forEach((s, idx) => {
    const ox = GAP + S * idx, oy = GAP + S * (n - 1 - idx);
    s.origin = [ox, oy];
    const col = PLAN[s.id]();
    for (let b = 0; b < PLATE; b++) for (let a = 0; a < PLATE; a++) {
      const i = ox + a, j = oy + b, stack = col(a, b);
      mask[i + nx * j] = 1;
      stack.forEach((v, k) => v && set(i, j, k, v));
    }
  });
  return { nx, ny, nz, x0: 0, y0: 0, vox, mask };
}

// column stack helper: base + concrete up to `top` (inclusive), then optional overrides from the top down
function stack(top, topMats = []) {
  const out = [BASE, BASE];
  for (let k = B; k <= top; k++) out.push(CONC);
  topMats.forEach((m, n) => { if (m) out[top - n] = m; });
  return out;
}

const PLAN = {
  // A plate with terraces stepping down towards the front, and three gardens on them. The gardens are
  // placed along an imaginary V (from ax, ay towards the far corners): both sides of it on the second
  // terrace, inside it on the third.
  contour() {
    const ax = PLATE / 2 - 0.5, ay = 4;
    // three gardens (grass with beds of soil): on the second terrace on both sides outside the V,
    // and on the third terrace inside the V
    const armR = b => ax + ((b - ay) * (PLATE - 3 - ax)) / (PLATE - 2 - ay); // the right arm's x at row b
    const armL = b => ax + ((b - ay) * (2 - ax)) / (PLATE - 2 - ay); // the left arm's x at row b
    const inGarden = (a, b, t) =>
      (t === 1 && (a >= armR(b) + 2 || a <= armL(b) - 2)) || (t === 2 && a >= armL(b) + 2 && a <= armR(b) - 2);
    const garden = (a, b, t) => {
      const b0 = t * 7, b1 = b0 + 6;
      if (b <= b0 || b >= b1 || a < 2 || a > PLATE - 3 || !inGarden(a, b, t)) return 0;
      const bed = b === b0 + 2 || b === b0 + 3;
      return bed && a % 5 !== 0 ? SOIL : GRASS;
    };
    return (a, b) => {
      const t = Math.min(3, Math.floor(b / 7)), top = B + t; // terraces rising away from the camera
      const m = garden(a, b, t);
      return m ? stack(top, [m]) : stack(top);
    };
  },

  // A raised plate with a branching channel cut 2 voxels deep; a well where the branches meet.
  channel() {
    const cells = new Set();
    const line = (x0, y0, x1, y1) => {
      for (let t = 0; t <= 1.0001; t += 0.02) cells.add(`${Math.round(x0 + (x1 - x0) * t)},${Math.round(y0 + (y1 - y0) * t)}`);
    };
    const c = PLATE / 2;
    line(c - 7, c - 6, c - 7, c + 2); line(c - 7, c + 2, c - 2, c + 2); // left hook
    line(c - 2, c + 2, c - 2, c + 7); line(c - 2, c + 7, c + 3, c + 7); // up and over
    line(c - 2, c + 2, c + 4, c + 2); line(c + 4, c + 2, c + 4, c - 4); // right branch
    line(c + 4, c - 4, c + 8, c - 4); line(c - 7, c - 6, c - 3, c - 6); // little spurs
    const wellAt = `${c - 2},${c + 2}`;
    return (a, b) => {
      const near = [...cells].some(s => { const [x, y] = s.split(',').map(Number); return Math.abs(x - a) <= 3 && Math.abs(y - b) <= 3; });
      const top = B + (near ? 1 : 2); // the ground falls one step towards the channel
      const key = `${a},${b}`;
      if (key === wellAt) return stack(B, [WELL]);
      if (cells.has(key)) return stack(B - 1 + 1); // channel bed: plain concrete at the base level
      return stack(top);
    };
  },

  // A flat concrete plate with scattered small breaks of soil and grass (no well: it would drain the plate and
  // hide the comparison with the deconcretized plate).
  broken() {
    const r = rng(42), patches = new Map();
    for (let n = 0; n < 26; n++) {
      const x = 3 + Math.floor(r() * (PLATE - 6)), y = 3 + Math.floor(r() * (PLATE - 6)), m = r() < 0.55 ? SOIL : GRASS;
      const w = 1 + Math.floor(r() * 2), h = 1 + Math.floor(r() * 2);
      for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) patches.set(`${x + dx},${y + dy}`, m);
    }
    const c = PLATE / 2 - 0.5;
    return (a, b) => {
      const top = B + 1; // flat: the only difference from the deconcretized plate is what the surface absorbs
      const m = patches.get(`${a},${b}`);
      return m ? stack(top, [m]) : stack(top);
    };
  },

  // The same flat plate, with one large irregular area opened up to soil and planted with grass.
  decon() {
    const r = rng(7), blobs = [], soil = [];
    for (let n = 0; n < 7; n++) blobs.push([7 + r() * 9, 6 + r() * 14, 3 + r() * 3.5]);
    for (let n = 0; n < 6; n++) soil.push([6 + r() * 11, 5 + r() * 16, 1.5 + r() * 2.2]);
    const c = PLATE / 2 - 0.5;
    return (a, b) => {
      const top = B + 1; // flat, same height as the broken-concrete plate
      const inBlob = blobs.some(([x, y, rad]) => Math.hypot(a - x, b - y) < rad);
      if (!inBlob) return stack(top);
      const grass = !soil.some(([x, y, rad]) => Math.hypot(a - x, b - y) < rad); // grass, with patches of bare soil
      return stack(top, [grass ? GRASS : SOIL, SOIL]);
    };
  },
};
