import { ask } from './ask.js';

// Save slots store only the voxels that differ from the default world (the files in public/voxels).
// "Set as default" writes the current world over those files (the dev server keeps a backup).

// In the static build (STATIC = import.meta.env.PROD) slots are read-only files: saves/index.json + saves/slot-N.json,
// copied into the site by the build (vite.config.js).
const STATIC = import.meta.env.PROD, BASE = import.meta.env.BASE_URL;

export function createSaves({ grids, meta, onWorldChanged }) {
  const base = {};
  const snapshotBase = () => { for (const [n, g] of Object.entries(grids)) base[n] = g.vox.slice(); };
  snapshotBase();
  const defaultVersion = () => meta.defaultVersion ?? 'rhino-export';

  function diff() {
    const out = {}; let count = 0;
    for (const [n, g] of Object.entries(grids)) {
      const idx = [], val = [], b = base[n], v = g.vox;
      for (let i = 0; i < v.length; i++) if (v[i] !== b[i]) { idx.push(i); val.push(v[i]); }
      out[n] = { idx, val }; count += idx.length;
    }
    return { grids: out, count };
  }

  async function list() {
    const r = await fetch(STATIC ? `${BASE}saves/index.json` : '/api/saves', { cache: 'no-store' });
    if (!r.ok) throw new Error(STATIC ? 'No saved worlds.' : 'saves need the dev server (npm run dev)');
    return r.json();
  }

  async function save(slot) {
    const d = diff();
    const body = { format: 1, savedAt: new Date().toISOString(), defaultVersion: defaultVersion(), editCount: d.count, grids: d.grids };
    const r = await fetch(`/api/saves/${slot}`, { method: 'PUT', body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json()).error);
    return d.count;
  }

  async function load(slot) {
    const r = await fetch(STATIC ? `${BASE}saves/slot-${slot}.json` : `/api/saves/${slot}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(STATIC ? `Slot ${slot} is empty.` : (await r.json()).error);
    const s = await r.json();
    if (s.defaultVersion !== defaultVersion() &&
        !(await ask(`Slot ${slot} was saved on a different default world (${s.defaultVersion}).\nIts edits will be applied on top of the current default. Continue?`, 'Load anyway'))) return null;
    for (const [n, g] of Object.entries(grids)) {
      g.vox.set(base[n]);
      const d = s.grids[n];
      if (d) for (let i = 0; i < d.idx.length; i++) g.vox[d.idx[i]] = d.val[i];
    }
    onWorldChanged();
    return s;
  }

  async function setDefault() {
    const version = new Date().toISOString().replace(/[:.]/g, '-');
    for (const [n, g] of Object.entries(grids)) {
      const r = await fetch(`/api/default/${n}?version=${version}`, { method: 'PUT', body: g.vox });
      if (!r.ok) throw new Error((await r.json()).error);
    }
    meta.defaultVersion = version;
    snapshotBase();
    return version;
  }

  function resetToDefault() {
    for (const [n, g] of Object.entries(grids)) g.vox.set(base[n]);
    onWorldChanged();
  }

  return { list, save, load, setDefault, resetToDefault, diff, defaultVersion };
}
