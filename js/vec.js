// Minimal vec3 math on plain {x,y,z} objects, mirroring the operations the
// BFCM controller uses (their Q / os quaternion-vector helpers), so the
// controller module runs identically in the browser and in Node tests.
export const V = {
  make: (x = 0, y = 0, z = 0) => ({ x, y, z }),
  clone: (a) => ({ x: a.x, y: a.y, z: a.z }),
  add: (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }),
  sub: (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
  mul: (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s }),
  div: (a, s) => ({ x: a.x / s, y: a.y / s, z: a.z / s }),
  dot: (a, b) => a.x * b.x + a.y * b.y + a.z * b.z,
  cross: (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }),
  len: (a) => Math.hypot(a.x, a.y, a.z),
  len2: (a) => a.x * a.x + a.y * a.y + a.z * a.z,
  norm: (a) => {
    const l = Math.hypot(a.x, a.y, a.z);
    return l < 1e-9 ? { x: 0, y: 1, z: 0 } : { x: a.x / l, y: a.y / l, z: a.z / l };
  },
  projectOnPlane: (a, n) => {
    const d = V.dot(a, n);
    return { x: a.x - n.x * d, y: a.y - n.y * d, z: a.z - n.z * d };
  },
  // Rotate vector v by `ang` radians around unit axis.
  angleAxis: (v, axis, ang) => {
    const c = Math.cos(ang), s = Math.sin(ang);
    const cr = V.cross(axis, v);
    const d = V.dot(axis, v) * (1 - c);
    return {
      x: v.x * c + cr.x * s + axis.x * d,
      y: v.y * c + cr.y * s + axis.y * d,
      z: v.z * c + cr.z * s + axis.z * d,
    };
  },
  // Quaternion-free from-to rotation applied to v (Rodrigues form).
  fromToRotation: (v, from, to) => {
    const axis = V.cross(from, to);
    const al = V.len(axis);
    const d = Math.max(-1, Math.min(1, V.dot(from, to)));
    if (al < 1e-8) {
      if (d > 0) return V.clone(v);
      // 180-degree flip: pick any perpendicular axis
      const perp = Math.abs(from.y) < 0.9 ? V.norm(V.cross(from, { x: 0, y: 1, z: 0 })) : V.norm(V.cross(from, { x: 1, y: 0, z: 0 }));
      return V.angleAxis(v, perp, Math.PI);
    }
    return V.angleAxis(v, V.div(axis, al), Math.acos(d));
  },
  angle: (a, b) => {
    const d = Math.max(-1, Math.min(1, V.dot(V.norm(a), V.norm(b))));
    return Math.acos(d);
  },
  signedAngle: (a, b, axis) => {
    const x = V.norm(a), y = V.norm(b);
    const ang = Math.acos(Math.max(-1, Math.min(1, V.dot(x, y))));
    return V.dot(V.cross(x, y), axis) < 0 ? -ang : ang;
  },
  slerp: (a, b, t) => {
    const d = Math.max(-1, Math.min(1, V.dot(a, b)));
    if (d > 0.9995) return V.norm(V.add(a, V.mul(V.sub(b, a), t)));
    const th = Math.acos(d), s = Math.sin(th);
    const wa = Math.sin((1 - t) * th) / s, wb = Math.sin(t * th) / s;
    return { x: a.x * wa + b.x * wb, y: a.y * wa + b.y * wb, z: a.z * wa + b.z * wb };
  },
  lerp: (a, b, t) => a + (b - a) * t,
};

export const UP = { x: 0, y: 1, z: 0 };
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const clamp01 = (x) => clamp(x, 0, 1);
// Their fs(a,b,x): smoothstep from a to b evaluated at x, returning 0..1.
export const sstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
// Their ps(0,1,x): smoothstep 0..1.
export const sstep01 = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
export const DEG = Math.PI / 180;
