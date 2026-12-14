import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// Purely visual surroundings: the satellite image and the Rhino "99. real model" buildings/terrain
// that sit inside the satellite's outline. Nothing here is editable or part of the water simulation
// (the editor and the simulation only look at the voxel grids).
// insideGame(x, y): true for Rhino-relative points covered by the voxel world, so duplicates there are skipped.
// gameGround(x, y): ground height (Three Y) of the voxel world at a Rhino-relative point, ignoring buildings, or null.
export async function loadContext(scene, meta, insideGame, gameGround) {
  const group = new THREE.Group();
  group.name = 'context';
  scene.add(group);
  const off = meta.offsetRhino;

  const sat = await (await fetch(`${import.meta.env.BASE_URL}context/satellite.json`, { cache: 'no-store' })).json();
  const r = sat.visibleRect;
  // image UV from a Rhino-relative point: inverse of the (affine) untrimmed surface o + u*eu + v*ev
  const ic = sat.imageCorners, ox = ic.origin[0] - off[0], oy = ic.origin[1] - off[1];
  const ux = ic.uEnd[0] - ic.origin[0], uy = ic.uEnd[1] - ic.origin[1], vx = ic.vEnd[0] - ic.origin[0], vy = ic.vEnd[1] - ic.origin[1];
  const det = ux * vy - uy * vx;
  const im = (x, y) => [((x - ox) * vy - (y - oy) * vx) / det, (ux * (y - oy) - uy * (x - ox)) / det];
  let gltf = null;
  try { gltf = await new GLTFLoader().loadAsync(`${import.meta.env.BASE_URL}context/context.glb`); }
  catch (e) { console.warn('context models not loaded:', e); }
  const isTerrain = n => (n.userData?.layer || '').includes('02. Terrain');

  // ---------- satellite, draped over one smoothed height surface ----------
  try {
    const tex = await new THREE.TextureLoader().loadAsync(`${import.meta.env.BASE_URL}context/${sat.image}`);
    // many phones can't use textures over 4096 px (the image is 4654 tall): scale it down to fit
    const img = tex.image, MAX = 4096;
    if (img.width > MAX || img.height > MAX) {
      const k = MAX / Math.max(img.width, img.height), cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      tex.image = cv; tex.needsUpdate = true;
    }
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const geo = buildDrape(r, im, off, sat.z - off[2], gltf ? gltf.scene.children.filter(isTerrain) : [], gameGround);
    const dmat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide });
    // the satellite is only a placeholder for the outside: cut it away wherever the voxel world is
    dmat.onBeforeCompile = sh => {
      sh.vertexShader = 'attribute float inGame;\nvarying float vInGame;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvInGame = inGame;');
      sh.fragmentShader = 'varying float vInGame;\n' + sh.fragmentShader.replace('void main() {', 'void main() {\nif (vInGame > 0.5) discard;');
    };
    const drape = new THREE.Mesh(geo, dmat);
    drape.name = 'satelliteDrape';
    group.add(drape);
  } catch (e) {
    console.warn('satellite image not loaded (copy it to public/context/satellite.jpg):', e);
  }

  // ---------- context buildings (terrain is represented by the drape) ----------
  if (gltf) {
    // everything is cut at the satellite's edge (objects that only partly overlap it are included)
    const clip = [
      new THREE.Plane(new THREE.Vector3(1, 0, 0), -(r.minX - off[0])),
      new THREE.Plane(new THREE.Vector3(-1, 0, 0), r.maxX - off[0]),
      new THREE.Plane(new THREE.Vector3(0, 0, -1), -(r.minY - off[1])), // Three Z = -rhino y
      new THREE.Plane(new THREE.Vector3(0, 0, 1), r.maxY - off[1]),
    ];
    // one flat grey for all context, flat-shaded (welded Rhino meshes otherwise look blobby), no outlines
    const mat = new THREE.MeshLambertMaterial({ color: '#6f6f6f', side: THREE.DoubleSide, flatShading: true, clippingPlanes: clip });
    let kept = 0, skipped = 0;
    for (const node of [...gltf.scene.children]) {
      const ex = node.userData || {};
      if (isTerrain(node)) continue;
      if (ex.cx !== undefined && insideGame(ex.cx, ex.cy)) { skipped++; continue; }
      node.traverse(o => {
        if (!o.isMesh) return;
        o.geometry = o.geometry.toNonIndexed();
        o.geometry.computeVertexNormals();
        o.material = mat;
      });
      group.add(node);
      kept++;
    }
    console.info(`context: ${kept} buildings shown, ${skipped} skipped inside the voxel world`);
  }
  return group;
}

