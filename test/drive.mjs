// Headless drive test: runs the REAL controller + scoring + terrain data
// through both cast backends (analytic and Rapier trimesh — the same code
// path the browser uses) and asserts the behaviours the build must have:
//   1. rider spawns at the village and gets moving with no input
//   2. steering input turns the rider left and right (the artifact bug)
//   3. hold-crouch / release pops, flight lands with speed kept, no bail
//   4. grab in the air banks points after the 3.36 s settle
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data');
const meta = JSON.parse(readFileSync(join(dataDir, 'world.json'), 'utf8'));
const heightsBuf = readFileSync(join(dataDir, 'heights.bin'));
const heights = new Int16Array(heightsBuf.buffer, heightsBuf.byteOffset, meta.rows * meta.cols);

const { Terrain } = await import('../js/terrain.js');
const { Rider, DT } = await import('../js/controller.js');
const { Keeper, TrickTracker } = await import('../js/scoring.js');
const { createAnalyticCasts } = await import('../js/casts-analytic.js');
const { createRapierCasts } = await import('../js/casts-rapier.js');
const { V } = await import('../js/vec.js');

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failures++;
}
const yawOf = (h) => Math.atan2(h.x, h.z);
function yawDelta(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

async function runSuite(label, casts) {
  console.log(`\n=== backend: ${label} ===`);
  const terrain = new Terrain(heights, meta, meta.kickers);
  const rails = meta.rails;
  const keeper = new Keeper();
  const tracker = new TrickTracker(keeper);
  const bankEvents = [];
  keeper.on((e) => { if (e.type === 'bank') bankEvents.push(e); });
  const rider = new Rider(terrain, casts, rails);

  // wire controller events into the tracker, like main.js does
  function drain() {
    for (const ev of rider.events.splice(0)) {
      if (ev.type === 'takeoff') tracker.beginAir();
      else if (ev.type === 'touchdown') tracker.endAir(ev.spinDeg, { plainPop: ev.popped });
      else if (ev.type === 'somersault') tracker.somersault(ev.kind, ev.turns);
      else if (ev.type === 'autoGrab') tracker.grab('Method');
      else if (ev.type === 'grindStart') tracker.beginGrind(ev.family);
      else if (ev.type === 'grindEnd') tracker.endGrind();
      else if (ev.type === 'butterStart') tracker.beginButter();
      else if (ev.type === 'butterEnd') tracker.endButter();
      else if (ev.type === 'respawn') keeper.drop();
    }
  }
  function steps(n, input = {}) {
    rider.input = { steer: 0, brake: false, butter: false, flip: 0, ...input };
    for (let i = 0; i < n; i++) {
      rider.step(DT);
      drain();
      if (rider.state === 'Grinding') tracker.holdGrind(DT);
      if (rider.buttering) tracker.holdButter(DT);
      tracker.tick(DT, rider.state !== 'Riding' || rider.buttering);
    }
  }

  // --- spawn at the village, fall-line heading, gentle initial roll ---
  const fl = terrain.fallLine(meta.spawn.x, meta.spawn.z);
  rider.spawn(meta.spawn.x, meta.spawn.z, { x: fl.x, y: 0, z: fl.z }, 6);
  drain();
  const startPos = { ...rider.pos };
  const probe = rider.probeGround(rider.pos, rider.boardUp);
  check('probe finds ground at spawn', probe.found && probe.normal.y > 0.8, `normal.y=${probe.found ? probe.normal.y.toFixed(2) : 'n/a'}`);

  steps(50); // 1 s
  const speed1 = V.len(rider.vel);
  steps(250); // +5 s
  const speed6 = V.len(rider.vel);
  const travelled = Math.hypot(rider.pos.x - startPos.x, rider.pos.z - startPos.z);
  check('no-input: rider is moving after 6 s', travelled > 40, `travelled ${travelled.toFixed(0)} m, speed ${speed1.toFixed(1)} -> ${speed6.toFixed(1)} m/s, state ${rider.state}`);
  check('no-input: rider did not get slower', speed6 >= speed1 - 0.5, `${speed1.toFixed(1)} -> ${speed6.toFixed(1)} m/s`);

  // --- steering (needs speed; ride until >= 8 m/s, max 12 s) ---
  let guard = 0;
  while (V.len(rider.vel) < 8 && guard++ < 600) steps(10);
  check('reached carving speed', V.len(rider.vel) >= 8, `${V.len(rider.vel).toFixed(1)} m/s`);
  // accumulate unwrapped yaw step by step (full-lock carves exceed 180 deg)
  function steerPhase(steer, seconds) {
    let total = 0, prev = yawOf(rider.heading);
    const n = Math.round(seconds / DT);
    for (let i = 0; i < n; i++) {
      steps(1, { steer });
      const y = yawOf(rider.heading);
      total += yawDelta(y, prev);
      prev = y;
    }
    return total / (Math.PI / 180);
  }
  const dLeft = steerPhase(1, 1.0); // hold LEFT (steer +1 = carve left in this frame)
  check('steer left turns the rider left', dLeft > 25, `heading rotated ${dLeft.toFixed(0)} deg in 1.0 s`);
  const dRight = steerPhase(-1, 1.0); // hold RIGHT
  check('steer right turns the rider right', dRight < -25, `heading rotated ${dRight.toFixed(0)} deg in 1.0 s`);
  check('lean follows the carve', Math.abs(rider.leanAngle) > 0.05, `lean ${(rider.leanAngle / (Math.PI / 180)).toFixed(0)} deg`);

  // --- jump: hold crouch 0.5 s, release to pop ---
  guard = 0;
  while (V.len(rider.vel) < 6 && guard++ < 600) steps(10);
  const prePopSpeed = V.len(rider.vel);
  rider.setCrouchHeld(true);
  steps(25, {}); // 0.5 s charge (setCrouchHeld state persists across steps)
  rider.setCrouchHeld(false); // release -> queuePop
  let sawAir = false, maxAir = 0;
  for (let i = 0; i < 200 && !(sawAir && rider.state === 'Riding'); i++) {
    steps(1);
    if (rider.state === 'Airborne') { sawAir = true; maxAir = Math.max(maxAir, rider.airTime); if (rider.airTime > 0.15 && !tracker.grabbed) tracker.grab('Indy'); }
  }
  check('pop produces a real flight', sawAir && maxAir > 0.35, `max air time ${maxAir.toFixed(2)} s`);
  check('flight lands back to Riding (no bail)', rider.state === 'Riding', `state ${rider.state}`);
  const postSpeed = V.len(rider.vel);
  check('landing keeps speed', postSpeed > prePopSpeed * 0.4, `${prePopSpeed.toFixed(1)} -> ${postSpeed.toFixed(1)} m/s`);

  // --- settle banks the combo (Indy = 200) ---
  steps(220); // 4.4 s of plain riding > 3.36 s settle
  check('combo banks after settle', bankEvents.length >= 1 && keeper.total >= 200, `banked total ${keeper.total}, banks ${bankEvents.length}`);
  return { travelled, speed6 };
}

const analytic = createAnalyticCasts(new Terrain(heights, meta, meta.kickers));
await runSuite('analytic', analytic);

const RAPIER = await import('/tmp/rapier-test2/node_modules/@dimforge/rapier3d-compat/rapier.mjs');
const rapier = await createRapierCasts(RAPIER, new Terrain(heights, meta, meta.kickers));
await runSuite('rapier', rapier);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
