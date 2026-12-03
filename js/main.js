// Sunshine Village snowboard prototype — hosted ES-module build.
// Renderer: three r187 WebGPU build (WebGL2 fallback). Physics casts:
// Rapier (trimesh + kicker cuboids) with an analytic fallback. The rider is
// the kinematic BFCM port in controller.js — never a physics body.
import * as THREE from 'three';
import { Terrain } from './terrain.js';
import { Rider, DT } from './controller.js';
import { Keeper, TrickTracker, Co } from './scoring.js';
import { createAnalyticCasts } from './casts-analytic.js';
import { V } from './vec.js';

const statusEl = document.getElementById('status');
const setStatus = (t) => { statusEl.textContent = t; };

const DIFF_COLOR = { easy: 0x2ecc71, intermediate: 0x2471a3, advanced: 0x1c1c1e, expert: 0x1c1c1e, freeride: 0xe67e22 };
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function makeRenderer() {
  // three r187's WebGPU build exports no standalone WebGLRenderer — the
  // WebGL2 fallback is the same WebGPURenderer class with forceWebGL.
  // (The original code's `new THREE.WebGLRenderer()` threw TypeError on
  // any device without WebGPU, killing the whole boot.)
  const { WebGPURenderer } = await import('three/webgpu');
  if (navigator.gpu) {
    try {
      const r = new WebGPURenderer({ antialias: true });
      await r.init();
      return { renderer: r, kind: 'WebGPU' };
    } catch (e) { console.warn('WebGPU init failed, falling back to WebGL2', e); }
  }
  const r = new WebGPURenderer({ antialias: true, forceWebGL: true });
  await r.init();
  return { renderer: r, kind: 'WebGL2' };
}

