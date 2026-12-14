// Rain/runoff simulation on a column graph spanning both voxel grids.
// Each voxel column (in either grid) is a node. Inside a grid, nodes link to their 8 neighbours (D8);
// across the seam, nodes link to other-grid columns whose centres are within SEAM_RADIUS.
// Each step water moves from a column to its steepest-descent neighbour on the water surface (ground + depth).

// Recharge wells (water block): each well block in a column's top stack holds WELL_CAPACITY m³
// and returns WELL_RECHARGE m³/h of it to the ground (used/infiltrated). Full wells let water pass on.
export const WELL = 3, WELL_CAPACITY = 2, WELL_RECHARGE = 1.5;
export const RUNOFF = { 1: 1, 2: 1, 3: 1, 4: 0.9, 5: 0.95, 6: 0.95, 7: 1 }; // fraction of rain that reaches the surface
// Soil and grass absorb: all rain lands on them, then standing water soaks in at `rate` (mm/h) until the
// column's moisture store (`cap`, m of water) is full; a saturated column behaves like a hard surface.
// Moisture drains deeper at `perc` (mm/h), so a full store keeps taking water at that rate and dries after the rain.
// Rates are typical for urban topsoil: it keeps absorbing at about the percolation rate once its store is full.
export const SOAK = { 1: { rate: 30, cap: 0.1, perc: 15 }, 2: { rate: 45, cap: 0.12, perc: 20 } };
const SEAM_RADIUS = 1.6;

export function buildGraph(grids, meta) {
  const th = (meta.rotated.angleDeg * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th), o = meta.rotated.origin;
  const toWorld = (name, u, v) => (name === 'rotated' ? [o[0] + u * c - v * s, o[1] + u * s + v * c] : [u, v]);

  const nodes = [];
  const colId = {};
  for (const [name, g] of Object.entries(grids)) {
    const map = new Int32Array(g.nx * g.ny).fill(-1);
    for (let j = 0; j < g.ny; j++)
      for (let i = 0; i < g.nx; i++) {
        if (!g.vox[i + g.nx * j]) continue; // no bedrock = not part of this grid's footprint
        if (g.mask[i + g.nx * j] !== 1) continue; // seam band: drawn only, mirrored from the other grid
        const [x, y] = toWorld(name, g.x0 + i + 0.5, g.y0 + j + 0.5);
        map[i + g.nx * j] = nodes.length;
        nodes.push({ name, i, j, x, y });
      }
    colId[name] = map;
  }
  const N = nodes.length;
  const gx = new Float32Array(N), gy = new Float32Array(N);
  nodes.forEach((n, k) => { gx[k] = n.x; gy[k] = n.y; });

  // spatial hash on world xy
  const CELL = 2, hash = new Map();
  const key = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  nodes.forEach((n, k) => { const kk = key(n.x, n.y); (hash.get(kk) || hash.set(kk, []).get(kk)).push(k); });
  const near = (x, y, r) => {
    const out = [];
    for (let a = Math.floor((x - r) / CELL); a <= Math.floor((x + r) / CELL); a++)
      for (let b = Math.floor((y - r) / CELL); b <= Math.floor((y + r) / CELL); b++)
        for (const k of hash.get(`${a},${b}`) || []) {
          const d = Math.hypot(gx[k] - x, gy[k] - y);
          if (d <= r) out.push([k, d]);
        }
    return out;
  };

  const links = Array.from({ length: N }, () => new Map());
  const outlet = new Uint8Array(N);
  let seamLinks = 0;
  for (let k = 0; k < N; k++) {
    const n = nodes[k], g = grids[n.name], map = colId[n.name];
    let missing = false;
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const i = n.i + di, j = n.j + dj;
        const m = i >= 0 && j >= 0 && i < g.nx && j < g.ny ? map[i + g.nx * j] : -1;
        if (m >= 0) { links[k].set(m, Math.hypot(di, dj)); continue; }
        missing = true;
        // empty neighbour position: is it covered by the other grid? If not, it's the edge of the world.
        const [wx, wy] = toWorld(n.name, g.x0 + i + 0.5, g.y0 + j + 0.5);
        if (!near(wx, wy, 0.75).some(([q]) => nodes[q].name !== n.name)) outlet[k] = 1;
      }
    if (missing)
      for (const [q, d] of near(n.x, n.y, SEAM_RADIUS)) {
        if (nodes[q].name === n.name) continue;
        const dd = Math.max(d, 0.5);
        if (!links[k].has(q)) { links[k].set(q, dd); seamLinks++; }
        if (!links[q].has(k)) { links[q].set(k, dd); seamLinks++; }
      }
  }
  // CSR
  const start = new Uint32Array(N + 1);
  for (let k = 0; k < N; k++) start[k + 1] = start[k] + links[k].size;
  const nbr = new Uint32Array(start[N]), dist = new Float32Array(start[N]);
  for (let k = 0; k < N; k++) { let p = start[k]; for (const [m, d] of links[k]) { nbr[p] = m; dist[p++] = d; } }

  // Seam band columns (drawn by both grids, clipped) show the water level of the nearest simulated column.
  const band = [];
  for (const [name, g] of Object.entries(grids))
    for (let j = 0; j < g.ny; j++)
      for (let i = 0; i < g.nx; i++) {
        const c = i + g.nx * j;
        if (g.mask[c] !== 2 || !g.vox[c]) continue;
        const [x, y] = toWorld(name, g.x0 + i + 0.5, g.y0 + j + 0.5);
        let best = -1, bd = Infinity;
        for (const [q, d] of near(x, y, 2)) if (d < bd) { bd = d; best = q; }
        let top = 0;
        for (let z = g.nz - 1; z >= 0; z--) if (g.vox[c + g.nx * g.ny * z]) { top = z + 1; break; }
        if (best >= 0) band.push({ name, i, j, mirror: best, ground: top });
      }

  return { N, nodes, colId, start, nbr, dist, outlet, x: gx, y: gy, seamLinks, band };
}

