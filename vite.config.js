import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';

// Dev-only API: save slots in ./saves and "set as default" (bake the edited world into public/voxels).
const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const SAVES = path.join(ROOT, 'saves');
const VOX = path.join(ROOT, 'public/voxels');
const SLOTS = 5;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
const json = (res, code, obj) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); };

function worldApi() {
  return {
    name: 'world-api',
    configureServer(server) {
      server.middlewares.use('/api', async (req, res) => {
        try {
          const url = new URL(req.url, 'http://x');
          const parts = url.pathname.split('/').filter(Boolean);

          // GET /api/saves -> summary of every slot
          if (parts[0] === 'saves' && parts.length === 1 && req.method === 'GET') {
            const list = [];
            for (let n = 1; n <= SLOTS; n++) {
              const f = path.join(SAVES, `slot-${n}.json`);
              if (!fs.existsSync(f)) { list.push({ slot: n, empty: true }); continue; }
              const s = JSON.parse(fs.readFileSync(f, 'utf8'));
              list.push({ slot: n, savedAt: s.savedAt, edits: s.editCount, defaultVersion: s.defaultVersion });
            }
            return json(res, 200, list);
          }
          // GET/PUT/DELETE /api/saves/:n
          if (parts[0] === 'saves' && parts.length === 2) {
            const n = Number(parts[1]);
            if (!(n >= 1 && n <= SLOTS)) return json(res, 400, { error: 'bad slot' });
            const f = path.join(SAVES, `slot-${n}.json`);
            if (req.method === 'GET') {
              if (!fs.existsSync(f)) return json(res, 404, { error: 'empty slot' });
              res.setHeader('content-type', 'application/json');
              return res.end(fs.readFileSync(f));
            }
            if (req.method === 'PUT') {
              const body = await readBody(req);
              JSON.parse(body.toString('utf8')); // validate
              fs.mkdirSync(SAVES, { recursive: true });
              fs.writeFileSync(f, body);
              return json(res, 200, { ok: true });
            }
            if (req.method === 'DELETE') {
              if (fs.existsSync(f)) fs.unlinkSync(f);
              return json(res, 200, { ok: true });
            }
          }
          // GET/PUT /api/views -> saved camera views (saves/views.json, an array of 5 entries or null)
          if (parts[0] === 'views' && parts.length === 1) {
            const f = path.join(SAVES, 'views.json');
            if (req.method === 'GET') return json(res, 200, fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : Array(SLOTS).fill(null));
            if (req.method === 'PUT') {
              const body = await readBody(req);
              const v = JSON.parse(body.toString('utf8'));
              if (!Array.isArray(v) || v.length !== SLOTS) return json(res, 400, { error: 'expected 5 views' });
              fs.mkdirSync(SAVES, { recursive: true });
              fs.writeFileSync(f, JSON.stringify(v, null, 1));
              return json(res, 200, { ok: true });
            }
          }
          // PUT /api/default/:grid  (raw voxel bytes) -> overwrite the starting world, keeping a backup
          if (parts[0] === 'default' && parts.length === 2 && req.method === 'PUT') {
            const grid = parts[1];
            const meta = JSON.parse(fs.readFileSync(path.join(VOX, 'meta.json'), 'utf8'));
            const g = meta.grids[grid];
            if (!g) return json(res, 400, { error: 'unknown grid' });
            const body = await readBody(req);
            if (body.length !== g.nx * g.ny * g.nz) return json(res, 400, { error: 'size mismatch' });
            const version = url.searchParams.get('version');
            const backup = path.join(VOX, 'backup', String(meta.defaultVersion ?? 'rhino-export'));
            fs.mkdirSync(backup, { recursive: true });
            const target = path.join(VOX, `${grid}.bin`);
            if (!fs.existsSync(path.join(backup, `${grid}.bin`))) fs.copyFileSync(target, path.join(backup, `${grid}.bin`));
            fs.writeFileSync(target, body);
            if (version) { meta.defaultVersion = version; fs.writeFileSync(path.join(VOX, 'meta.json'), JSON.stringify(meta, null, 1)); }
            return json(res, 200, { ok: true, backup: path.relative(ROOT, backup) });
          }
          json(res, 404, { error: 'not found' });
        } catch (e) {
          json(res, 500, { error: String(e.message || e) });
        }
      });
    },
  };
}

// Build only (the GitHub Pages site): copy the save slots and camera views in as read-only files
// (saves/index.json lists the slots), and leave out the default-world backups. The lab is not built
// (only index.html is an entry point).
function staticSaves() {
  let outDir;
  return {
    name: 'static-saves',
    apply: 'build',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
    closeBundle() {
      const out = path.join(outDir, 'saves');
      fs.mkdirSync(out, { recursive: true });
      const list = [];
      for (let n = 1; n <= SLOTS; n++) {
        const f = path.join(SAVES, `slot-${n}.json`);
        if (!fs.existsSync(f)) { list.push({ slot: n, empty: true }); continue; }
        const s = JSON.parse(fs.readFileSync(f, 'utf8'));
        list.push({ slot: n, savedAt: s.savedAt, edits: s.editCount, defaultVersion: s.defaultVersion });
        fs.copyFileSync(f, path.join(out, `slot-${n}.json`));
      }
      fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify(list));
      const views = path.join(SAVES, 'views.json');
      fs.writeFileSync(path.join(out, 'views.json'), fs.existsSync(views) ? fs.readFileSync(views) : JSON.stringify(Array(SLOTS).fill(null)));
      fs.rmSync(path.join(outDir, 'voxels', 'backup'), { recursive: true, force: true });
    },
  };
}

export default defineConfig({
  build: { target: 'es2022' }, // the app uses top-level await
  base: './', // relative paths, so the site works under https://<user>.github.io/<repo>/
  plugins: [worldApi(), staticSaves()],
  server: { watch: { ignored: ['**/saves/**', '**/public/voxels/**'] } },
});
