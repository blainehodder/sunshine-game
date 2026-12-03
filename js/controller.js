// Faithful port of BFCM 2026's custom kinematic rider controller (class dKe)
// from the mined implementation spec (bfcm-code-mining.md §1, §2, §6),
// adapted to snowboarding per the spec's translation notes:
//   - no push stroke (gravity + carving only; crouch-gain kept as the tuck)
//   - no casper / darkslide / wall machinery (no snowboard analogue)
//   - manual -> butter, truck grind -> 50-50, slide -> Boardslide
// Everything else follows the spec's math, order of operations and
// constants: fixed dt 1/50, substeps every 0.08 m travelled, 5-ray probe
// fan, slope-gravity split with grip limit, ^1.5 steering applied twice,
// bicycle steer with radius growing as v^2, drag stack, no bail anywhere.
import { V, UP, clamp, clamp01, sstep, sstep01, DEG } from './vec.js';

export const DT = 1 / 50;
const GROUND_GRAV = 13.734;          // 9.81 * 1.4
const AIR_GRAV = 21.58;              // ground * 11/7
const GRAV_VEC = { x: 0, y: -GROUND_GRAV, z: 0 };
const AIR_GRAV_VEC = { x: 0, y: -AIR_GRAV, z: 0 };
const SPEED_CAP = 22;
const PROBE_UP = 0.35, PROBE_LEN = 0.65, GROUNDED_DIST = 0.15;
const CORNERS = [[-0.12, -0.25], [0.12, -0.25], [-0.12, 0.25], [0.12, 0.25]]; // (right, fwd)

export class Rider {
  constructor(terrain, casts, rails = []) {
    this.terrain = terrain;
    this.casts = casts;
    this.rails = rails;
    this.events = [];
    // pose / motion state
    this.pos = V.make();               // FootPosition
    this.vel = V.make();
    this.heading = V.make(0, 0, -1);
    this.boardUp = V.clone(UP);
    this.surfaceNormal = V.clone(UP);
    this.contactNormal = V.clone(UP);
    this.easedContactNormal = V.clone(UP);
    this.state = 'Riding';             // Riding | Airborne | Grinding
    this.rollingDirection = 1;
    // input
    this.input = { steer: 0, brake: false, butter: false, flip: 0 };
    this.steering = 0;                 // smoothed, shaped
    this.crouchHeld = false;
    this.crouchHeldDuration = 0;
    this.bodyCrouch = 0;
    this.airPressIgnored = false;
    // jump bookkeeping
    this.jumpRequestTime = 0;
    this.popHeldTime = 0;
    this.jumpGraceAvailable = false;
    this.wasPopped = false;
    // contact state
    this.convexity = 0;
    this.contactAcceleration = GROUND_GRAV;
    this.crossSlopeMag = 0;
    this.landingContactTime = 1;       // grip fully in until first landing
    this.landingSnapLeft = 0;
    this.sinceInput = 99;
    this.steerHeldTime = 0;
    this.steerSign = 0;
    this.carveYawRate = 0;
    this.leanAngle = 0;
    this.prevYaw = 0;
    // air state
    this.airTime = 0;
    this.spinRate = 0;                 // deg/s
    this.spin = 0;                     // accumulated degrees this air
    this.carriedSpinSign = 0;
    this.flipInput = 0;
    this.totalFlip = 0;                // accumulated pitch degrees this air
    this.flipTurnsScored = 0;
    this.airUp = V.clone(UP);
    this.airCurve = 0;                 // deg/s yaw applied to velocity
    this.predicted = null;             // { point, normal, time }
    this.predictionTimer = 0;
    this.autoGrabDone = false;
    this.takeoffPos = V.make();
    this.takeoffSpeed = 0;
    // grind state
    this.grindRail = null;
    this.grindT = 0;
    this.grindFamily = null;
    this.sinceGrind = 99;
    this.grindCooldown = 0;
    // butter state
    this.buttering = false;
    this.butterTime = 0;
    this.lastLandingImpact = 0;
  }

  // ---- spawning ------------------------------------------------------------
  spawn(x, z, headingVec, initialSpeed = 0) {
    const s = this.terrain.sample(x, z);
    this.pos = { x, y: s.height, z };
    this.surfaceNormal = V.clone(s.normal);
    this.contactNormal = V.clone(s.normal);
    this.easedContactNormal = V.clone(s.normal);
    this.boardUp = V.clone(s.normal);
    this.heading = V.norm(V.projectOnPlane(headingVec, s.normal));
    this.vel = V.mul(this.heading, initialSpeed);
    this.state = 'Riding';
    this.prevYaw = Math.atan2(this.heading.x, this.heading.z);
    this.events.push({ type: 'respawn' });
  }