async function boot() {
  setStatus('loading terrain data…');
  const [heightsBuf, meta, maskBuf] = await Promise.all([
    fetch('./data/heights.bin').then((r) => r.arrayBuffer()),
    fetch('./data/world.json').then((r) => r.json()),
    fetch('./data/piste_mask.bin').then((r) => r.arrayBuffer()),
  ]);
  const heights = new Int16Array(heightsBuf);
  const mask = new Uint8Array(maskBuf);
  const terrain = new Terrain(heights, meta, meta.kickers);
  const maskAt = (x, z) => {
    const c = Math.max(0, Math.min(meta.cols - 1, Math.round(x / terrain.cellX)));
    const r = Math.max(0, Math.min(meta.rows - 1, Math.round(z / terrain.cellZ)));
    return mask[r * meta.cols + c];
  };

  setStatus('starting physics casts…');
  let casts, castsKind;
  try {
    const RAPIER = await import('@dimforge/rapier3d-compat');
    const { createRapierCasts } = await import('./casts-rapier.js');
    casts = await createRapierCasts(RAPIER, terrain);
    castsKind = 'Rapier casts';
  } catch (e) {
    console.warn('Rapier failed, using analytic casts', e);
    casts = createAnalyticCasts(terrain);
    castsKind = 'analytic casts (Rapier unavailable)';
  }

  const { renderer, kind: rendererKind } = await makeRenderer();
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  document.getElementById('app').appendChild(renderer.domElement);
  setStatus(`${rendererKind} · ${castsKind}`);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fc7ee);
  scene.fog = new THREE.Fog(0xcfe2f2, 900, 6800);
  const camera = new THREE.PerspectiveCamera(66.67, innerWidth / innerHeight, 0.1, 16000);

  const hemi = new THREE.HemisphereLight(0xcfe4ff, 0x8795a6, 0.95);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff2dd, 2.3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -110; sun.shadow.camera.right = 110;
  sun.shadow.camera.top = 110; sun.shadow.camera.bottom = -110;
  sun.shadow.camera.near = 10; sun.shadow.camera.far = 700;
  sun.shadow.bias = -0.0006;
  scene.add(sun); scene.add(sun.target);

  // ---- procedural texture (canvas stripes + grain, tiled by world UV) ----
  function makeGroundTexture() {
    const cv = document.createElement('canvas'); cv.width = cv.height = 256;
    const g = cv.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, 256, 256);
    for (let x = 0; x < 256; x += 4) { g.fillStyle = 'rgba(160,180,205,0.10)'; g.fillRect(x, 0, 1, 256); }
    const rnd = mulberry32(7);
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = `rgba(${120 + rnd() * 60 | 0},${140 + rnd() * 60 | 0},${170 + rnd() * 60 | 0},${0.05 + rnd() * 0.06})`;
      g.fillRect(rnd() * 256, rnd() * 256, 1.6, 1.6);
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }
  const gradientMap = new THREE.DataTexture(new Uint8Array([110, 165, 215, 255]), 4, 1, THREE.RedFormat);
  gradientMap.minFilter = gradientMap.magFilter = THREE.NearestFilter;
  gradientMap.needsUpdate = true;
  const toon = (opts) => new THREE.MeshToonMaterial({ gradientMap, ...opts });

  // ---- terrain: one merged low-poly mesh, per-face colours ----
  {
    const { rows, cols, cellX, cellZ } = terrain;
    const pos = [], col = [], uv = [];
    const snow = new THREE.Color(0xeef4fc), rock = new THREE.Color(0x6f6259), groomed = new THREE.Color(0xdcecfb);
    const tmp = new THREE.Color();
    const pushTri = (ax, az, bx, bz, cx, cz) => {
      const A = [ax, terrain.terrainHeight(ax, az), az], B = [bx, terrain.terrainHeight(bx, bz), bz], C = [cx, terrain.terrainHeight(cx, cz), cz];
      const mx = (ax + bx + cx) / 3, mz = (az + bz + cz) / 3;
      const n = terrain.terrainNormal(mx, mz);
      tmp.copy(snow);
      const rockiness = THREE.MathUtils.smoothstep(1 - n.y, 0.10, 0.30);
      tmp.lerp(rock, rockiness);
      if (maskAt(mx, mz) < 17) tmp.lerp(groomed, 0.55);
      for (const P of [A, B, C]) { pos.push(P[0], P[1], P[2]); col.push(tmp.r, tmp.g, tmp.b); uv.push(P[0] / 7, P[2] / 7); }
    };
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const x0 = c * cellX, x1 = (c + 1) * cellX, z0 = r * cellZ, z1 = (r + 1) * cellZ;
        pushTri(x0, z0, x0, z1, x1, z0);
        pushTri(x1, z0, x0, z1, x1, z1);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.computeVertexNormals(); // flat facets: non-indexed => face normals
    const mesh = new THREE.Mesh(geo, toon({ map: makeGroundTexture(), vertexColors: true }));
    mesh.receiveShadow = true;
    scene.add(mesh);
  }

  // ---- run ribbons + signs ----
  const ribbonMat = {};
  for (const run of meta.runs) {
    const color = DIFF_COLOR[run.difficulty] || 0x2471a3;
    if (!ribbonMat[run.difficulty]) ribbonMat[run.difficulty] = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.30, depthWrite: false });
    const pts = run.pts;
    const pos = [], idx = [];
    for (let i = 0; i < pts.length; i++) {
      const [x, z] = pts[i];
      const pPrev = pts[Math.max(0, i - 1)], pNext = pts[Math.min(pts.length - 1, i + 1)];
      let dx = pNext[0] - pPrev[0], dz = pNext[1] - pPrev[1];
      const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
      const px = -dz * 8, pz = dx * 8;
      for (const s of [-1, 1]) {
        const vx = x + px * s, vz = z + pz * s;
        pos.push(vx, terrain.groundHeight(vx, vz) + 0.45, vz);
      }
      if (i > 0) { const b = i * 2; idx.push(b - 2, b - 1, b, b - 1, b + 1, b); }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    const mesh = new THREE.Mesh(geo, ribbonMat[run.difficulty]);
    mesh.renderOrder = 1;
    scene.add(mesh);
    // sign at the top
    const [tx, tz] = run.top;
    const ty = terrain.terrainHeight(tx, tz);
    const sign = makeSign(run.name, run.difficulty);
    sign.position.set(tx, ty, tz);
    const p2 = pts[1] || pts[0];
    sign.lookAt(tx - (p2[0] - tx), ty + 1.6, tz - (p2[1] - tz));
    scene.add(sign);
  }
  function makeSign(name, difficulty) {
    const grp = new THREE.Group();
    const cv = document.createElement('canvas'); cv.width = 512; cv.height = 144;
    const g = cv.getContext('2d');
    g.fillStyle = '#f7f9fc'; g.fillRect(0, 0, 512, 144);
    g.strokeStyle = '#22303e'; g.lineWidth = 8; g.strokeRect(4, 4, 504, 136);
    g.fillStyle = '#' + (DIFF_COLOR[difficulty] || 0x2471a3).toString(16).padStart(6, '0');
    if (difficulty === 'easy') { g.beginPath(); g.arc(66, 72, 38, 0, 7); g.fill(); }
    else if (difficulty === 'intermediate') { g.fillRect(28, 34, 76, 76); }
    else { g.beginPath(); g.moveTo(66, 26); g.lineTo(112, 72); g.lineTo(66, 118); g.lineTo(20, 72); g.closePath(); g.fill(); }
    g.fillStyle = '#17304d'; g.font = 'bold 44px system-ui, sans-serif'; g.textBaseline = 'middle';
    g.fillText(name, 128, 74, 360);
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
    const board = new THREE.Mesh(new THREE.BoxGeometry(3.6, 1.05, 0.09),
      [toon({ color: 0x8a5a33 }), toon({ color: 0x8a5a33 }), toon({ color: 0x8a5a33 }), toon({ color: 0x8a5a33 }),
       new THREE.MeshBasicMaterial({ map: tex }), toon({ color: 0x8a5a33 })]);
    board.position.y = 2.5; board.castShadow = true;
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 2.2, 6), toon({ color: 0x6e4f30 }));
    post.position.y = 1.1;
    grp.add(post, board);
    return grp;
  }

  // ---- buildings (extruded OSM footprints as toon boxes + ink outline) ----
  {
    const outlineMat = new THREE.MeshBasicMaterial({ color: 0x14202e, side: THREE.BackSide });
    const mats = {
      lodge: toon({ color: 0x7a4a2b }), wood: toon({ color: 0x9c7248 }),
      grey: toon({ color: 0xb4bac2 }), roof: toon({ color: 0xf2f7ff }),
    };
    for (const b of meta.buildings) {
      const grp = new THREE.Group();
      const isLodge = b.name && b.name.includes('Lodge');
      const body = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.h, b.d), isLodge ? mats.lodge : (b.name ? mats.wood : mats.grey));
      body.position.y = b.h / 2;
      body.castShadow = body.receiveShadow = true;
      const outline = new THREE.Mesh(body.geometry, outlineMat);
      outline.scale.set(1.07, 1.05, 1.07); outline.position.y = b.h / 2;
      const roof = new THREE.Mesh(new THREE.BoxGeometry(b.w * 1.08, 0.5, b.d * 1.08), mats.roof);
      roof.position.y = b.h + 0.2; roof.castShadow = true;
      grp.add(outline, body, roof);
      grp.position.set(b.x, b.y - 0.4, b.z);
      scene.add(grp);
    }
  }

  // ---- lifts: cables, towers, moving chairs ----
  const lifts = [];
  {
    const cableMat = new THREE.LineBasicMaterial({ color: 0x22303e });
    const towerMat = toon({ color: 0x5a6672 });
    const chairMat = toon({ color: 0xc23b22 });
    for (const lift of meta.lifts) {
      const cablePts = [];
      for (let i = 0; i < lift.pts.length; i++) {
        const [x, z] = lift.pts[i];
        cablePts.push(new THREE.Vector3(x, terrain.terrainHeight(x, z) + 9, z));
        if (i > 0) {
          const [px, pz] = lift.pts[i - 1];
          const mx = (x + px) / 2, mz = (z + pz) / 2;
          const midY = Math.max((cablePts[i - 1].y + terrain.terrainHeight(x, z) + 9) / 2, terrain.terrainHeight(mx, mz) + 6.5);
          cablePts.splice(cablePts.length - 1, 0, new THREE.Vector3(mx, midY, mz));
        }
      }
      const cable = new THREE.Line(new THREE.BufferGeometry().setFromPoints(cablePts), cableMat);
      scene.add(cable);
      // cumulative lengths for chair animation
      const cum = [0];
      for (let i = 1; i < cablePts.length; i++) cum.push(cum[i - 1] + cablePts[i].distanceTo(cablePts[i - 1]));
      const total = cum[cum.length - 1];
      // towers every ~150 m
      for (let d = 40; d < total - 20; d += 150) {
        const p = sampleAlong(cablePts, cum, d);
        const gy = terrain.terrainHeight(p.x, p.z);
        const tower = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.45, Math.max(2, p.y - gy), 6), towerMat);
        tower.position.set(p.x, (p.y + gy) / 2, p.z);
        tower.castShadow = true;
        scene.add(tower);
      }
      const nChairs = Math.max(2, Math.floor(total / 260));
      const chairs = [];
      for (let i = 0; i < nChairs; i++) {
        const grp = new THREE.Group();
        const hanger = new THREE.Mesh(new THREE.BoxGeometry(0.09, 1.7, 0.09), towerMat);
        hanger.position.y = -0.85;
        const seat = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.1, 0.5), chairMat);
        seat.position.y = -1.75; seat.castShadow = true;
        const back = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.55, 0.08), chairMat);
        back.position.set(0, -1.45, -0.24);
        grp.add(hanger, seat, back);
        scene.add(grp);
        chairs.push({ grp, dist: (total / nChairs) * i, dir: 1 });
      }
      lifts.push({ cablePts, cum, total, chairs });
    }
  }
  function sampleAlong(pts, cum, d) {
    d = Math.max(0, Math.min(cum[cum.length - 1], d));
    let i = 1;
    while (cum[i] < d) i++;
    const t = (d - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]);
    return pts[i - 1].clone().lerp(pts[i], t);
  }

  // ---- trees (instanced) ----
  {
    const rnd = mulberry32(42);
    const trunkGeo = new THREE.CylinderGeometry(0.16, 0.26, 1.7, 5);
    const folGeo = new THREE.ConeGeometry(1.55, 4.6, 6);
    const N = 2400;
    const trunks = new THREE.InstancedMesh(trunkGeo, toon({ color: 0x5d4630 }), N);
    const fols = new THREE.InstancedMesh(folGeo, toon({ color: 0x2c5d3a }), N);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(), pv = new THREE.Vector3();
    let placed = 0, tries = 0;
    while (placed < N && tries++ < N * 30) {
      const x = rnd() * meta.sizeX, z = rnd() * meta.sizeZ;
      const y = terrain.terrainHeight(x, z);
      if (y > 2620 || maskAt(x, z) < 26) continue;
      if (terrain.terrainNormal(x, z).y < 0.84) continue;
      if (Math.hypot(x - meta.spawn.x, z - meta.spawn.z) < 55) continue;
      const sc = 0.85 + rnd() * 0.9;
      e.set(0, rnd() * Math.PI * 2, 0); q.setFromEuler(e); s.set(sc, sc, sc); pv.set(x, y + 0.8 * sc, z);
      m.compose(pv, q, s); trunks.setMatrixAt(placed, m);
      pv.y = y + (1.7 + 2.1) * sc; m.compose(pv, q, s); fols.setMatrixAt(placed, m);
      placed++;
    }
    trunks.count = fols.count = placed;
    fols.castShadow = true;
    scene.add(trunks, fols);
  }

  // ---- park: kickers + rails ----
  {
    const kickMat = toon({ color: 0xff7f2a });
    for (const k of meta.kickers) {
      const pts = [];
      const STEPS = 8;
      for (let i = 0; i <= STEPS; i++) {
        const u = -k.len / 2 + (k.len * i) / STEPS;
        const t = (u + k.len / 2) / k.len;
        const h = k.base + k.h * Math.pow(t, 1.4);
        pts.push([k.x + k.dx * u, h, k.z + k.dz * u, u]);
      }
      const pos = [], idx = [];
      for (let i = 0; i < pts.length; i++) {
        const [cx, cy, cz] = pts[i];
        const px = -k.dz, pz = k.dx;
        pos.push(cx + px * k.w / 2, cy, cz + pz * k.w / 2, cx - px * k.w / 2, cy, cz - pz * k.w / 2);
        pos.push(cx + px * k.w / 2, cy - 1.6, cz + pz * k.w / 2, cx - px * k.w / 2, cy - 1.6, cz - pz * k.w / 2);
        if (i > 0) {
          const b = i * 4;
          idx.push(b - 4, b - 3, b, b - 3, b + 1, b);         // top
          idx.push(b - 4, b, b - 2, b - 2, b, b + 2);         // left skirt
          idx.push(b - 3, b - 1, b + 1, b - 1, b + 3, b + 1); // right skirt
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setIndex(idx); geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, kickMat);
      mesh.castShadow = mesh.receiveShadow = true;
      scene.add(mesh);
    }
    const railMat = toon({ color: 0x9aa4ae });
    const legMat = toon({ color: 0x555f68 });
    for (const r of meta.rails) {
      const a = new THREE.Vector3(r.x0, r.y0, r.z0), b = new THREE.Vector3(r.x1, r.y1, r.z1);
      const len = a.distanceTo(b);
      const bar = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.07, len), railMat);
      bar.position.copy(a).lerp(b, 0.5);
      bar.lookAt(b.x, b.y, b.z);
      bar.castShadow = true;
      scene.add(bar);
      for (const t of [0.2, 0.8]) {
        const p = a.clone().lerp(b, t);
        const gy = terrain.terrainHeight(p.x, p.z);
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, Math.max(0.1, p.y - gy), 5), legMat);
        leg.position.set(p.x, (p.y + gy) / 2, p.z);
        scene.add(leg);
      }
    }
  }

  return { renderer, scene, camera, sun, terrain, casts, meta, maskAt, lifts };
}