// Height surface over the satellite's visible rect, sampled every STEP m:
// voxel ground inside the game, else the highest context-terrain surface, gaps filled from neighbours, then smoothed.
const STEP = 2;
function buildDrape(r, im, off, baseY, terrainNodes, gameGround) {
  const x0 = r.minX - off[0], y0 = r.minY - off[1];
  const nx = Math.ceil((r.maxX - r.minX) / STEP) + 1, ny = Math.ceil((r.maxY - r.minY) / STEP) + 1;
  const H = new Float32Array(nx * ny).fill(NaN);
  const game = new Uint8Array(nx * ny);

  // rasterize terrain triangles (Rhino-relative plan x, y = -threeZ; height = threeY), keep the highest
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (const node of terrainNodes) node.traverse(o => {
    if (!o.isMesh) return;
    o.updateWorldMatrix(true, false);
    const pos = o.geometry.attributes.position, idx = o.geometry.index;
    const n = idx ? idx.count : pos.count;
    for (let t = 0; t < n; t += 3) {
      const ia = idx ? idx.getX(t) : t, ib = idx ? idx.getX(t + 1) : t + 1, ic = idx ? idx.getX(t + 2) : t + 2;
      a.fromBufferAttribute(pos, ia).applyMatrix4(o.matrixWorld);
      b.fromBufferAttribute(pos, ib).applyMatrix4(o.matrixWorld);
      c.fromBufferAttribute(pos, ic).applyMatrix4(o.matrixWorld);
      const ax = (a.x - x0) / STEP, ay = (-a.z - y0) / STEP, bx = (b.x - x0) / STEP, by = (-b.z - y0) / STEP, cx = (c.x - x0) / STEP, cy = (-c.z - y0) / STEP;
      const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(den) < 1e-9) continue; // vertical face
      const i0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))), i1 = Math.min(nx - 1, Math.floor(Math.max(ax, bx, cx)));
      const j0 = Math.max(0, Math.ceil(Math.min(ay, by, cy))), j1 = Math.min(ny - 1, Math.floor(Math.max(ay, by, cy)));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const w1 = ((by - cy) * (i - cx) + (cx - bx) * (j - cy)) / den, w2 = ((cy - ay) * (i - cx) + (ax - cx) * (j - cy)) / den, w3 = 1 - w1 - w2;
        if (w1 < -1e-6 || w2 < -1e-6 || w3 < -1e-6) continue;
        const h = w1 * a.y + w2 * b.y + w3 * c.y, k = i + nx * j;
        if (!(H[k] >= h)) H[k] = h;
      }
    }
  });
  // the game's own ground wins inside the voxel world
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const g = gameGround(x0 + i * STEP, y0 + j * STEP);
    if (g !== null) { H[i + nx * j] = g; game[i + nx * j] = 1; }
  }
  // fill every gap from its neighbours, ring by ring, until the whole grid is covered (no drop-offs)
  for (let pass = 0; pass < nx + ny; pass++) {
    const src = H.slice();
    let filled = 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = i + nx * j;
      if (!Number.isNaN(src[k])) continue;
      let s = 0, n = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
        const v = src[ii + nx * jj];
        if (!Number.isNaN(v)) { s += v; n++; }
      }
      if (n) { H[k] = s / n; filled++; }
    }
    if (!filled) break;
  }
  for (let k = 0; k < H.length; k++) if (Number.isNaN(H[k])) H[k] = baseY;
  // smooth (3x3 box, twice) so voxel steps and terrain facets read as one surface
  for (let pass = 0; pass < 2; pass++) {
    const src = H.slice();
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      let s = 0, n = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
        s += src[ii + nx * jj]; n++;
      }
      H[i + nx * j] = s / n;
    }
  }
  // inside the voxel world keep the drape just under the voxels so it never pokes through
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = i + nx * j;
    if (game[k]) { const g = gameGround(x0 + i * STEP, y0 + j * STEP); H[k] = Math.min(H[k], g - 0.15); }
  }

  const pos = new Float32Array(nx * ny * 3), uv = new Float32Array(nx * ny * 2);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = i + nx * j;
    const x = Math.min(x0 + i * STEP, r.maxX - off[0]), y = Math.min(y0 + j * STEP, r.maxY - off[1]);
    pos.set([x, H[k], -y], k * 3);
    uv.set(im(x, y), k * 2);
  }
  const index = [];
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const k = i + nx * j;
    index.push(k, k + 1, k + nx, k + 1, k + nx + 1, k + nx);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('inGame', new THREE.BufferAttribute(Float32Array.from(game), 1));
  geo.setIndex(index);
  return geo;
}