  // ---- input ---------------------------------------------------------------
  readSteering() {
    const e = clamp(this.input.steer, -1, 1);
    return Math.sign(e) * Math.abs(e) ** 1.5;
  }
  // Mirrors fJ/dKe setCrouchHeld: release queues the pop with the held time;
  // a press that starts in the air after 0.25 s is diverted (late-flip in
  // theirs; ignored here).
  setCrouchHeld(held) {
    if (held && !this.crouchHeld && this.state === 'Airborne' && this.airTime > 0.25) this.airPressIgnored = true;
    const eff = held && !this.airPressIgnored;
    if (!held) this.airPressIgnored = false;
    if (this.crouchHeld && !eff) this.queuePop(this.crouchHeldDuration);
    this.crouchHeld = eff;
  }
  requestJump() { this.jumpRequestTime = 0.3; this.popHeldTime = 0; }
  queuePop(heldTime) { this.requestJump(); this.popHeldTime = heldTime; }
  consumeJumpRequest() {
    if (this.jumpRequestTime > 0) { this.jumpRequestTime = 0; return true; }
    return false;
  }

  // ---- ground probing (their probeGround / castProbe, §1.3a) --------------
  castProbe(origin, up) {
    const hit = this.casts.ray(origin, V.mul(up, -1), PROBE_LEN);
    if (!hit || V.dot(hit.normal, up) < 0.5) return null;
    return hit;
  }
  probeGround(pos, up) {
    const fwdRaw = V.projectOnPlane(this.heading, up);
    const fwd = V.len(fwdRaw) < 1e-6 ? { x: 0, y: 0, z: -1 } : V.norm(fwdRaw);
    const right = V.cross(up, fwd);
    const centre = this.castProbe(V.add(pos, V.mul(up, PROBE_UP)), up);
    if (!centre) return { found: false, normal: V.clone(up), distance: 0, point: null };
    let sx = centre.normal.x * 2, sy = centre.normal.y * 2, sz = centre.normal.z * 2;
    for (const [ro, fo] of CORNERS) {
      const o = V.add(V.add(V.add(pos, V.mul(right, ro)), V.mul(fwd, fo)), V.mul(up, PROBE_UP));
      const hit = this.castProbe(o, up);
      if (hit) { sx += hit.normal.x; sy += hit.normal.y; sz += hit.normal.z; }
    }
    const normal = V.norm({ x: sx, y: sy, z: sz });
    const distance = V.dot(V.sub(pos, centre.point), normal);
    return { found: true, normal, distance, point: centre.point };
  }

  // ---- contact estimation (§1.3b side effects of staysOnGround) ------------
  updateContact(probe, dt) {
    const r = V.projectOnPlane(this.vel, this.surfaceNormal);
    const i = V.len(r);
    let a = 0;
    if (i >= 0.1) {
      const dirv = V.div(r, i);
      a = V.dot(V.sub(probe.normal, this.contactNormal), dirv) / Math.max(i * dt, 0.005);
    }
    this.convexity = V.lerp(this.convexity, a, 1 - Math.exp(-dt / 0.04));
    this.contactAcceleration = -V.dot(GRAV_VEC, probe.normal) - i * i * this.convexity;
    this.contactNormal = V.clone(probe.normal);
  }
  staysOnGround(probe, dt) {
    if (!probe.found || probe.distance > GROUNDED_DIST) return false;
    this.updateContact(probe, dt);
    if (this.contactAcceleration >= -1 && probe.distance <= 0.05) return true;
    return !this.flightLiftsOff();
  }
  flightLiftsOff() {
    const speed = V.len(this.vel);
    if (speed < 0.5) return false;
    const ahead = clamp(0.8 / speed, 0.04, 0.25);
    let prevGap = null;
    for (let n = 1; n <= 3; n++) {
      const p = V.add(this.pos, V.mul(this.vel, (ahead * n) / 3));
      const probe = this.probeGround(p, this.boardUp);
      if (!probe.found) return true;
      if (prevGap !== null && probe.distance - prevGap > 0.06) return true;
      prevGap = probe.distance;
    }
    return false;
  }
  wheelGripFactor() { return sstep01(this.landingContactTime / 0.3); }
  get ridden() { return 1 - sstep(10, 12, this.sinceInput); }

