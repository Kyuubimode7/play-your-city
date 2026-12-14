# Play Your City

A voxel world for the web, built from a Rhino model (`gameworld.3dm`). It runs a rain/runoff simulation (D8-style, time-stepped) and has Minecraft-style editing. Stack: Vite + Three.js, plain JS (no framework, no TypeScript).

## Commands
- `npm run dev`: dev server on :5173 (`.claude/launch.json` → `voxel-viewer`). **Saving and "Set as default" only work through it** (API in `vite.config.js`). Restart it after editing `vite.config.js`.
- `npm run voxelize`: `assets/gameworld.glb` + `assets/zones.json` → `public/voxels/`. **This overwrites any baked default world.**
- Context re-export (visual-only surroundings): run `scripts/export_context.py` the same way. It writes `public/context/context.glb`; reload the page.
- Rhino re-export: run `scripts/export_rhino.py` in the Rhino 8 ScriptEditor with `gameworld.3dm` open, then `npm run voxelize`. It uses Default meshing on purpose; "Minimal" left holes in big trimmed faces.

## Publishing (GitHub Pages)
- `npm run build` → `dist/`: the game only (no lab), **load-only** (`STATIC = import.meta.env.PROD` in `main.js`/`saves.js`: slots and camera views have Load/Go but no Save, no "Set as default"). The build copies `saves/slot-*.json` + `views.json` into `dist/saves/` with an `index.json` (plugin `staticSaves` in `vite.config.js`) and drops `voxels/backup`. To publish new saves/views: save them in dev, then push.
- Asset fetches use `import.meta.env.BASE_URL` (`base: './'`), so the site works under `/<repo>/`. `build.target` is es2022 (top-level await).
- `.github/workflows/pages.yml` builds and deploys on every push to `main` (repo Settings → Pages → Source: GitHub Actions). `.gitignore` leaves out the Rhino files (over GitHub's 100 MB limit), `dist`, `node_modules` and the default-world backups.
- Test the built site like Pages: launch config `pages-preview` (http://localhost:4173/play-your-city/, run `npm run build` first).

## Pipeline and data
- **Rhino model**
  - Material layers: `77. GAME WORLD::MATERIALS::{1. SOIL, 2. GRASS, 3. WATER, 4. CONCRETE, 5. BLD. CONC.(+COMPOUND WALLS)}`.
  - Units are metres. Voxels are 1 m.
  - The "crvs" curves are only for display splitting; ignore them.
- **Two grids**
  - `main`: aligned with the world axes.
  - `rotated`: −14.143°, origin at a block corner (2269.841, 283.934).
  - The boundary is the closed curve named `THISCURVE`, stored in `zones.json`.
  - Each grid owns the cells whose centre is on its side (mask value 1). Cells within 0.75 m of the curve are kept by both as an overlap strip (mask value 2), drawn only and clipped exactly at the curve in the shader (`src/clip.js`).
- **Material ids**

  | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
  |---|---|---|---|---|---|---|---|
  | air | soil | grass | recharge well (the "WATER" layer) | concrete | building concrete | walls | bedrock |

  Building concrete (5) and bedrock (7) are locked: they can't be broken or placed.
- **Files in `public/voxels/`**
  - `{grid}.bin`: Uint8, index = `i + nx*(j + ny*k)`, k up.
  - `{grid}.mask.bin`: 1 byte per column.
  - `meta.json`: grid sizes, origins, rotation, boundary, `zMin`, `defaultVersion`.
- **Coordinates**
  - Rhino-relative = Rhino minus `offsetRhino` (1998, 131, −1).
  - Three.js: X = x, Y = z (up), Z = −y.
  - Each grid is a `group/inner` pair, so voxel (i, j, k) spans local x∈[i, i+1], y∈[k, k+1], z∈[−j−1, −j].

## Source map (`src/`)
- `main.js`: wiring for everything: scene, chunk meshing and remeshing (`flushRemesh` batches edits), UI, editing rules (`canEdit`, modes `place` / `replace` / break), undo/redo (one entry per click; Ctrl+Z, Ctrl+Y and the bottom-left buttons for touch), save slots UI.
- `mesher.js`: face-culled, greedy-merged 32³ chunk meshes with per-vertex ambient occlusion (`AO_LEVELS`). Only faces of the same material with uniform AO merge; uneven-AO faces stay 1×1 so AO looks unchanged (~70% fewer voxel triangles).
- `sim.js`: the column graph and the simulation.
  - **Graph:** every owned column of both grids is a node. Inside a grid, a node links to its 8 neighbours. Across the seam, it links to other-grid columns within 1.6 m, at real distance.
  - **Each step:** rain × runoff coefficient (`RUNOFF`); flow to the steepest-descent neighbour on ground + water; outlets at the world edge.
  - **Soil/grass absorb (`SOAK`, `PERCOLATION`):** all rain lands on them; standing water soaks in at 30/45 mm/h into a 100/120 mm moisture store, which drains deeper at 15/20 mm/h (a full store keeps absorbing at that rate). `sim.wetness(k)` is 0..1 and is drawn as a dark overlay (`createWetMesh` in `waterMesh.js`).
  - **Evaporation:** `sim.evaporation` (mm/h, default 0.3) removes standing water only while it isn't raining; counted in `stats.evaporated`.
  - **Recharge wells:** an open pit. Each block stores 2 m³ and recharges 1.5 m³/h.
  - **Mass balance must close:** rain = surface + drained + soaked in + recharged + evaporated + held in wells.
- `waterMesh.js`: water quads per grid. Overlap-strip columns copy the level of the nearest simulated column.
- `editor.js`: voxel DDA raycast per grid (nearest hit wins), hover outline and preview. Brushes were removed from the UI (single voxel; `BRUSHES[0]`); use the Select tool for areas.
  - Pickaxe: left click breaks.
  - Block, left click: swaps the material. On a locked block it adds on top; on the same material it does nothing.
  - Right click: adds on top of the column.
  - Select tool (first hotbar slot): left-drag over the world draws a rectangle of columns in the grid where the drag started (orbit is paused during the drag). Clicking inside the selection with another tool works on every column's top block (pickaxe breaks, block swaps, right click adds a layer), as one undo step. Esc clears it.
- `saves.js` + `vite.config.js`
  - Slots 1–5 are `saves/slot-N.json` and hold only a **diff** against the default world, with `defaultVersion`.
  - "Set as default" overwrites `public/voxels/*.bin` and backs up the old ones to `public/voxels/backup/<version>/`.
- `rainFx.js`: voxel raindrops, which scale with camera distance, plus synthesized Web Audio rain.
- `context.js`: visual-only surroundings. `public/context/satellite.jpg` + `satellite.json` (the Rhino `satellite` surface, layer `999999. google img`; the image maps over the untrimmed surface, and only the trimmed part is shown). `public/context/context.glb` holds every `99. real model` object that overlaps the satellite outline. The viewer cuts them at that edge (clipping planes), draws them flat grey with no outlines, and skips ones whose centre is on the voxel world. Terrain (`02. Terrain`) is not drawn: the satellite is draped over one 2 m height grid built from that terrain plus the voxel ground (ignoring buildings/walls via `gameGround` in `main.js`), smoothed, and kept 0.15 m under the voxels. The drape is built once at load, so it doesn't follow edits. The editor and the simulation never see them.
- `environment.js`: visual-only, pixel-art sky dome: a pixel sun and blocky 3-tone clouds. Clear with the sun when it isn't raining; clouds and grey grow with rain intensity (`setOvercast`, driven from the render loop in `main.js`). Plus a large ground disc that fades into the horizon colour. The sun is only drawn in the sky: no sun lighting or cast shadows.
- `lab.html` + `src/lab.js` + `src/labPlates.js`: a separate demo page (`/lab.html`) for screen recordings: four procedural plates (contoured surface, water channel, broken concrete, deconcretization), orthographic axonometric camera, the real sim with an Evaporation slider (exaggerated, default 40 mm/h), darker water drawn from 0.5 mm and smoothed against flicker, labels off by default, a dark silhouette outline (depth pass of the voxels on layer 1, toggle in the panel), 3D labels, and a Record button: the video is cropped to the plates + rain slider (copied each frame into a 2D canvas), saved as a standard (non-fragmented) H.264 MP4 written by `src/mp4Writer.js` (WebCodecs `VideoEncoder` + a minimal MP4 muxer), because MediaRecorder's fragmented MP4 can't be inserted in PowerPoint. Recording is frame-locked: 30 fps video, the loop advances 1/30 s per frame and waits while the encoder is busy. MediaRecorder is only a fallback (and the unused `transparentRec` WebM path; WebM isn't usable for the user). The rain slider (0–40 mm/h) is drawn into the canvas under the plates (a HUD pass in `lab.js`, dragged with the mouse), so it appears in recordings. The rest of the UI is a game-style footer (plate buttons left; Record and a gear dropdown with speed, evaporation, reset and Labels/Outline/Raindrops toggles right). Keys 0–4 frame plates, R records, H hides the footer.
- `ask.js`: in-page confirm dialog. **Never use `window.confirm`/`alert`/`prompt`**: the built-in browser pane cancels them automatically.

## User preferences (decided)
- No sun lighting or cast shadows (a pixel-art sun drawn in the sky is fine). Depth comes from ambient occlusion only.
- Minecraft-style chrome (`index.html` CSS: `.mcbar` plain dark bars, `.mcbtn` stone buttons, `.mcpanel` inventory panels, `.mcslider`). Header: title top left; top right: plan-view toggle (P key: a true `OrthographicCamera`, top-down, north up, left-drag pans, wheel zooms; `controls.object` is always the active camera and the editor/rain use it; no sky drawn in plan), **Views** dropdown (5 saved camera views in `saves/views.json` via `/api/views`; each stores position, target and plan on/off), **Saves** dropdown (slots, set default, reset world). Footer: undo/redo left, hotbar centre (icons only, no labels), rain slider right (starts at 50 mm/h; 0 = no rain; the sim always runs) with a gear dropdown holding sim speed, reset water, sound, Sky on/off (remembered in localStorage; off = plain horizon-coloured background, no sky rendering) and stats. No other panels.
- Saves are world-only (no water state), in fixed slots, stored in the project folder.
- Before scanning anything outside this project folder, ask first.

## Phone mode
- Detected in `main.js` (`PHONE`): touch-only screens (`(hover: none) and (pointer: coarse)` or `userAgentData.mobile`). Force with `?phone=1` / `?phone=0`.
- Fullscreen view (header button, F key; all devices): `body.fs` hides every bar and panel and shows only a ✕ (`#fsExit`, top right) to leave; it also asks for real browser fullscreen where supported (not iPhone Safari). Esc or leaving browser fullscreen exits it.
- View only: the editor is disabled and `body.phone` hides the hotbar, undo/redo and the Saves dropdown (title, plan view, Views, rain slider and settings stay). Pixel ratio capped at 1.5 (2 on desktop), no antialiasing, sim speed starts at 3×.
- Keep per-pixel shader work cheap (the sky once made the app lag): sky/ground noise is a precomputed 256² texture, one read per pixel, and the sky is rendered at 1/4 resolution into a render target used as `scene.background` (`env.renderSky` before each frame). The satellite is scaled down to 4096 px at load (phone texture limit).

## Gotchas
- After changing the voxel data structures, check that `worldChanged()` still refreshes everything: chunks, sim columns, overlap-strip ground heights, undo/redo history, water.
- Edits near the seam are copied into the other grid's overlap-strip cell (`applyCell`). Keep that when changing edit logic.
- About 40 seam columns still have no link across the seam, because their missing neighbour is diagonal and just over 1.6 m away.
- The simulation's time step is 2 s per step, moving at most one column per step: good for runoff patterns, not exact flow speeds.
