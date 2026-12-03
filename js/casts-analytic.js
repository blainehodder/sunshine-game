// Cast backends for the controller. Both expose:
//   ray(origin, dir, maxDist)    -> { point, normal, dist } | null
//   sphere(origin, dir, radius, maxDist) -> { dist } | null   (time of impact)
// The analytic backend marches the combined heightfield (terrain + kickers);
// it runs in Node tests and is the browser fallback if Rapier fails to load.
export function createAnalyticCasts(terrain) {
  function march(origin, dir, maxDist, radius) {
    const step = 0.05;
    let prevT = 0;
    let prevC = origin.y - terrain.groundHeight(origin.x, origin.z) - radius;
    if (prevC <= 0) return 0;
    for (let t = step; t <= maxDist + 1e-6; t += step) {
      const px = origin.x + dir.x * t, py = origin.y + dir.y * t, pz = origin.z + dir.z * t;
      const c = py - terrain.groundHeight(px, pz) - radius;
      if (c <= 0) {
        // bisect between prevT and t
        let lo = prevT, hi = t;
        for (let i = 0; i < 16; i++) {
          const mid = (lo + hi) / 2;
          const mx = origin.x + dir.x * mid, my = origin.y + dir.y * mid, mz = origin.z + dir.z * mid;
          if (my - terrain.groundHeight(mx, mz) - radius <= 0) hi = mid; else lo = mid;
        }
        return hi;
      }
      prevT = t; prevC = c;
    }
    return null;
  }
  return {
    kind: 'analytic',
    ray(origin, dir, maxDist) {
      const t = march(origin, dir, maxDist, 0);
      if (t === null) return null;
      const point = { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t };
      const s = terrain.sample(point.x, point.z);
      return { point, normal: s.normal, dist: t };
    },
    sphere(origin, dir, radius, maxDist) {
      const t = march(origin, dir, maxDist, radius);
      return t === null ? null : { dist: t };
    },
  };
}