  // ---- fixed step ----------------------------------------------------------
  step(dt) {
    this.flipInput = this.input.flip || 0;
    if (this.jumpRequestTime > 0) this.jumpRequestTime -= dt;
    this.steering = V.lerp(this.steering, this.readSteering(), 1 - Math.exp(-10 * dt));
    const raw = this.readSteering();
    if (Math.abs(this.input.steer) > 0.05 || this.crouchHeld) this.sinceInput = 0; else this.sinceInput += dt;
    if (Math.abs(raw) > 0.2 && Math.sign(raw) === this.steerSign) this.steerHeldTime += dt;
    else if (Math.abs(raw) > 0.2) { this.steerSign = Math.sign(raw); this.steerHeldTime = 0; }
    else { this.steerSign = 0; this.steerHeldTime = 0; }
    this.landingContactTime += dt;
    this.sinceGrind += dt;
    if (this.grindCooldown > 0) this.grindCooldown -= dt;
    // substeps every 0.08 m travelled (their body.simulate)
    const dist = V.len(this.vel) * dt;
    const n = clamp(Math.ceil(dist / 0.08), 1, 8);
    const sdt = dt / n;
    for (let i = 0; i < n; i++) {
      if (this.state === 'Riding') this.stepRiding(sdt);
      else if (this.state === 'Airborne') this.stepAirborne(sdt);
      else this.stepGrind(sdt);
    }
    this.stepBodyCrouch(dt);
    this.updateCarveLean(dt);
  }

  stepBodyCrouch(dt) {
    const target = this.crouchHeld ? 1 : 0;
    this.bodyCrouch = V.lerp(this.bodyCrouch, target, 1 - Math.exp(-10 * dt));
    this.crouchHeldDuration = this.crouchHeld ? this.crouchHeldDuration + dt : 0;
  }

  updateCarveLean(dt) {
    const yaw = Math.atan2(this.heading.x, this.heading.z);
    let d = yaw - this.prevYaw;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    this.prevYaw = yaw;
    if (dt > 0) {
      const inst = d / dt;
      if (Math.abs(inst) < 6) this.carveYawRate += (inst - this.carveYawRate) * (1 - Math.exp(-8 * dt));
      else this.carveYawRate = 0;
    }
    const speedXZ = Math.hypot(this.vel.x, this.vel.z);
    // lean = atan(v * yawRate / 30), clamped +-30 deg, scaled x0.6 (their 6d;
    // note their g is gy.gravity = 30)
    this.leanAngle = clamp(Math.atan2(speedXZ * this.carveYawRate, 30), -30 * DEG, 30 * DEG) * 0.6;
  }