// ---- rider presentation, input, camera, loop ----
function buildRiderMesh(THREE, toon) {
  const grp = new THREE.Group();
  const body = new THREE.Group();
  grp.add(body);
  const board = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.045, 1.58), toon({ color: 0x27313d }));
  board.position.y = 0.03; board.castShadow = true;
  const topsheet = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.012, 1.50), toon({ color: 0xe4572e }));
  topsheet.position.y = 0.058;
  body.add(board, topsheet);
  const bootGeo = new THREE.BoxGeometry(0.13, 0.11, 0.30);
  const bootMat = toon({ color: 0x1d1d22 });
  for (const s of [-1, 1]) {
    const boot = new THREE.Mesh(bootGeo, bootMat);
    boot.position.set(0, 0.11, s * 0.28); boot.rotation.y = s * 0.35;
    body.add(boot);
    const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.085, 0.42, 3, 8), toon({ color: 0x2e4a66 }));
    leg.position.set(0, 0.48, s * 0.24); leg.rotation.x = s * 0.22;
    body.add(leg);
  }
  const torsoG = new THREE.Group(); torsoG.position.y = 0.78;
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.5, 4, 10), toon({ color: 0xd23c2a }));
  torso.position.y = 0.32; torso.castShadow = true;
  torsoG.add(torso);
  for (const s of [-1, 1]) {
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.42, 3, 8), toon({ color: 0xb93324 }));
    arm.position.set(s * 0.30, 0.30, 0); arm.rotation.z = s * 0.5;
    torsoG.add(arm);
  }
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.135, 12, 10), toon({ color: 0xe8b48c }));
  head.position.y = 0.78;
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.15, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), toon({ color: 0xf2f4f6 }));
  helmet.position.y = 0.80;
  torsoG.add(head, helmet);
  body.add(torsoG);
  return { grp, body, torsoG };
}