export function createSim(graph, grids) {
  const { N, nodes, start, nbr, dist, outlet } = graph;
  const ground = new Float32Array(N); // top of solid, in metres above grid base
  const mat = new Uint8Array(N);
  const water = new Float32Array(N);
  const delta = new Float32Array(N);
  const target = new Int32Array(N).fill(-1); // current D8 receiver, for display/debug
  const wellBlocks = new Uint8Array(N); // well blocks stacked at the column top
  const wellStore = new Float32Array(N); // m³ currently held
  const wells = new Set();
  const moisture = new Float32Array(N); // m of water held in the top soil (soil/grass only)

  function updateColumn(k) {
    const n = nodes[k], g = grids[n.name];
    let top = 0, m = 0;
    for (let z = g.nz - 1; z >= 0; z--) {
      const v = g.vox[n.i + g.nx * (n.j + g.ny * z)];
      if (v) { top = z + 1; m = v; break; }
    }
    ground[k] = top; mat[k] = m;
    let b = 0;
    for (let z = top - 1; z >= 0 && g.vox[n.i + g.nx * (n.j + g.ny * z)] === WELL; z--) b++;
    wellBlocks[k] = b;
    if (b) ground[k] = top - b; // a well is an open pit: runoff falls in down to its base
    if (b) wells.add(k); else { wells.delete(k); wellStore[k] = 0; }
    if (!SOAK[m]) moisture[k] = 0; else moisture[k] = Math.min(moisture[k], SOAK[m].cap);
    wellStore[k] = Math.min(wellStore[k], b * WELL_CAPACITY);
  }
  for (let k = 0; k < N; k++) updateColumn(k);

  const stats = { time: 0, rained: 0, infiltrated: 0, outflow: 0, recharged: 0, captured: 0, evaporated: 0 };
  // Evaporation (mm/h) from standing water, only while it isn't raining. 0.3 mm/h is a warm dry day
  // (~7 mm/day); the lab raises it so puddles visibly dry up in a recording.
  const sim = { evaporation: 0.3 };

  /** One step: dt seconds, rain in mm/h. */
  function step(dt, rainMmH) {
    const rain = (rainMmH / 1000 / 3600) * dt;
    delta.fill(0);
    for (let k = 0; k < N; k++) {
      if (rain > 0) {
        const r = RUNOFF[mat[k]] ?? 1;
        water[k] += rain * r;
        stats.rained += rain; stats.infiltrated += rain * (1 - r);
      }
      const w = water[k];
      if (w <= 1e-6) { target[k] = -1; continue; }
      const H = ground[k] + w;
      let best = -1, bestS = 0, bestDrop = 0;
      for (let p = start[k]; p < start[k + 1]; p++) {
        const m = nbr[p], drop = H - (ground[m] + water[m]);
        if (drop <= 0) continue;
        const sl = drop / dist[p];
        if (sl > bestS) { bestS = sl; best = m; bestDrop = drop; }
      }
      target[k] = best;
      const out = outlet[k] ? w * 0.5 : 0;
      if (out) { delta[k] -= out; stats.outflow += out; }
      if (best < 0) continue;
      // move at most half the surface difference (levels out instead of oscillating)
      const mv = Math.min(w - out, bestDrop * 0.5) * 0.9;
      delta[k] -= mv; delta[best] += mv;
    }
    for (let k = 0; k < N; k++) { water[k] = Math.max(0, water[k] + delta[k]); }
    // soil and grass soak up standing water (up to their infiltration rate and remaining room), then slowly drain
    for (let k = 0; k < N; k++) {
      const s = SOAK[mat[k]];
      if (!s) continue;
      const inf = Math.min(water[k], (s.rate / 1000 / 3600) * dt, s.cap - moisture[k]);
      if (inf > 0) { water[k] -= inf; moisture[k] += inf; stats.infiltrated += inf; }
      moisture[k] = Math.max(0, moisture[k] - (s.perc / 1000 / 3600) * dt); // drains deeper; already counted as soaked in
    }
    // evaporation from standing water once the rain stops
    if (rain === 0 && sim.evaporation > 0) {
      const e = (sim.evaporation / 1000 / 3600) * dt;
      for (let k = 0; k < N; k++) {
        const v = Math.min(water[k], e);
        if (v > 0) { water[k] -= v; stats.evaporated += v; }
      }
    }
    // wells: take in surface water while there is room, and slowly give it back to the ground
    const use = (WELL_RECHARGE / 3600) * dt;
    for (const k of wells) {
      const cap = wellBlocks[k] * WELL_CAPACITY;
      const take = Math.min(water[k], cap - wellStore[k]);
      if (take > 0) { water[k] -= take; wellStore[k] += take; stats.captured += take; }
      const r = Math.min(wellStore[k], use * wellBlocks[k]);
      wellStore[k] -= r; stats.recharged += r;
    }
    stats.time += dt;
  }

  function reset() {
    water.fill(0); target.fill(-1); wellStore.fill(0); moisture.fill(0);
    Object.assign(stats, { time: 0, rained: 0, infiltrated: 0, outflow: 0, recharged: 0, captured: 0, evaporated: 0 });
  }
  function wellSummary() {
    let stored = 0, cap = 0;
    for (const k of wells) { stored += wellStore[k]; cap += wellBlocks[k] * WELL_CAPACITY; }
    return { count: wells.size, stored, cap };
  }

  /** 0..1: how full a column's soil moisture store is (0 for materials that don't absorb). */
  const wetness = k => (SOAK[mat[k]] ? moisture[k] / SOAK[mat[k]].cap : 0);
  return Object.assign(sim, { ground, mat, water, moisture, wetness, target, stats, step, reset, updateColumn, wellBlocks, wellStore, wellSummary });
}