  // ---- riding (§1.5 pipeline order) ----------------------------------------
  boardLine() { return V.mul(this.heading, this.rollingDirection); }
  updateRollingDirection() {
    const d = V.dot(this.vel, this.heading);
    if (d < -0.1) this.rollingDirection = -1;
    else if (d > 0.1) this.rollingDirection = 1;
  }
  applySlopeGravity(vel, dt) {
    const n = V.projectOnPlane(GRAV_VEC, this.surfaceNormal);   // g on the slope
    const r = this.boardLine();
    let i = V.mul(r, V.dot(n, r));                               // along-board: full
    const slopeDeg = V.angle(this.surfaceNormal, UP) / DEG;
    const o = sstep(15, 35, slopeDeg);                           // wall-ride factor
    const s = 0.5 * o;                                           // BWe
    if (V.dot(i, vel) < 0) {
      // uphill: credit system — part of the uphill decel is banked away
      const e = 0.3 * (1 - o);                                   // LWe
      const nfac = clamp01(e + s) * this.ridden;
      if (nfac > 0) i = V.mul(i, 1 - nfac);
    }
    const c = V.sub(n, i);                                       // cross-slope remainder
    const l = V.len(c);
    this.crossSlopeMag = l;
    const u = Math.max(0, this.contactAcceleration) * this.wheelGripFactor();
    const d = l > 0.001 ? clamp01(u / l) : 1;                    // grip-limited cross slide
    return V.add(vel, V.mul(V.add(i, V.mul(c, 1 - d)), dt));
  }
  turnTowardFallLine(vel, dt) {
    const slopeDeg = V.angle(this.surfaceNormal, UP) / DEG;
    const speed = V.len(vel);
    const r = sstep(15, 45, slopeDeg) * (1 - sstep(0, 6, speed)) * (1 - clamp01(Math.abs(this.steering)));
    if (r <= 0) return vel;
    const fall = V.projectOnPlane(GRAV_VEC, this.surfaceNormal);
    if (V.len(fall) < 1e-4) return vel;
    const target = V.norm(fall);
    let ang = V.signedAngle(this.heading, target, this.surfaceNormal);
    ang = clamp(ang, -90 * DEG * r * dt, 90 * DEG * r * dt);
    this.heading = V.norm(V.projectOnPlane(V.angleAxis(this.heading, this.surfaceNormal, ang), this.surfaceNormal));
    return V.angleAxis(vel, this.surfaceNormal, ang * this.wheelGripFactor());
  }
  carveTightening() {
    const e = clamp01(this.steerHeldTime / 1);
    return V.lerp(1, 1.5, e * e * (3 - 2 * e));
  }
  steerTurn(speed, dt) {
    const n = Math.max(speed, 3);                                // WWe
    const r = V.lerp(1, 1.25, this.bodyCrouch) * this.carveTightening() * Math.min(1 / 1.4, 13 / (n * n));
    const i = this.steering * Math.abs(this.readSteering());
    return i * n * r * dt;                                       // radians
  }
  steer(vel, dt) {
    const turn = this.steerTurn(V.len(vel), dt);
    this.heading = V.norm(V.projectOnPlane(V.angleAxis(this.heading, this.surfaceNormal, turn), this.surfaceNormal));
    return V.angleAxis(vel, this.surfaceNormal, turn * this.wheelGripFactor());
  }
  gripHoldsAcross() { return this.contactAcceleration >= this.crossSlopeMag; }
  alignTravelWithBoard(vel, dt) {
    if (V.len(vel) < 0.05) return vel;
    const bl = this.boardLine();
    const i = V.signedAngle(bl, vel, this.surfaceNormal);
    const a = this.wheelGripFactor();
    const o = i * (1 - (this.steering * i < 0 ? Math.abs(this.steering) : 0)) * (1 - Math.exp(-4 * (1 - a) * dt));
    this.heading = V.norm(V.projectOnPlane(V.angleAxis(this.heading, this.surfaceNormal, o), this.surfaceNormal));
    const s = V.mul(bl, V.dot(vel, bl));                         // along-board component
    const c = this.gripHoldsAcross() ? 1 : sstep(0, 4, V.len(vel));
    const lat = V.mul(V.sub(vel, s), Math.exp(-14 * a * c * dt)); // lateral decay
    const scrub = 5 * c * Math.sin(i) ** 2 * dt;                  // eGe scrub drag
    const m0 = V.len(vel);
    let out = V.add(s, lat);
    const m1 = V.len(out);
    if (m1 > 1e-6) out = V.mul(out, Math.max(0, m0 - scrub) / m1);
    return out;
  }
  stepLandingSnap(vel, dt) {
    this.landingSnapLeft -= dt;
    const bl = this.boardLine();
    const a = this.wheelGripFactor();
    const i = V.signedAngle(bl, vel, this.surfaceNormal);
    const step = clamp(i, -Math.abs(i) * Math.min(1, dt / 0.12 + 0.35), Math.abs(i) * Math.min(1, dt / 0.12 + 0.35));
    this.heading = V.norm(V.projectOnPlane(V.angleAxis(this.heading, this.surfaceNormal, step), this.surfaceNormal));
    const s = V.mul(bl, V.dot(vel, bl));
    const lat = V.mul(V.sub(vel, s), Math.exp(-14 * a * dt));
    return V.add(s, lat);
  }
  applyFriction(vel, dt) {
    const n = V.len(vel);
    if (n < 1e-6) return vel;
    const r = 0.5 * V.lerp(1, 0.65, this.bodyCrouch);
    let a = 0.42 + Math.max(0, n - 12) * r;
    a += 0.12 * sstep01(4 - n);                                  // low-speed taper (snowboard adaptation: 0.3 in theirs left a board stranded on gentle ground — a 3.35 deg slope could not beat the drag; at-speed stack unchanged)
    if (this.input.brake) a += 12;
    let o = Math.max(0, n - a * dt);
    if (o > SPEED_CAP) o = Math.max(SPEED_CAP, o - 20 * dt);
    return V.mul(vel, o / n);
  }
  applyManualDrag(vel, dt) {
    if (!this.buttering) return vel;
    return V.mul(vel, Math.exp(-0.075 * sstep01(this.butterTime / 0.6) * dt));
  }
  autoPump(vel, dt) {
    const n = Math.max(0, -this.convexity);
    const r = V.len(vel);
    const i = 0.55 * (vel.y < 0 ? 1 : 0) * this.ridden * (1 - Math.min(1, 2 * Math.abs(this.steering))) * (1 - sstep(7.5, 11.25, r)) * r * dt;
    return V.mul(vel, Math.max(0, 1 + n * i));
  }
  crouchGain(vel, dt) {
    if (!this.crouchHeld || this.crouchHeldDuration < 0.25 || this.input.brake || this.buttering) return vel;
    if (this.surfaceNormal.y < 0.5) return vel;                  // steeper than 60 deg
    const cap = 15.5;
    const a = V.len(vel);
    if (a < 0.5 || a >= cap) return vel;
    const o = clamp01((cap - a) / (cap * 0.25));
    const s = Math.min(6 * o * dt, cap - a);
    return V.mul(vel, (a + s) / a);
  }
  payForSnapHeight(vel, dy) {
    const n = V.len2(vel);
    if (n < 1e-4) return vel;
    const r = Math.max(0, n + 2 * GRAV_VEC.y * dy);
    return V.mul(vel, Math.sqrt(r / n));
  }
  tiltBoard(newUp) {
    this.heading = V.norm(V.projectOnPlane(V.fromToRotation(this.heading, this.boardUp, newUp), newUp));
    this.boardUp = V.norm(newUp);
  }