const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));

async function main() {
  const ctx = await boot();
  const { renderer, scene, camera, sun, terrain, meta } = ctx;
  const gradientlessToon = (opts) => new THREE.MeshToonMaterial(opts);

  const keeper = new Keeper();
  const tracker = new TrickTracker(keeper);
  const rider = new Rider(terrain, ctx.casts, meta.rails);
  const fl = terrain.fallLine(meta.spawn.x, meta.spawn.z);
  const doSpawn = () => rider.spawn(meta.spawn.x, meta.spawn.z, { x: fl.x, y: 0, z: fl.z }, 6);
  doSpawn();

  const riderMesh = buildRiderMesh(THREE, gradientlessToon);
  scene.add(riderMesh.grp);

  const marker = new THREE.Mesh(new THREE.RingGeometry(0.75, 1.05, 24),
    new THREE.MeshBasicMaterial({ color: 0xffd23e, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }));
  marker.visible = false; marker.renderOrder = 2;
  scene.add(marker);

  // ---- feed / HUD ----
  const feedEl = document.getElementById('feed');
  const feed = [];
  const pushFeed = (text) => { feed.unshift({ text, t: performance.now() }); if (feed.length > 3) feed.pop(); };
  let banks = 0, drops = 0;
  keeper.on((e) => {
    if (e.type === 'bank') { banks++; pushFeed(`+${e.amount} banked — ${e.names.join(' + ')}`); }
    else if (e.type === 'drop') { drops++; pushFeed('combo dropped'); }
    else if (e.type === 'trick') pushFeed(`${e.entry.name} +${Math.round(e.entry.points)}`);
  });
  let landDip = 0;
  function drainEvents() {
    for (const ev of rider.events.splice(0)) {
      switch (ev.type) {
        case 'takeoff': tracker.beginAir(); break;
        case 'touchdown': landDip = 1; tracker.endAir(ev.spinDeg, { plainPop: ev.popped }); break;
        case 'somersault': tracker.somersault(ev.kind, ev.turns); break;
        case 'autoGrab': tracker.grab('Method'); break;
        case 'grindStart': tracker.beginGrind(ev.family); break;
        case 'grindEnd': tracker.endGrind(); break;
        case 'butterStart': tracker.beginButter(); break;
        case 'butterEnd': tracker.endButter(); break;
        case 'respawn': keeper.drop(); break;
      }
    }
  }

  // ---- input ----
  const keys = {};
  addEventListener('keydown', (e) => {
    if (['Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
    keys[e.code] = true;
    if (!e.repeat && rider.state === 'Airborne') {
      const grabs = { Digit1: 'Indy', Digit2: 'Melon', Digit3: 'Method', Digit4: 'Stalefish' };
      if (grabs[e.code]) tracker.grab(grabs[e.code]);
    }
    if (e.code === 'KeyR') { doSpawn(); keeper.drop(); pushFeed('back to the village'); }
  });
  addEventListener('keyup', (e) => { keys[e.code] = false; });

  const touch = { left: false, right: false, jump: false, butter: false };
  const hold = (el, set) => {
    if (!el) return;
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); el.classList.add('on'); set(true); });
    const off = () => { el.classList.remove('on'); set(false); };
    el.addEventListener('pointerup', off);
    el.addEventListener('pointercancel', off);
    el.addEventListener('pointerleave', off);
  };
  hold(document.getElementById('btnL'), (v) => { touch.left = v; });
  hold(document.getElementById('btnR'), (v) => { touch.right = v; });
  hold(document.getElementById('zoneL'), (v) => { touch.left = v; });
  hold(document.getElementById('zoneR'), (v) => { touch.right = v; });
  hold(document.getElementById('btnJump'), (v) => { touch.jump = v; });
  hold(document.getElementById('btnButter'), (v) => { touch.butter = v; });
  document.querySelectorAll('#grabRow .tbtn').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (rider.state === 'Airborne') tracker.grab(el.dataset.grab);
    });
  });
  document.getElementById('btnRespawn').addEventListener('click', () => { doSpawn(); keeper.drop(); pushFeed('back to the village'); });
  if (matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window) document.body.classList.add('touch');
  document.getElementById('dropIn').addEventListener('click', () => {
    document.getElementById('overlay').style.display = 'none';
  });
  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  // ---- camera state ----
  let camYaw = Math.atan2(fl.x, fl.z);
  let camArm = 4.7;
  let prevHeadingYaw = camYaw;

  const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3();
  const _m = new THREE.Matrix4(), _leanQ = new THREE.Quaternion();
  const Z_AXIS = new THREE.Vector3(0, 0, 1), Y_AXIS = new THREE.Vector3(0, 1, 0);
  const camPos = new THREE.Vector3(), sunOff = new THREE.Vector3(140, 210, 80);

  const scoreEl = document.getElementById('scoreTotal');
  const comboEl = document.getElementById('comboLine');
  const speedEl = document.getElementById('speedVal');
  const altEl = document.getElementById('altVal');
  const stateEl = document.getElementById('stateVal');
  const grabRow = document.getElementById('grabRow');

  let last = performance.now(), acc = 0, simT = 0;
  function frameBody(now) {
    const rdt = Math.min((now - last) / 1000, 0.1);
    last = now;

    // sample input (steer +1 = LEFT, per the controller convention)
    const steer = ((keys.ArrowLeft || keys.KeyA || touch.left) ? 1 : 0) + ((keys.ArrowRight || keys.KeyD || touch.right) ? -1 : 0);
    rider.input.steer = steer;
    rider.input.brake = !!(keys.ArrowDown || keys.KeyS);
    rider.input.butter = !!(keys.ShiftLeft || keys.ShiftRight || touch.butter);
    rider.input.flip = ((keys.KeyW || keys.ArrowUp) ? 1 : 0) + ((keys.KeyS || keys.ArrowDown) ? -1 : 0);
    rider.setCrouchHeld(!!(keys.Space || touch.jump));

    acc += rdt;
    let guard = 0;
    while (acc >= DT && guard++ < 12) {
      rider.step(DT);
      simT += DT;
      drainEvents();
      if (rider.state === 'Grinding') tracker.holdGrind(DT);
      if (rider.buttering) tracker.holdButter(DT);
      tracker.tick(DT, rider.state !== 'Riding' || rider.buttering);
      acc -= DT;
    }
    if (rider.pos.x < -50 || rider.pos.x > meta.sizeX + 50 || rider.pos.z < -50 || rider.pos.z > meta.sizeZ + 50 || rider.pos.y < 1200) {
      doSpawn(); keeper.drop(); pushFeed('back to the village');
    }

    // rider presentation
    landDip = Math.max(0, landDip - rdt / 0.22);
    const grabPose = rider.state === 'Airborne' && tracker.grabbed ? 0.55 : 0;
    const crouchVis = Math.min(1, Math.max(rider.bodyCrouch * 0.85, grabPose, landDip));
    riderMesh.body.position.y = -0.30 * crouchVis;
    riderMesh.torsoG.rotation.x = -0.5 * crouchVis;
    _z.set(-rider.heading.x, 0, -rider.heading.z);
    _x.crossVectors(rider.boardUp, _z);
    if (_x.lengthSq() < 1e-8) _x.set(1, 0, 0); else _x.normalize();
    _y.crossVectors(_z, _x);
    _m.makeBasis(_x, _y, _z);
    riderMesh.grp.quaternion.setFromRotationMatrix(_m);
    _leanQ.setFromAxisAngle(Z_AXIS, rider.leanAngle);
    riderMesh.grp.quaternion.multiply(_leanQ);
    riderMesh.grp.position.set(rider.pos.x, rider.pos.y + 0.04, rider.pos.z);

    // camera (their rig: arm 2.95 + speed growth, 28° elevation, FOV 66.67;
    // arm scaled ×1.6 for mountain speeds — structure unchanged)
    const headingYaw = Math.atan2(rider.heading.x, rider.heading.z);
    const dyaw = wrapPi(headingYaw - prevHeadingYaw);
    prevHeadingYaw = headingYaw;
    if (rider.state === 'Airborne') camYaw += dyaw * 0.5; // followSpin
    else camYaw += wrapPi(headingYaw - camYaw) * (1 - Math.exp(-3.4 * rdt));
    const speed = V.len(rider.vel);
    const armTarget = (rider.state === 'Grinding' ? 2.5 : rider.buttering ? 2.1 :
      2.95 + THREE.MathUtils.clamp(0.04 * (speed - 6), 0, 0.6)) * 1.6;
    camArm += (armTarget - camArm) * (1 - Math.exp(-4 * rdt));
    const el = THREE.MathUtils.degToRad(28), ce = Math.cos(el), se = Math.sin(el);
    camPos.set(
      rider.pos.x - Math.sin(camYaw) * camArm * ce,
      rider.pos.y + 0.4 + camArm * se,
      rider.pos.z - Math.cos(camYaw) * camArm * ce);
    const camMinY = terrain.groundHeight(camPos.x, camPos.z) + 0.55;
    if (camPos.y < camMinY) camPos.y = camMinY;
    camera.position.copy(camPos);
    camera.lookAt(rider.pos.x, rider.pos.y + 0.95, rider.pos.z);

    // sun follows the rider so shadows stay local
    sun.position.set(rider.pos.x + sunOff.x, rider.pos.y + sunOff.y, rider.pos.z + sunOff.z);
    sun.target.position.set(rider.pos.x, rider.pos.y, rider.pos.z);

    // landing marker from the prediction
    if (rider.state === 'Airborne' && rider.predicted) {
      marker.visible = true;
      marker.position.set(rider.predicted.point.x, rider.predicted.point.y + 0.3, rider.predicted.point.z);
      marker.quaternion.setFromUnitVectors(Z_AXIS, new THREE.Vector3(rider.predicted.normal.x, rider.predicted.normal.y, rider.predicted.normal.z));
    } else marker.visible = false;

    // chairs
    updateChairs(rdt);

    // HUD
    scoreEl.textContent = keeper.total.toLocaleString();
    if (keeper.active) {
      const names = keeper.combo.map((e) => e.name).join(' + ');
      comboEl.textContent = `Combo ${keeper.tally} — ${names} · banks in ${Math.max(0, Co.settle - keeper.idle).toFixed(1)}s`;
    } else comboEl.textContent = '';
    speedEl.textContent = Math.round(speed * 3.6);
    altEl.textContent = Math.round(rider.pos.y);
    stateEl.textContent = rider.state === 'Riding' && rider.buttering ? 'Butter' : rider.state;
    grabRow.classList.toggle('air', rider.state === 'Airborne');
    const nowMs = performance.now();
    feedEl.innerHTML = feed.filter((f) => nowMs - f.t < 4200).map((f) => `<div>${f.text}</div>`).join('');

    renderer.render(scene, camera);
    window.__framesRendered = (window.__framesRendered || 0) + 1;
  }

  // The loop wrapper: a throw inside a frame must surface on the status
  // line, never spin silently (the blank-screen bug was exactly that: a
  // HUD TypeError re-thrown every frame while RAF re-armed itself).
  let frameErrShown = false;
  function frame(now) {
    requestAnimationFrame(frame);
    try { frameBody(now); } catch (err) {
      console.error(err);
      if (!frameErrShown) { frameErrShown = true; setStatus('⚠ ' + err.message); }
    }
  }

  // ---- test hooks (PORT-FIDELITY §T): read-only snapshots for the
  // verifier's browser drive test; the game never reads them back. ----
  window.__rider = () => ({
    t: simT,
    state: rider.state,
    grounded: rider.state === 'Riding',
    pos: { x: rider.pos.x, y: rider.pos.y, z: rider.pos.z },
    vel: { x: rider.vel.x, y: rider.vel.y, z: rider.vel.z },
    heading: { x: rider.heading.x, y: rider.heading.y, z: rider.heading.z },
    steering: rider.steering,
    leanDeg: rider.leanAngle / (Math.PI / 180),
    airTime: rider.airTime,
    landIn: rider.state === 'Airborne' && rider.predicted ? Math.max(0, rider.predicted.time) : Infinity,
    combo: { active: keeper.active, tally: keeper.tally },
    total: keeper.total,
    banks, drops,
    camera: {
      pos: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      anchor: { x: rider.pos.x, y: rider.pos.y + 0.95, z: rider.pos.z },
      fov: camera.fov,
    },
  });
  window.__game = { start: () => { document.getElementById('overlay').style.display = 'none'; } };
  {
    const centre = (el) => {
      if (!el) return { x: 0, y: 0 };
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    };
    window.__touchControls = {
      left: centre(document.getElementById('btnL')),
      right: centre(document.getElementById('btnR')),
      jump: centre(document.getElementById('btnJump')),
    };
  }

  // chairs animate along the lift cables built in boot()
  function updateChairs(rdt) {
    for (const lift of ctx.lifts || []) {
      for (const ch of lift.chairs) {
        ch.dist += ch.dir * 2.4 * rdt;
        if (ch.dist > lift.total - 2) { ch.dist = lift.total - 2; ch.dir = -1; }
        if (ch.dist < 2) { ch.dist = 2; ch.dir = 1; }
        const p = sampleAlongPub(lift, ch.dist);
        ch.grp.position.copy(p);
        const ahead = sampleAlongPub(lift, ch.dist + ch.dir * 3);
        ch.grp.lookAt(ahead.x, p.y, ahead.z);
      }
    }
  }
  function sampleAlongPub(lift, d) {
    const { cablePts, cum } = lift;
    d = Math.max(0, Math.min(cum[cum.length - 1], d));
    let i = 1;
    while (cum[i] < d) i++;
    const t = (d - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]);
    return cablePts[i - 1].clone().lerp(cablePts[i], t);
  }

  requestAnimationFrame(frame);
}

main().catch((err) => {
  console.error(err);
  setStatus('Error: ' + err.message);
});
