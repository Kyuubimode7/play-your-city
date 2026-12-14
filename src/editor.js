import * as THREE from 'three';

export const BRUSHES = [
  [1, 1, 1],
  [2, 2, 1],
  [3, 1, 1],
  [1, 3, 1],
  [3, 3, 1],
  [10, 10, 1],
];

// Minecraft-style editing over both voxel grids.
// Hover: voxel raycast (DDA) in each grid's own frame, nearest hit wins.
// Left click uses the selected tool (pickaxe breaks, a block places). Right click does the other one.
// The brush (sx, sy, sz in grid axes) sets how many voxels one click affects.
export function createEditor({ grids, groups, state, camera, dom, palette, canEdit, editCells, controls }) {
  const outline = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
    new THREE.LineBasicMaterial({ color: '#ffd400', depthTest: false, transparent: true })
  );
  outline.renderOrder = 10;
  const ghostMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.35, depthWrite: false });
  const ghost = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), ghostMat);
  ghost.renderOrder = 9;
  outline.visible = ghost.visible = false;
  // mass selection: a rectangle of columns in one grid, drawn as a cyan box from the lowest to the highest top
  const selBox = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
    new THREE.LineBasicMaterial({ color: '#2fd6ff', depthTest: false, transparent: true })
  );
  const selFill = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ color: '#2fd6ff', transparent: true, opacity: 0.12, depthWrite: false }));
  selBox.renderOrder = 11; selFill.renderOrder = 8;
  selBox.visible = selFill.visible = false;

  const ed = { enabled: true, tool: 'pick', material: 4, brush: 0, hit: null, sel: null };
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), inv = new THREE.Matrix4();
  const o = new THREE.Vector3(), d = new THREE.Vector3();

  function solidAt(g, i, j, k) {
    if (i < 0 || j < 0 || k < 0 || i >= g.nx || j >= g.ny || k >= g.nz || k >= state.slice) return false;
    const c = i + g.nx * j;
    if (g.mask[c] !== 1) return false; // only the grid that owns a column is editable
    const v = g.vox[c + g.nx * g.ny * k];
    return v !== 0 && state.visible[v];
  }

  // Amanatides–Woo traversal in voxel space (vx = local x, vy = -local z, vz = local y)
  function castGrid(name, maxT) {
    const g = grids[name], inner = groups[name].inner;
    inv.copy(inner.matrixWorld).invert();
    o.copy(ray.ray.origin).applyMatrix4(inv);
    d.copy(ray.ray.direction).transformDirection(inv);
    const P = [o.x, -o.z, o.y], D = [d.x, -d.z, d.y], N = [g.nx, g.ny, Math.min(g.nz, state.slice)];
    let t0 = 0, t1 = maxT;
    for (let a = 0; a < 3; a++) {
      if (Math.abs(D[a]) < 1e-12) { if (P[a] < 0 || P[a] > N[a]) return null; continue; }
      let ta = (0 - P[a]) / D[a], tb = (N[a] - P[a]) / D[a];
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
      if (t0 > t1) return null;
    }
    const p = P.map((x, a) => x + D[a] * (t0 + 1e-6));
    const c = p.map((x, a) => Math.min(N[a] - 1, Math.max(0, Math.floor(x))));
    const step = D.map(x => (x > 0 ? 1 : -1));
    const tDelta = D.map(x => (Math.abs(x) < 1e-12 ? Infinity : Math.abs(1 / x)));
    const tMax = D.map((x, a) => (Math.abs(x) < 1e-12 ? Infinity : ((x > 0 ? c[a] + 1 : c[a]) - P[a]) / x));
    let prev = null, t = t0;
    for (let n = 0; n < 2000 && t <= t1; n++) {
      if (solidAt(g, c[0], c[1], c[2])) return { name, i: c[0], j: c[1], k: c[2], t, prev };
      prev = [c[0], c[1], c[2]];
      const a = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : tMax[1] < tMax[2] ? 1 : 2;
      t = tMax[a]; c[a] += step[a]; tMax[a] += tDelta[a];
      if (c[a] < 0 || c[a] >= N[a]) break;
    }
    return null;
  }

  function pick(ev) {
    const r = dom.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, controls.object); // the active camera (perspective, or orthographic in plan view)
    let best = null;
    for (const name of Object.keys(grids)) {
      if (!state.gridOn[name]) continue;
      const h = castGrid(name, best ? best.t : 5000);
      if (h && (!best || h.t < best.t)) best = h;
    }
    return best;
  }

  // Brush region anchored on a cell: centred in plan, growing up when placing and down when breaking.
  function region(anchor, mode) {
    const [sx, sy, sz] = BRUSHES[ed.brush];
    const i0 = anchor[0] - Math.floor((sx - 1) / 2), j0 = anchor[1] - Math.floor((sy - 1) / 2);
    const k0 = mode === 'break' ? anchor[2] - (sz - 1) : anchor[2];
    const cells = [];
    for (let k = k0; k < k0 + sz; k++) for (let j = j0; j < j0 + sy; j++) for (let i = i0; i < i0 + sx; i++) cells.push([i, j, k]);
    return { cells, box: [i0, j0, k0, sx, sy, sz] };
  }
  function placeBox(obj, [i0, j0, k0, sx, sy, sz], pad) {
    obj.scale.set(sx + pad, sz + pad, sy + pad);
    obj.position.set(i0 + sx / 2, k0 + sz / 2, -(j0 + sy / 2));
  }

  // What a click would do right now. Pickaxe: break. Block, left: swap the hovered block's material,
  // or (if it can't be changed, e.g. a building) add on top instead. Block, right: add on top.
  // top solid (visible, owned) voxel of a column, or -1
  function topK(g, i, j) {
    const c = i + g.nx * j;
    if (g.mask[c] !== 1) return -1;
    for (let k = Math.min(g.nz, state.slice) - 1; k >= 0; k--) { const v = g.vox[c + g.nx * g.ny * k]; if (v && state.visible[v]) return k; }
    return -1;
  }
  const inSel = hit => { const s = ed.sel; return s && hit && hit.name === s.name && hit.i >= s.i0 && hit.i <= s.i1 && hit.j >= s.j0 && hit.j <= s.j1; };
  function selRange(s) {
    const g = grids[s.name]; let lo = Infinity, hi = -Infinity;
    for (let j = s.j0; j <= s.j1; j++) for (let i = s.i0; i <= s.i1; i++) { const k = topK(g, i, j); if (k >= 0) { lo = Math.min(lo, k); hi = Math.max(hi, k); } }
    return lo === Infinity ? [0, 0] : [lo, hi];
  }
  const selBoxOf = (s, lo, hi) => [s.i0, s.j0, lo, s.i1 - s.i0 + 1, s.j1 - s.j0 + 1, hi - lo + 1];
  // Clicking inside a selection works on every column's top block: pickaxe breaks it, a block (left) swaps it,
  // right click adds a layer on top. Columns where that isn't allowed (locked, same material) are skipped.
  function planSel(button) {
    const s = ed.sel, g = grids[s.name], cells = [];
    const kind = ed.tool === 'pick' ? (button === 0 ? 'break' : null) : button === 0 ? 'replace' : 'place';
    if (!kind) return null;
    for (let j = s.j0; j <= s.j1; j++) for (let i = s.i0; i <= s.i1; i++) {
      const k = topK(g, i, j);
      if (k < 0) continue;
      if (kind === 'place') { if (k + 1 < g.nz) cells.push([i, j, k + 1]); }
      else cells.push([i, j, k]);
    }
    let [lo, hi] = selRange(s);
    if (kind === 'place') hi++;
    const v = kind === 'break' ? 0 : ed.material, mode = kind === 'replace' ? 'replace' : 'place';
    if (kind === 'replace' && !cells.some(c => canEdit(s.name, ...c, v, mode))) return planSel(2); // like a single click on a building
    return { kind, cells, v, mode, box: selBoxOf(s, lo, hi) };
  }
  function plan(hit, button) {
    if (!hit) return null;
    if (ed.tool === 'select') return null;
    if (inSel(hit)) return planSel(button);
    const here = [hit.i, hit.j, hit.k];
    if (ed.tool === 'pick') {
      if (button !== 0) return null;
      return { kind: 'break', ...region(here, 'break'), v: 0, mode: 'place' };
    }
    if (button === 0) {
      const r = region(here, 'break');
      if (r.cells.some(c => canEdit(hit.name, ...c, ed.material, 'replace')))
        return { kind: 'replace', ...r, v: ed.material, mode: 'replace' };
      // already this material: nothing to do. Only locked blocks (building, bedrock) fall back to adding on top.
      if (canEdit(hit.name, hit.i, hit.j, hit.k, 0)) return null;
    }
    // add on top: the first empty cell above the hovered block, whichever face was clicked
    const g = grids[hit.name];
    let k = hit.k + 1;
    while (k < g.nz && g.vox[hit.i + g.nx * (hit.j + g.ny * k)]) k++;
    if (k >= g.nz) return null;
    return { kind: 'place', ...region([hit.i, hit.j, k], 'place'), v: ed.material, mode: 'place' };
  }
  const usable = (hit, p) => p && p.cells.some(c => canEdit(hit.name, ...c, p.v, p.mode));

  function drawSel() {
    const s = ed.sel;
    selBox.visible = selFill.visible = !!s;
    if (!s) return;
    const inner = groups[s.name].inner;
    if (selBox.parent !== inner) { inner.add(selBox); inner.add(selFill); }
    const [lo, hi] = selRange(s), b = selBoxOf(s, lo, hi);
    placeBox(selBox, b, 0.08); placeBox(selFill, b, 0.06);
  }
  function show(hit) {
    ed.hit = hit;
    if (!hit || !ed.enabled) { outline.visible = ghost.visible = false; return; }
    const inner = groups[hit.name].inner;
    if (outline.parent !== inner) { inner.add(outline); inner.add(ghost); }
    if (ed.tool === 'select') {
      placeBox(outline, [hit.i, hit.j, hit.k, 1, 1, 1], 0.04);
      outline.material.color.set('#2fd6ff');
      outline.visible = true; ghost.visible = false;
      return;
    }
    const p = plan(hit, 0), ok = usable(hit, p);
    placeBox(outline, (p && p.kind !== 'place' ? p : region([hit.i, hit.j, hit.k], 'break')).box, 0.04);
    outline.visible = true;
    outline.material.color.set(!ok ? '#7a7a7a' : p.kind === 'break' ? '#ff5a36' : '#ffd400');
    if (ok && p.kind !== 'break') {
      placeBox(ghost, p.box, p.kind === 'replace' ? 0.06 : 0);
      ghostMat.color.copy(palette[ed.material]);
      ghostMat.opacity = p.kind === 'replace' ? 0.6 : 0.35;
      ghost.visible = true;
    } else ghost.visible = false;
  }

  function act(hit, button) {
    const p = plan(hit, button);
    if (p) editCells(hit.name, p.cells, p.v, p.mode);
    if (ed.sel) drawSel();
  }

  let down = null, last = null, dragSel = null;
  // select tool: left-drag over the world draws the rectangle (orbit is paused while dragging);
  // a drag that starts off the world, or with the right/middle button, still orbits/pans.
  dom.addEventListener('pointerdown', ev => {
    if (!ed.enabled || ed.tool !== 'select' || ev.button !== 0) return;
    const h = pick(ev);
    if (!h) return;
    controls.enabled = false;
    dragSel = { name: h.name, i: h.i, j: h.j };
    ed.sel = { name: h.name, i0: h.i, i1: h.i, j0: h.j, j1: h.j };
    drawSel();
  }, { capture: true });
  // where the cursor's ray meets the horizontal plane of the drag start, in that grid's cells (works off the edge too)
  function dragCell(ev) {
    const h = pick(ev);
    if (h && h.name === dragSel.name) return [h.i, h.j];
    const g = grids[dragSel.name], inner = groups[dragSel.name].inner;
    const r = dom.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, controls.object); // the active camera (perspective, or orthographic in plan view)
    inv.copy(inner.matrixWorld).invert();
    o.copy(ray.ray.origin).applyMatrix4(inv); d.copy(ray.ray.direction).transformDirection(inv);
    const k = Math.max(0, selRange(ed.sel)[1]) + 1;
    if (Math.abs(d.y) < 1e-9) return null;
    const t = (k - o.y) / d.y;
    if (t < 0) return null;
    const i = Math.floor(o.x + d.x * t), j = Math.floor(-(o.z + d.z * t));
    return [Math.min(g.nx - 1, Math.max(0, i)), Math.min(g.ny - 1, Math.max(0, j))];
  }
  dom.addEventListener('pointermove', ev => {
    last = ev;
    if (dragSel) {
      const c = dragCell(ev);
      if (c) {
        ed.sel = { name: dragSel.name, i0: Math.min(dragSel.i, c[0]), i1: Math.max(dragSel.i, c[0]), j0: Math.min(dragSel.j, c[1]), j1: Math.max(dragSel.j, c[1]) };
        drawSel();
      }
      return;
    }
    if (!down || ev.buttons === 0) show(pick(ev));
  });
  dom.addEventListener('pointerleave', () => show(null));
  dom.addEventListener('contextmenu', ev => ev.preventDefault());
  dom.addEventListener('pointerdown', ev => { down = { x: ev.clientX, y: ev.clientY, b: ev.button }; });
  dom.addEventListener('pointerup', ev => {
    if (dragSel) {
      dragSel = null; down = null; controls.enabled = true;
      ed.onSelect?.(ed.sel);
      return;
    }
    const dn = down; down = null;
    if (!dn || !ed.enabled || Math.hypot(ev.clientX - dn.x, ev.clientY - dn.y) > 5) return; // drag = orbit/pan
    const hit = pick(ev);
    if (!hit) return;
    act(hit, dn.b === 2 || ev.shiftKey ? 2 : 0);
    show(pick(ev));
  });

  ed.clearSel = () => { ed.sel = null; drawSel(); ed.refresh(); ed.onSelect?.(null); };
  ed.selCount = () => (ed.sel ? (ed.sel.i1 - ed.sel.i0 + 1) * (ed.sel.j1 - ed.sel.j0 + 1) : 0);
  ed.redrawSel = drawSel;
  ed.setEnabled = v => { ed.enabled = v; if (!v) show(null); };
  ed.refresh = () => (last ? show(pick(last)) : ed.hit && show(ed.hit));
  return ed;
}