  stepRiding(dt) {
    const probe = this.probeGround(this.pos, this.boardUp);
    if (!this.staysOnGround(probe, dt)) { this.beginFlight(false); this.stepAirborne(dt); return; }
    // slope alignment (their §1.3c): ease the normal, rotate velocity with it
    const speed0 = V.len(this.vel);
    const s = 1 - Math.exp(-2 * (speed0 * dt / 0.18 + dt / 0.1));
    this.easedContactNormal = V.norm(V.slerp(this.easedContactNormal, probe.normal, s));
    const newSurface = V.norm(V.slerp(this.surfaceNormal, this.easedContactNormal, s));
    this.vel = V.projectOnPlane(V.fromToRotation(this.vel, this.surfaceNormal, newSurface), newSurface);
    this.surfaceNormal = newSurface;
    this.tiltBoard(newSurface);
    // velocity pipeline, in their order
    this.updateRollingDirection();
    let vel = this.vel;
    vel = this.applySlopeGravity(vel, dt);
    vel = this.turnTowardFallLine(vel, dt);
    if (this.landingSnapLeft > 0) vel = this.stepLandingSnap(vel, dt);
    else { vel = this.steer(vel, dt); vel = this.alignTravelWithBoard(vel, dt); }
    vel = this.applyFriction(vel, dt);
    // butter bookkeeping (manual analogue)
    const wantButter = this.input.butter && V.len(vel) > 1.0;
    if (wantButter && !this.buttering) { this.buttering = true; this.butterTime = 0; this.events.push({ type: 'butterStart' }); }
    if (!wantButter && this.buttering) { this.buttering = false; this.events.push({ type: 'butterEnd' }); }
    if (this.buttering) this.butterTime += dt;
    vel = this.applyManualDrag(vel, dt);
    vel = this.autoPump(vel, dt);
    vel = this.crouchGain(vel, dt);
    this.vel = vel;
    // integrate, then snap to the surface with energy correction (§1.3c)
    this.pos = V.add(this.pos, V.mul(vel, dt));
    const probe2 = this.probeGround(this.pos, this.boardUp);
    if (probe2.found) {
      const u = V.mul(this.surfaceNormal, -Math.max(probe2.distance, -0.12));
      this.vel = this.payForSnapHeight(this.vel, u.y);
      this.pos = V.add(this.pos, u);
    }
    if (this.consumeJumpRequest()) {
      // Snowboard adaptation (F17): a quick tap at walking pace is a
      // skate-style push stroke, not a pop — with pushing removed, a rider
      // stopped on gentle ground had no way to get moving again. A held
      // charge, or any release at speed, still pops.
      if (V.len(this.vel) < 3 && this.popHeldTime < 0.3) this.pushStroke();
      else this.vel = this.pop(this.vel, this.surfaceNormal);
    }
  }

  // One paddle stroke along the board line (their push gain family,
  // 2.3/3.3 per stroke): enough to reach carving speed in two taps.
  pushStroke() {
    const bl = this.boardLine();
    const along = V.dot(this.vel, bl);
    const target = Math.min(along + 2.6, 4.5);
    if (target > along) this.vel = V.add(this.vel, V.mul(bl, target - along));
  }

