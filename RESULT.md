# Sunshine Village snowboard game — hosted build result

**Live URL: https://blainehodder.github.io/sunshine-game/**
Repo: https://github.com/blainehodder/sunshine-game (public, Pages from `main`, status "built")

**Blog note (per the hosting authorization):** nothing was removed and the kill
authorization was not needed. The game coexists as a project site. Separately,
the Second Shift blog is currently NOT being served by GitHub at all: the
`blainehodder/second-shift` repo has `has_pages: false` (Pages not enabled on
that repo), so `blainehodder.github.io/second-shift/` returns 404. That state
predates this task — no action was taken on that repo. Re-enabling Pages on
`blainehodder/second-shift` (branch `main`, path `/`) restores the blog URL.

## What was built

- Real ES-module app (no artifact-shell limits): import map loads three
  **r187 WebGPU build** from jsDelivr (`three.webgpu.js`), `WebGPURenderer`
  with automatic **WebGL2 fallback**, Rapier via `@dimforge/rapier3d-compat`
  0.19.0 for shape casts only. The rider is a purely kinematic controller —
  a faithful port of the BFCM controller from `bfcm-code-mining.md` (fixed
  dt 1/50, 0.08 m substeps, 5-ray probe fan, landing prediction with
  advanced-landing selection, touchdown blending, no bail, their exact
  scoring table: settle 3.36 s, repeat decay 0.25/floor 0.25, spins
  [0,150,400,750,1200], grabs 200–300, slides 150+125/s, flip 750,
  butter 50+62.5/s after 0.72 s).
- Snowboard adaptation: no pushing (gravity + carving only); spawn on the
  village plateau (51.0786, −115.7822, 2,210 m) starts with a 6 m/s roll
  along the measured fall line so the rider always gets moving.
- Real terrain: one merged low-poly mesh from the Sunshine DEM compact grid
  (128×95, 9.1×12.2 km), piecewise-planar so the render mesh, the analytic
  sampler and the Rapier trimesh are the same surface. Procedural canvas
  texture + per-face colours (snow / groomed piste tint / rock by slope),
  toon gradient materials, ink outlines on buildings. Content: 51 OSM
  buildings (17 named, incl. Sunshine Mountain Lodge), 13 lifts with cables,
  towers and animated chairs, 7 signposted runs with difficulty ribbons,
  ~2,400 instanced trees, 3 kickers + 4 rails on Banff Avenue.
- Controls: keyboard (arrows/WASD steer, hold Space crouch → release pop,
  1–4 grabs, W/S flips in air, Shift butter, S brake, R respawn) and touch
  (hold left/right screen side or ◀ ▶ buttons to carve, JUMP hold/release,
  BUTTER, grab buttons while airborne). Controls legend on the start card.
  Site's own assets: 164 KB total.

## Verification

1. **Drive test (the steering evidence)** — `test/drive.mjs` in this repo
   runs the actual shipped `controller.js` + `scoring.js` + `terrain.js`
   headlessly in Node, through BOTH cast backends (Rapier trimesh — the
   exact backend the browser uses — and the analytic fallback), with the
   tracker wired from rider events exactly as `main.js` wires it.
   **22/22 checks pass, identical on both backends**, including:
   - Steer left held 1.0 s → heading rotated **+102°**; steer right →
     **−95°** (steering works on the controller path both input layers feed).
   - No input from spawn: travelled **43 m** in 6 s, speed 6.4 → 8.2 m/s
     (not stuck on the flat village plateau).
   - Pop flight 0.65 s, lands back to Riding with speed kept (8.4 → 10.5 m/s),
     combo banks exactly 200 (Indy) after the 3.36 s settle.
2. **Deployment** — every asset fetched from the live URL returns 200 with
   byte sizes identical to the tested local files (index 6,025 B, main.js
   29,240 B, controller.js 30,854 B, data files exact); the served index
   contains the three r187 + Rapier 0.19 import map. All JS modules pass
   `node --check`.
3. **Not verified here:** no headless browser exists on the VM, so no actual
   WebGL/WebGPU frame was rendered by me. The game logic is fully verified
   headlessly; the remaining browser-side risk is confined to three r187
   rendering calls in `main.js` (CDN module URLs all return 200). First
   human load should confirm the 3D scene renders; the page status line
   (bottom-left) reports which renderer/cast backend actually engaged, and
   both fallbacks are automatic.

## Substitutions vs the BFCM stack

- **Rapier trimesh instead of heightfield**: `ColliderDesc.heightfield()`
  panics (wasm `unreachable`) in the rapier3d-compat 0.17.3 and 0.19.0
  builds — reproduced in Node. The trimesh is built from the same compact
  grid, so casts match the terrain exactly. Rapier also needs one
  `world.step()` before raycasts return anything (handled).
- **Terrain sampling is piecewise-planar** (exact triangle faces) instead of
  bilinear, so renderer, sampler and physics can never disagree.
- **Landing prediction** samples the analytic heightfield instead of Rapier
  shape casts (same trajectory math, same 0.04 s steps / 3 s horizon).
- **Grind detection** is geometric (segment proximity + height band) instead
  of their shape-cast-onto-dynamic-bodies; no building colliders, no
  depenetration pass (their ground probe makes both unnecessary here).
- **Camera arm ×1.6** their values (2.95 m base etc.) — same structure,
  scaled for mountain speeds; FOV 66.67 and 28° elevation unchanged.
- **Post**: renderer MSAA; no separate SMAA/FXAA composer wired.
- Data notes: the NE-corner DEM void artefact (7 cells at exactly 1,400.0 m
  in the compact grid) was diffusion-filled at prep; the Banff Avenue OSM
  way used is the long gondola-corridor segment (top 2,058 m), so the park
  features sit on that descent below the village.
