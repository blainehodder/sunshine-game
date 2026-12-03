// Rapier cast backend: mirrors BFCM's architecture — Rapier is used ONLY
// for shape casts (ray probe fan + swept sphere touchdown test); the rider
// itself is the kinematic controller in controller.js, never a Rapier body.
//
// NOTE: ColliderDesc.heightfield() panics (wasm `unreachable`) in
// rapier3d-compat 0.17.3 and 0.19.0, verified in Node — so the terrain
// collider is a trimesh built from the same compact grid the analytic
// sampler uses. Kickers are rotated cuboids approximating the wedge face.
export async function createRapierCasts(RAPIER, terrain) {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -30, z: 0 }); // gravity unused (no bodies)
  const { rows, cols, cellX, cellZ } = terrain;
  const verts = new Float32Array(rows * cols * 3);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = (r * cols + c) * 3;
      verts[i] = c * cellX;
      verts[i + 1] = terrain.gridH(r, c);
      verts[i + 2] = r * cellZ;
    }
  }
  const idx = new Uint32Array((rows - 1) * (cols - 1) * 6);
  let q = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, cc = a + cols, d = cc + 1;
      // winding chosen so face normals point +y (verified empirically)
      idx[q++] = a; idx[q++] = cc; idx[q++] = b;
      idx[q++] = b; idx[q++] = cc; idx[q++] = d;
    }
  }
  world.createCollider(RAPIER.ColliderDesc.trimesh(verts, idx));
  // Kickers: cuboid whose top face is the ramp plane.
  for (const k of terrain.kickers) {
    const theta = Math.atan2(k.h, k.len);
    const lat = { x: -k.uz, y: 0, z: k.ux }; // lateral axis
    const s = Math.sin(theta / 2);
    const quat = { x: lat.x * s, y: 0, z: lat.z * s, w: Math.cos(theta / 2) };
    const desc = RAPIER.ColliderDesc.cuboid(k.len / 2, k.h / 2, k.w / 2)
      .setTranslation(k.x, k.base + k.h / 2 - 0.04, k.z)
      .setRotation(quat);
    world.createCollider(desc);
  }
  world.step(); // query pipeline only updates on step (verified empirically)

  const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  const ball = new RAPIER.Ball(0.1);
  const IDENTITY = { x: 0, y: 0, z: 0, w: 1 };
  return {
    kind: 'rapier',
    ray(origin, dir, maxDist) {
      ray.origin = origin; ray.dir = dir;
      const hit = world.castRayAndGetNormal(ray, maxDist, true);
      if (!hit) return null;
      const t = hit.timeOfImpact;
      return {
        point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
        normal: hit.normal,
        dist: t,
      };
    },
    sphere(origin, dir, radius, maxDist) {
      ball.radius = radius;
      const hit = world.castShape(origin, IDENTITY, dir, ball, 0, maxDist, true);
      if (!hit) return null;
      return { dist: hit.time_of_impact };
    },
  };
}