  // ---- jumping / flight (§2) -------------------------------------------------
  popSpeed() {
    const fromGrind = this.state === 'Grinding' || this.sinceGrind < 0.5;
    const charge = clamp01(this.popHeldTime / 0.5);
    const base = Math.sqrt(2 * AIR_GRAV * 0.8);                  // ~5.87 m/s tap
    return base * V.lerp(1, fromGrind ? 1.35 : 1.26, charge);
  }
  pop(vel, normal) {
    const n = sstep(45, 90, V.angle(normal, UP) / DEG);
    const r = this.popSpeed();
    let out = V.clone(vel);
    if (this.terrain.isKickerLip(this.pos.x, this.pos.z)) {
      out = V.add(out, V.mul(UP, r));                            // kicker lip: pure world-up
    } else {
      out = V.add(out, V.mul(normal, r * V.lerp(1, 0.15, n)));
      if (out.y > 0) out = V.add(out, V.mul(UP, r * 0.45 * n));
    }
    this.beginFlight(true);
    this.pickAdvancedLanding(out);
    return out;
  }
  beginFlight(popped) {
    this.state = 'Airborne';
    this.airTime = 0;
    this.jumpGraceAvailable = !popped;
    this.wasPopped = popped;
    this.takeoffPos = V.clone(this.pos);
    this.takeoffSpeed = V.len(this.vel);
    this.spin = 0; this.spinRate = 0;
    this.totalFlip = 0; this.flipTurnsScored = 0;
    this.airUp = V.clone(this.boardUp);
    this.airCurve = 0;
    this.autoGrabDone = false;
    this.predictionTimer = 0;
    this.predicted = this.predictLanding(this.pos, this.vel);
    if (this.buttering) { this.buttering = false; this.events.push({ type: 'butterEnd' }); }
    if (popped) this.grindCooldown = Math.max(this.grindCooldown, 0.2);
    // carried spin: steering held into the takeoff keeps spinning (§2.3.2)
    this.carriedSpinSign = Math.abs(this.readSteering()) > 0.2 && this.steerHeldTime >= 0.15
      ? Math.sign(this.readSteering()) : 0;
    this.events.push({ type: 'takeoff', popped });
  }
  flightSpeedAt(pos) {
    const drop = this.takeoffPos.y - pos.y;
    return Math.sqrt(Math.max(0, this.takeoffSpeed ** 2 + 2 * AIR_GRAV * drop));
  }
  // Analytic projectile prediction against the heightfield (§2.5.2 shape:
  // 0.04 s steps, sphere r=0.1 clearance, 3 s horizon).
  predictLanding(pos, vel, airCurveDeg = 0) {
    let p = V.clone(pos), v = V.clone(vel);
    const step = 0.04;
    for (let t = step; t <= 3.0; t += step) {
      v = V.add(v, V.mul(AIR_GRAV_VEC, step));
      if (airCurveDeg) v = V.angleAxis(v, UP, airCurveDeg * DEG * step);
      p = V.add(p, V.mul(v, step));
      const s = this.terrain.sample(p.x, p.z);
      if (p.y - s.height <= 0.1) return { point: { x: p.x, y: s.height, z: p.z }, normal: s.normal, time: t };
    }
    return null;
  }
  // At takeoff the game chooses your flight (§2.5.1): score candidate
  // velocity-yaw (airCurve) variants and install the winner.
  pickAdvancedLanding(vel) {
    let best = null;
    for (const curve of [-25, -12, 0, 12, 25]) {
      const pred = this.predictLanding(this.pos, vel, curve);
      let score;
      if (!pred) score = -200000;
      else {
        score = 0;
        if (pred.time >= 0.4) score += 1000;
        const faceDeg = V.angle(pred.normal, UP) / DEG;
        if (faceDeg >= 15 && faceDeg <= 60) score += 300;
        if (Math.abs(curve) * pred.time > 145) score = -200000;
        if (curve === 0) score += 150; // the rider's own line gets a head start (spec §2.5.1), so a neutral jump is not veered by a tie
      }
      if (!best || score > best.score) best = { score, curve, pred };
    }
    if (best) { this.airCurve = best.curve; this.predicted = best.pred; }
  }
  updateLandingPrediction(dt) {
    this.predictionTimer -= dt;
    if (this.predictionTimer <= 0) {
      this.predictionTimer = 0.06;
      this.predicted = this.predictLanding(this.pos, this.vel, this.airCurve);
    }
  }
  spinBoard(dt) {
    let target = this.readSteering() * 420;                      // deg/s at full stick
    if (this.flipInput !== 0) target = 0;                        // flip commits damp spin
    if (Math.abs(this.readSteering()) < 0.2 && this.carriedSpinSign !== 0) target = this.carriedSpinSign * 252;
    if (this.carriedSpinSign !== 0 && this.readSteering() * this.carriedSpinSign < -0.2) this.carriedSpinSign = 0;
    this.spinRate = V.lerp(this.spinRate, target, 1 - Math.exp(-10 * dt));
    const dAng = this.spinRate * dt;
    this.heading = V.norm(V.projectOnPlane(V.angleAxis(this.heading, this.boardUp, dAng * DEG), this.boardUp));
    this.spin += dAng;
  }
  flipBoard(dt) {
    if (this.flipInput === 0) return;
    const dDeg = -this.flipInput * 330 * dt;                     // +input (W/up) = backflip
    const axis = V.norm(V.cross(this.airUp, this.heading));
    this.airUp = V.norm(V.angleAxis(this.airUp, axis, dDeg * DEG));
    this.totalFlip += -dDeg;                                     // backflip accumulates positive
    const turns = Math.floor(Math.abs(this.totalFlip) / 360);
    if (turns > this.flipTurnsScored) {
      this.flipTurnsScored = turns;
      this.events.push({ type: 'somersault', kind: this.totalFlip > 0 ? 'Backflip' : 'Frontflip', turns });
    }
  }
  settleTowardLandingTravel(dt) {
    if (Math.abs(this.input.steer) > 0.05) return;               // suppressed while steering
    if (!this.predicted) return;
    const n = V.add(this.vel, V.mul(AIR_GRAV_VEC, Math.max(0, this.predicted.time)));
    const r = V.projectOnPlane(n, this.boardUp);
    if (V.len2(r) < 1) return;
    const i = V.dot(r, this.heading) < 0 ? V.mul(r, -1) : r;
    const a = V.signedAngle(this.heading, i, this.boardUp);
    if (Math.abs(a) > 60 * DEG) return;
    const o = Math.min(Math.abs(a) * dt / Math.max(this.predicted.time, dt), 150 * DEG * dt);
    this.heading = V.norm(V.projectOnPlane(V.angleAxis(this.heading, this.boardUp, Math.sign(a) * o), this.boardUp));
  }
  alignForLanding(dt) {
    if (!this.predicted) return;
    const target = this.predicted.normal;
    const ang = V.angle(this.airUp, target);
    if (ang < 1e-4) { this.boardUp = V.clone(this.airUp); return; }
    let stepAng;
    if (this.predicted.time > 0.6) {
      stepAng = Math.min(ang * (1 - Math.exp(-5 * dt)), 360 * DEG * dt);
    } else {
      stepAng = Math.min(ang * dt / Math.max(this.predicted.time - 0.06, dt), 360 * DEG * dt);
      this.settleTowardLandingTravel(dt);
    }
    this.airUp = V.norm(V.slerp(this.airUp, target, stepAng / ang));
    this.boardUp = V.clone(this.airUp);
  }
  autoTrickFit() {
    // §2.8.2: on ramp/kicker flights with >= 0.85 s predicted air, the game
    // fits a grab for you. Fires once per flight; scoring goes through the
    // tracker like any grab.
    if (this.autoGrabDone || !this.wasPopped || !this.predicted) return;
    if (this.predicted.time >= 0.85 && this.airTime > 0.1) {
      this.autoGrabDone = true;
      this.events.push({ type: 'autoGrab' });
    }
  }
  detectTouchdown(dt) {
    const stepVec = V.mul(this.vel, dt);
    const origin = V.add(this.pos, V.mul(this.boardUp, 0.13));
    const len = V.len(stepVec);
    if (len > 1e-6) {
      const dir = V.div(stepVec, len);
      const hit = this.casts.sphere(origin, dir, 0.1, len + 0.03);
      if (hit) {
        const cand = V.add(this.pos, V.mul(dir, Math.min(hit.dist, len)));
        const probe = this.probeGround(cand, this.boardUp);
        if (probe.found && this.touchdownAccepted(probe)) { this.touchDown(cand, probe.normal); return true; }
      }
    }
    if (this.airTime >= 0.06) {
      const cand = V.add(this.pos, stepVec);
      const probe = this.probeGround(cand, this.boardUp);
      if (probe.found && probe.distance <= 0.02 && V.dot(this.vel, probe.normal) <= 0.5 && this.touchdownAccepted(probe)) {
        this.touchDown(cand, probe.normal);
        return true;
      }
    }
    return false;
  }
  touchdownAccepted(probe) {
    if (probe.normal.y < 0.2 && V.angle(this.boardUp, probe.normal) > 45 * DEG) return false;
    return true;
  }
  touchDown(pos, normal) {
    // §2.6.4: unconditional — no quality gate, generous speed keeping.
    let vel = this.vel;
    const a = V.projectOnPlane(vel, normal);
    const o = V.len(vel);
    if (V.len2(a) > 1e-4) {
      const angDeg = V.angle(vel, a) / DEG;
      const r = 0.7 + 0.25 * sstep01(normal.y);                  // .95 flat -> .7 vertical
      const s = r * (1 - sstep(17.5, 35, angDeg));
      const c = V.len(a);
      const l = Math.min(V.lerp(c, o, (1 - r) * 0.5), Math.max(c, this.flightSpeedAt(pos)));
      const target = Math.max(V.lerp(c, o, s), l);
      vel = V.mul(V.div(a, c), target);
    }
    this.lastLandingImpact = Math.max(0, -V.dot(this.vel, normal));
    this.surfaceNormal = V.clone(normal);
    this.contactNormal = V.clone(normal);
    this.tiltBoard(normal);
    // post-landing heading snap (§2.6.4)
    const travel = V.projectOnPlane(vel, normal);
    if (V.len2(vel) > 1 && V.len(travel) > 1e-4) {
      const ang = V.angle(this.boardLine(), travel);
      if (ang > 3 * DEG) {
        this.landingSnapLeft = 0.12;
        const rSnap = 0.7 + 0.25 * sstep01(normal.y);            // same r as the speed blend
        vel = V.mul(vel, Math.max(0, 1 - rSnap * (this.airTime >= 0.2 ? 0.5 : 1) * Math.sin(ang) ** 2));
      }
    }
    this.pos = V.clone(pos);
    this.pos.y = Math.max(this.pos.y, this.terrain.groundHeight(this.pos.x, this.pos.z));
    this.state = 'Riding';
    this.landingContactTime = 0;
    this.vel = vel;
    this.events.push({ type: 'touchdown', spinDeg: this.spin, impact: this.lastLandingImpact, popped: this.wasPopped });
    if (this.consumeJumpRequest()) this.vel = this.pop(this.vel, normal);
  }
  stepAirborne(dt) {
    this.airTime += dt;
    if (this.jumpGraceAvailable && this.airTime <= 0.25 && this.consumeJumpRequest()) {
      this.vel = this.pop(this.vel, this.surfaceNormal);
    }
    let vel = V.add(this.vel, V.mul(AIR_GRAV_VEC, dt));
    if (this.airCurve) vel = V.angleAxis(vel, UP, this.airCurve * DEG * dt);
    this.vel = vel;
    this.spinBoard(dt);
    this.flipBoard(dt);
    this.updateLandingPrediction(dt);
    this.alignForLanding(dt);
    this.autoTrickFit();
    if (this.tryStartGrind()) return;
    if (!this.detectTouchdown(dt)) {
      this.pos = V.add(this.pos, V.mul(this.vel, dt));
    }
  }

