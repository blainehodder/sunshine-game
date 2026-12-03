// Scoring: BFCM's config object `Co` and combo keeper `wo`, ported from the
// mined code (bfcm-code-mining.md §3), with the skate vocabulary mapped to
// snowboard per the spec's translation notes (manual -> Butter, truck grind
// -> 50-50, slide -> Boardslide; casper/darkslide dropped, no analogue).
export const Co = {
  settle: 3.36, repeatDecay: 0.25, repeatFloor: 0.25,
  ollie: 50,
  grabs: { Method: 250, Judo: 300, Mute: 200, Stalefish: 300, Indy: 200, 'Tail Grab': 200, Melon: 250, 'Nose Grab': 250, Crossbone: 300, 'Tuck Knee': 300 },
  somersault: 750, extraTurn: 1,
  spins: [0, 150, 400, 750, 1200], spinSlack: 35,
  grind: { start: 100, perSecond: 104 },
  slide: { start: 150, perSecond: 125 },
  manual: { start: 50, perSecond: 62.5 },
  manualAfter: 0.72,
};

// The keeper, ported from application.js object `wo` (mining spec §3.3).
export class Keeper {
  constructor() { this.total = 0; this.earned = 0; this.combo = []; this.idle = 0; this.listeners = new Set(); }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(e) { for (const fn of this.listeners) fn(e); }
  get active() { return this.combo.length > 0; }
  get tally() { let e = 0; for (const t of this.combo) e += t.points; return Math.round(e); }
  trick(name, pts) { return this.add(name, pts, false); }
  begin(name, pts, part = name) { return this.add(name, pts, true, part); }
  hold(entry, pts) { if (entry.holding && this.combo.includes(entry)) this.score(entry, pts * entry.factor); }
  part(entry, partName, pts, newName) {
    // verbatim guard from `wo`: parts attach only to holding entries
    if (!entry.holding || !this.combo.includes(entry)) return;
    this.score(entry, pts * this.repeatFactor(partName));
    entry.parts.push(partName);
    entry.name = newName;
    this.emit({ type: 'part', entry });
  }
  rename(entry, name) { if (entry.name !== name && this.combo.includes(entry)) { entry.name = name; this.emit({ type: 'rename', entry }); } }
  end(entry) { entry.holding = false; }
  tick(dt, forceActive) {
    if (!this.active) return;
    if (forceActive || this.combo.some((e) => e.holding)) this.idle = 0;
    else { this.idle += dt; if (this.idle >= Co.settle) this.bank(); }
  }
  bank() {
    if (!this.active) return;
    const amt = this.tally, names = this.combo.map((e) => e.name);
    this.total += amt; this.clear();
    this.emit({ type: 'bank', amount: amt, names, total: this.total });
  }
  drop() { if (this.active) { this.clear(); this.emit({ type: 'drop' }); } }
  reset() { this.clear(); this.total = 0; this.emit({ type: 'reset' }); }
  clear() { this.combo.length = 0; this.idle = 0; }
  score(entry, pts) { entry.points += pts; this.earned += pts; this.idle = 0; }
  repeatFactor(partName) {
    let n = 0;
    for (const t of this.combo) for (const r of t.parts) if (r === partName) n++;
    return Math.max(Co.repeatFloor, 1 - Co.repeatDecay * n);
  }
  add(name, pts, holding, part = name) {
    const factor = this.repeatFactor(part);
    const entry = { name, points: 0, holding, factor, parts: [part] };
    this.combo.push(entry);
    this.score(entry, pts * factor);
    this.emit({ type: 'trick', entry });
    return entry;
  }
}

const FLIP_NAMES = ['', '', 'Double ', 'Triple ', 'Quad '];
// Spin value by half-turn count (their hY): table, else halfTurns * 400.
export const spinValue = (halfTurns) => Co.spins[halfTurns] ?? halfTurns * 400;
// Half-turns credited for an accumulated spin angle in degrees (their gY).
export const halfTurnsFor = (deg) => Math.floor((Math.abs(deg) + Co.spinSlack) / 180);

// Tracks one rider's trick bookkeeping the way World's tracker does:
// air entries collect grab/flip parts, spin is scored at touchdown,
// held tricks (grind, butter) accrue per-second, plain pops score Ollie.
export class TrickTracker {
  constructor(keeper) {
    this.k = keeper;
    this.air = null;        // current air-trick entry
    this.airParts = [];     // part names of the current air, for the combo name
    this.grabbed = false;   // one grab per air
    this.grind = null;
    this.butter = null;
    this.butterTime = 0;
  }
  comboName(extra) {
    const parts = extra ? [...this.airParts, extra] : this.airParts;
    return parts.join(' + ');
  }
  airTrick(name, pts) {
    // Air entries are HOLDING entries in their tracker (that is what keeps
    // the combo alive through a flight); they are ended at touchdown.
    if (this.air) {
      this.airParts.push(name);
      this.k.part(this.air, name, pts, this.comboName());
    } else {
      this.airParts = [name];
      this.air = this.k.begin(name, pts);
    }
  }
  beginAir() { this.air = null; this.airParts = []; this.grabbed = false; }
  grab(name) {
    if (this.grabbed || !(name in Co.grabs)) return;
    this.grabbed = true;
    this.airTrick(name, Co.grabs[name]);
  }
  somersault(kind, turns) {
    // kind: 'Backflip' | 'Frontflip'; each completed turn scores again.
    const name = (FLIP_NAMES[Math.min(turns, 4)] || '') + kind;
    this.airTrick(name, Co.somersault * Co.extraTurn);
  }
  // Called at touchdown with the accumulated spin; returns nothing.
  endAir(spinDeg, { plainPop } = {}) {
    const ht = halfTurnsFor(spinDeg);
    if (ht >= 1) {
      const label = String(ht * 180);
      if (this.air) {
        this.airParts.push(label);
        this.k.part(this.air, label, spinValue(ht), this.comboName());
      } else {
        this.k.trick(label, spinValue(ht));
      }
    } else if (this.air) {
      // entry already carries its name
    } else if (plainPop) {
      this.k.trick('Ollie', Co.ollie);
    }
    if (this.air) this.k.end(this.air);
    this.air = null; this.airParts = [];
  }
  beginGrind(family) {
    const bucket = family === 'Boardslide' ? Co.slide : Co.grind;
    this.grind = this.k.begin(family, bucket.start);
    this.grindFamily = family;
  }
  holdGrind(dt) {
    if (!this.grind) return;
    const bucket = this.grindFamily === 'Boardslide' ? Co.slide : Co.grind;
    this.k.hold(this.grind, bucket.perSecond * dt);
  }
  endGrind() { if (this.grind) { this.k.end(this.grind); this.grind = null; } }
  beginButter() {
    this.butter = this.k.begin('Butter', Co.manual.start);
    this.butterTime = 0;
  }
  holdButter(dt) {
    if (!this.butter) return;
    this.butterTime += dt;
    if (this.butterTime > Co.manualAfter) this.k.hold(this.butter, Co.manual.perSecond * dt);
  }
  endButter() { if (this.butter) { this.k.end(this.butter); this.butter = null; } }
  // Per fixed step: forceActive mirrors their tick() second argument
  // (airborne / grinding / holding keeps the combo alive indefinitely).
  tick(dt, forceActive) { this.k.tick(dt, forceActive); }
}
