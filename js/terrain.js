// Heightfield over the compact Sunshine DEM grid (128 rows x 95 cols,
// whole-metre samples, NE void artefact already diffusion-filled), plus
// analytic kicker wedge surfaces layered on top. World frame: x east
// (0..sizeX), z south from the north edge (0..sizeZ), y = elevation metres.
// Row 0 is the northernmost row, matching the source grid.
import { V } from './vec.js';

export class Terrain {
  constructor(heights /* Int16Array rows*cols */, meta, kickers = []) {
    this.rows = meta.rows; this.cols = meta.cols;
    this.sizeX = meta.sizeX; this.sizeZ = meta.sizeZ;
    this.h = heights;
    this.cellX = meta.sizeX / (meta.cols - 1);
    this.cellZ = meta.sizeZ / (meta.rows - 1);
    this.kickers = kickers.map((k) => {
      const dl = Math.hypot(k.dx, k.dz) || 1;
      return { ...k, ux: k.dx / dl, uz: k.dz / dl };
    });
  }

  gridH(r, c) {
    r = Math.max(0, Math.min(this.rows - 1, r));
    c = Math.max(0, Math.min(this.cols - 1, c));
    return this.h[r * this.cols + c];
  }

  // Piecewise-planar height over the two triangles of each cell — exactly
  // the surface the Rapier trimesh collider is built from, so the analytic
  // sampler, the casts and the render mesh can never disagree.
  // Cell corners: a=(r,c) b=(r,c+1) cc=(r+1,c) d=(r+1,c+1);
  // triangles (a, cc, b) for tx+tz<=1 and (b, cc, d) above the diagonal.
  triAt(x, z) {
    const fx = Math.max(0, Math.min(this.cols - 1.001, x / this.cellX));
    const fz = Math.max(0, Math.min(this.rows - 1.001, z / this.cellZ));
    const c0 = Math.floor(fx), r0 = Math.floor(fz);
    return { c0, r0, tx: fx - c0, tz: fz - r0 };
  }
  terrainHeight(x, z) {
    const { c0, r0, tx, tz } = this.triAt(x, z);
    const a = this.gridH(r0, c0), b = this.gridH(r0, c0 + 1);
    const cc = this.gridH(r0 + 1, c0), d = this.gridH(r0 + 1, c0 + 1);
    if (tx + tz <= 1) return a * (1 - tx - tz) + b * tx + cc * tz;
    return b * (1 - tz) + cc * (1 - tx) + d * (tx + tz - 1);
  }
  terrainNormal(x, z) {
    const { c0, r0, tx, tz } = this.triAt(x, z);
    const a = this.gridH(r0, c0), b = this.gridH(r0, c0 + 1);
    const cc = this.gridH(r0 + 1, c0), d = this.gridH(r0 + 1, c0 + 1);
    // face normal via cross products matching the trimesh winding (+y up)
    let n;
    if (tx + tz <= 1) {
      // tri a, cc, b: edges cc-a = (0, cc-a, cellZ), b-a = (cellX, b-a, 0)
      n = { x: -this.cellZ * (b - a), y: this.cellZ * this.cellX, z: -this.cellX * (cc - a) };
    } else {
      // tri b, cc, d: edges cc-b = (-cellX, cc-b, cellZ), d-b = (0, d-b, cellZ)
      n = { x: this.cellZ * (cc - d), y: this.cellX * this.cellZ, z: -this.cellX * (d - b) };
    }
    return V.norm(n);
  }

  // Kicker wedge height at (x,z), or -Infinity when outside the wedge.
  // u runs along the kicker direction from -len/2 (base) to +len/2 (lip);
  // the surface rises base -> base+h with a ^1.4 profile.
  kickerHeight(k, x, z) {
    const rx = x - k.x, rz = z - k.z;
    const u = rx * k.ux + rz * k.uz;
    const v = -rx * k.uz + rz * k.ux;
    if (u < -k.len / 2 || u > k.len / 2 || Math.abs(v) > k.w / 2) return -Infinity;
    const t = (u + k.len / 2) / k.len;
    return k.base + k.h * Math.pow(t, 1.4);
  }

  kickerAt(x, z) {
    let best = null, bestH = -Infinity;
    for (const k of this.kickers) {
      const kh = this.kickerHeight(k, x, z);
      if (kh > bestH) { bestH = kh; best = k; }
    }
    return best ? { kicker: best, height: bestH } : null;
  }

  isKickerLip(x, z) {
    const ka = this.kickerAt(x, z);
    if (!ka) return false;
    const k = ka.kicker;
    const rx = x - k.x, rz = z - k.z;
    const u = rx * k.ux + rz * k.uz;
    return u > k.len / 2 - 0.35 && ka.height >= this.terrainHeight(x, z);
  }

  // Combined ground height (terrain with kickers on top).
  groundHeight(x, z) {
    let g = this.terrainHeight(x, z);
    for (const k of this.kickers) {
      const kh = this.kickerHeight(k, x, z);
      if (kh > g) g = kh;
    }
    return g;
  }

  // Ground sample: height + normal of the combined surface. Terrain uses
  // the exact trimesh face normal; where a kicker tops the terrain, the
  // normal comes from a short finite difference over the kicker profile.
  sample(x, z) {
    const th = this.terrainHeight(x, z);
    const ka = this.kickerAt(x, z);
    if (ka && ka.height >= th) {
      const e = 0.4;
      const hX = this.groundHeight(x + e, z) - this.groundHeight(x - e, z);
      const hZ = this.groundHeight(x, z + e) - this.groundHeight(x, z - e);
      return { height: ka.height, normal: V.norm({ x: -hX / (2 * e), y: 1, z: -hZ / (2 * e) }) };
    }
    return { height: th, normal: this.terrainNormal(x, z) };
  }

  // Steepest-descent (fall-line) direction at a point, as a unit XZ vector.
  fallLine(x, z) {
    const e = 24;
    const gx = (this.terrainHeight(x + e, z) - this.terrainHeight(x - e, z)) / (2 * e);
    const gz = (this.terrainHeight(x, z + e) - this.terrainHeight(x, z - e)) / (2 * e);
    const l = Math.hypot(gx, gz);
    if (l < 1e-5) return { x: 0, z: -1 };
    return { x: -gx / l, z: -gz / l };
  }
}