  // ---- grinding (§1.8 detection, geometrically simplified) -------------------
  tryStartGrind() {
    if (this.airTime < 0.1 || this.grindCooldown > 0 || this.vel.y > 0.5) return false;
    for (const rail of this.rails) {
      const a = { x: rail.x0, y: rail.y0, z: rail.z0 }, b = { x: rail.x1, y: rail.y1, z: rail.z1 };
      const ab = V.sub(b, a);
      const len2 = V.len2(ab);
      const t = clamp01(V.dot(V.sub(this.pos, a), ab) / len2);
      const closest = V.add(a, V.mul(ab, t));
      const dxz = Math.hypot(this.pos.x - closest.x, this.pos.z - closest.z);
      const dy = this.pos.y - closest.y;
      if (dxz <= 0.3 && dy >= -0.05 && dy <= 0.3) {
        const dirH = V.norm({ x: ab.x, y: 0, z: ab.z });
        const headH = V.norm({ x: this.heading.x, y: 0, z: this.heading.z });
        this.grindFamily = Math.abs(V.dot(dirH, headH)) > 0.6 ? '50-50' : 'Boardslide';
        this.grindRail = rail;
        this.grindT = t;
        this.pos = V.clone(closest);
        this.state = 'Grinding';
        this.events.push({ type: 'grindStart', family: this.grindFamily });
        return true;
      }
    }
    return false;
  }
  stepGrind(dt) {
    const rail = this.grindRail;
    const a = { x: rail.x0, y: rail.y0, z: rail.z0 }, b = { x: rail.x1, y: rail.y1, z: rail.z1 };
    const ab = V.sub(b, a);
    const len = V.len(ab);
    const dirFull = V.div(ab, len);
    const travelSign = V.dot(this.vel, dirFull) >= 0 ? 1 : -1;
    const dir = V.mul(dirFull, travelSign);
    let speed = V.dot(this.vel, dir);
    speed += V.dot(GRAV_VEC, dir) * dt;                          // gravity along the rail
    // friction stack on the scalar speed (same constants as applyFriction)
    const r = 0.5 * V.lerp(1, 0.65, this.bodyCrouch);
    let drag = 0.42 + Math.max(0, Math.abs(speed) - 12) * r + 0.3 * sstep01(4 - Math.abs(speed));
    if (this.input.brake) drag += 12;
    speed = Math.sign(speed) * Math.max(0, Math.abs(speed) - drag * dt);
    this.grindT += (speed * travelSign * dt) / len;
    this.vel = V.mul(dir, speed);
    if (this.consumeJumpRequest()) {
      this.events.push({ type: 'grindEnd' });
      this.grindRail = null; this.sinceGrind = 0;
      this.vel = this.pop(this.vel, V.clone(UP));
      return;
    }
    if (this.grindT < 0 || this.grindT > 1) {
      const endPos = this.grindT < 0 ? a : b;
      this.pos = V.clone(endPos);
      this.events.push({ type: 'grindEnd' });
      this.grindRail = null; this.sinceGrind = 0; this.grindCooldown = 0.5;
      this.beginFlight(false);
      return;
    }
    this.pos = V.add(a, V.mul(ab, this.grindT));
    if (this.grindFamily === '50-50') {
      const target = V.norm(V.projectOnPlane(dir, this.boardUp));
      this.heading = V.norm(V.slerp(this.heading, target, 1 - Math.exp(-12 * dt)));
    }
    this.events.push({ type: 'grindHold', dt });
  }
}
