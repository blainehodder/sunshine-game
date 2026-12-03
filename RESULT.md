# Sunshine Village snowboard game — hosted build result

**Live URL: https://blainehodder.github.io/sunshine-game/**
Repo: https://github.com/blainehodder/sunshine-game (public, Pages from `main`, status "built")

## Fix pass — 2026-12-03 (commit da725d7): the blank-screen bug

**Symptom (user's iPhone + desktop Chromium):** page boots, status reads
"WebGPU · Rapier casts", HUD and touch buttons render, start card dismisses —
but the viewport stays solid sky blue and the HUD never leaves its initial
values. No error text anywhere.

**Root cause:** `js/main.js` was written against a Keeper API that
`js/scoring.js` never had. On the **first frame**, the HUD block ran
`keeper.bankedTotal.toLocaleString()` — `bankedTotal` is `undefined` (the
field is `keeper.total`) — throwing a TypeError **before** the HUD updates
and **before** `renderer.render()`. Because `requestAnimationFrame(frame)`
was the first line of `frame()`, the loop re-armed itself and re-threw
every frame, silently (page errors go to the console, which nobody sees on
a phone). The sim actually stepped invisibly behind the frozen HUD. The
Node drive test could not catch this: it never imports `main.js`, and it
wires the tracker correctly itself, so it passed 22/22 on a page that
could not run at all. Same wiring family, also fixed:

- HUD combo line used nonexistent `keeper.entries`, `keeper.settleTime`,
  `keeper.idleTime` → now `keeper.combo`, `Co.settle`, `keeper.idle`.
- `keeper.on = (type, d) => …` **assigned over** the Keeper's `on(fn)`
  method, so the feed listener never registered → proper `keeper.on(fn)`
  with the real single-event-object signature.
- `drainEvents` switched on `ev.t`, but the controller pushes `ev.type` —
  every controller event was silently dropped in the browser (tricks
  could never score). Fixed, with the tracker calls given their real
  signatures (`endAir(ev.spinDeg, {plainPop})`, `somersault(ev.kind,
  ev.turns)`, `beginAir()`, `endGrind()`).
- Grab pose read nonexistent `tracker.airGrabbed` → `tracker.grabbed`.
- **Fallback renderer was also broken:** `new THREE.WebGLRenderer()` —
  three r187's WebGPU build exports no standalone WebGLRenderer, so any
  device without WebGPU died at boot. Fallback is now `WebGPURenderer`
  with `forceWebGL: true`.

**Guards added (this failure class can no longer ship silently):**
- The frame loop is wrapped: a throw inside a frame is caught, logged,
  and written to the status line; the loop keeps running.
- `index.html` carries an independent stall watchdog (plain script, runs
  even if the module never loads): `window.onerror` /
  `unhandledrejection` are written to the status line; if fewer than 5
  frames render in the first 10 s, or the rider has not moved 6 s after
  drop-in, the status line says so and why.
- `window.__rider` test hook per PORT-FIDELITY §T (function returning
  `{t, state, grounded, pos, vel, heading, steering, leanDeg, airTime,
  landIn, combo{active,tally}, total, banks, drops, camera{pos, anchor,
  fov}}`), plus `window.__game.start()` and `window.__touchControls` —
  the verifier's browser drive test can now run against the live build.

**Verifier findings folded in:**
- **F9** — takeoff picker: the rider's own line (airCurve 0) now gets the
  spec's +150 head start, so a neutral pop no longer veers. Measured on
  flat ground: airCurve 0 installed, veer 0.0°, lateral 0.00 m (was
  17.0° / 1.0 m).
- **F17** — standstill recovery on gentle ground: low-speed drag taper
  0.3 → 0.12 (at-speed drag stack untouched), and a tap of JUMP below
  3 m/s is a skate-style push stroke (+2.6 m/s along the board, cap
  4.5) instead of a pop; a held charge still pops. Measured from rest on
  the village plateau: self-start 0.76 m/s after 3 s with no input (was
  0.22); one tap → 2.88 m/s and 2.7 m travelled in ~1.1 s.

**Verification (headless Chromium 158 + puppeteer, vendored CDN modules
byte-identical; the VM's browser cannot reach jsDelivr directly):**
- Reproduced the original failure first: pageerror
  `TypeError: Cannot read properties of undefined (reading
  'toLocaleString') at frame (main.js:594)` repeating every frame.
- After the fix, WebGPU path: zero game pageerrors, frames advance
  (200+ in 3 s), HUD live (speed/alt updating), rider travels ~88 m in
  10 s from spawn, `__rider()` returns live state, hold-ArrowLeft 1 s →
  heading +105° through the real input path. (This VM's SwiftShader
  WebGPU logs async `createBuffer`/`popErrorScope` complaints — a
  software-implementation limit, not seen on the user's iPhone, where
  WebGPU engaged cleanly.)
- WebGL2 fallback path (navigator.gpu hidden): boots clean, and a
  screenshot shows the actual scene — rider in red on his board, lodge
  building with shadow, lift towers/cables, corduroy snow. 1,185+
  distinct colours vs. the previous uniform blue.
- Watchdog self-test: an injected uncaught error appears on the status
  line within a second.
- Node: existing `test/drive.mjs` still 22/22 on both cast backends;
  targeted F9/F17 checks (scratch/fix-check.mjs) all pass.
- Deployment: pushed da725d7; live `index.html`, `js/main.js`,
  `js/controller.js` md5-match the local files, Pages status "built",
  and a byte-identical mirror of the live site was re-run in the browser
  harness successfully.

## Original build notes (pre-fix)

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
