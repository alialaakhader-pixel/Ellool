// Lite3D Pro - multi-view fusion core (pure JS, runs in a Web Worker)
//
// Takes N depth maps of the same object from evenly spaced angles and carves a
// solid out of a voxel grid (visual hull with a depth test), then extracts a
// surface with surface nets and gives every vertex a texture coordinate into a
// single atlas of the N photos.

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// views: [{ depth: Uint8Array (w*h, 0..255, bigger = nearer), mask: Uint8Array, w, h, angle }]
// opts: { resolution, extent, depthRange, tolerance, atlasCols }
function fuseViews(views, opts) {
  const R = opts.resolution || 64;
  const extent = opts.extent || 1;
  const depthRange = opts.depthRange || 0.62;
  const tol = opts.tolerance === undefined ? 0.06 : opts.tolerance;

  const step = extent / R;
  const origin = -extent / 2 + step / 2;

  // Each view's depth is relative to that photo, so a shared scale is needed or the
  // carving eats the object. Depth Anything gives no metric, so each view is scaled to
  // its own silhouette width: an object is roughly as deep as it is wide.
  const prep = views.map((v) => {
    // a view may come without a depth map (the silhouette-carved 360 path has no
    // depth at all); a flat mid-grey depth keeps the maths valid
    if (!v.depth) v = { ...v, depth: new Uint8Array(v.w * v.h).fill(128) };
    let lo = 255;
    let hi = 0;
    let minX = v.w;
    let maxX = -1;
    for (let y = 0; y < v.h; y += 1) {
      for (let x = 0; x < v.w; x += 1) {
        const i = y * v.w + x;
        if (!v.mask[i]) continue;
        if (v.depth[i] < lo) lo = v.depth[i];
        if (v.depth[i] > hi) hi = v.depth[i];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    const widthFraction = maxX >= minX ? (maxX - minX + 1) / v.w : 0.5;
    const worldWidth = clamp(widthFraction, 0.15, 1) * extent;
    const target = clamp(worldWidth * (opts.depthRatio || 0.75), 0.12, extent);
    return {
      depth: v.depth,
      mask: v.mask,
      w: v.w,
      h: v.h,
      angle: v.angle,
      lo,
      span: Math.max(1, hi - lo),
      // a view facing a flat surface has almost no depth variation: its depth says
      // nothing about where the surface is, so carve on its silhouette only
      flat: hi - lo < 6,
      scale: target,
      cos: Math.cos(v.angle),
      sin: Math.sin(v.angle),
    };
  });

  const solid = new Uint8Array(R * R * R);
  if (opts.solid && opts.solid.length === solid.length) solid.set(opts.solid);
  const idx = (x, y, z) => (z * R + y) * R + x;

  for (let z = 0; z < (opts.solid ? 0 : R); z += 1) {
    const pz = origin + z * step;
    for (let y = 0; y < R; y += 1) {
      const py = origin + y * step;
      for (let x = 0; x < R; x += 1) {
        const px = origin + x * step;
        let inside = 1;
        for (let k = 0; k < prep.length; k += 1) {
          const v = prep[k];
          // camera sits at +forward looking back at the origin
          const depthAxis = px * v.sin + pz * v.cos;
          const rightAxis = px * v.cos - pz * v.sin;
          const u = rightAxis / extent + 0.5;
          const t = py / extent + 0.5;
          if (u < 0 || u > 1 || t < 0 || t > 1) { inside = 0; break; }
          const sx = Math.round(u * (v.w - 1));
          const sy = Math.round((1 - t) * (v.h - 1));
          const si = sy * v.w + sx;
          if (!v.mask[si]) { inside = 0; break; }
          if (!v.flat) {
            const surface = ((v.depth[si] - v.lo) / v.span - 0.5) * v.scale;
            // a voxel behind the observed surface in any view cannot be part of the object
            if (depthAxis > surface + tol) { inside = 0; break; }
          }
        }
        if (inside && opts.top) {
          const tu = px / extent + 0.5;
          const tw = pz / extent + 0.5;
          if (tu < 0 || tu > 1 || tw < 0 || tw > 1) inside = 0;
          else if (!opts.top.m[Math.round(tw * (opts.top.h - 1)) * opts.top.w + Math.round(tu * (opts.top.w - 1))]) inside = 0;
        }
        solid[idx(x, y, z)] = inside;
      }
    }
  }

  // surface nets: one vertex per cell that straddles the boundary, quads per crossed edge
  const cellVertex = new Int32Array((R - 1) * (R - 1) * (R - 1)).fill(-1);
  const cidx = (x, y, z) => (z * (R - 1) + y) * (R - 1) + x;
  const positions = [];
  const corner = (x, y, z) => solid[idx(x, y, z)];
  const CORNERS = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
    [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
  ];
  const EDGES = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];

  for (let z = 0; z < R - 1; z += 1) {
    for (let y = 0; y < R - 1; y += 1) {
      for (let x = 0; x < R - 1; x += 1) {
        let mask = 0;
        for (let c = 0; c < 8; c += 1) {
          const o = CORNERS[c];
          if (corner(x + o[0], y + o[1], z + o[2])) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0;
        let sy = 0;
        let sz = 0;
        let count = 0;
        for (let e = 0; e < 12; e += 1) {
          const a = EDGES[e][0];
          const b = EDGES[e][1];
          const ina = (mask >> a) & 1;
          const inb = (mask >> b) & 1;
          if (ina === inb) continue;
          const ca = CORNERS[a];
          const cb = CORNERS[b];
          sx += (ca[0] + cb[0]) / 2;
          sy += (ca[1] + cb[1]) / 2;
          sz += (ca[2] + cb[2]) / 2;
          count += 1;
        }
        if (!count) continue;
        cellVertex[cidx(x, y, z)] = positions.length / 3;
        positions.push(
          origin + (x + sx / count) * step,
          origin + (y + sy / count) * step,
          origin + (z + sz / count) * step
        );
      }
    }
  }

  const indices = [];
  const getV = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= R - 1 || y >= R - 1 || z >= R - 1) return -1;
    return cellVertex[cidx(x, y, z)];
  };
  const quad = (a, b, c, d, flip) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) indices.push(a, c, b, a, d, c);
    else indices.push(a, b, c, a, c, d);
  };

  for (let z = 0; z < R; z += 1) {
    for (let y = 0; y < R; y += 1) {
      for (let x = 0; x < R; x += 1) {
        const s0 = solid[idx(x, y, z)];
        if (x < R - 1 && y > 0 && z > 0) {
          const s1 = solid[idx(x + 1, y, z)];
          if (s0 !== s1) {
            quad(getV(x, y - 1, z - 1), getV(x, y, z - 1), getV(x, y, z), getV(x, y - 1, z), s0 === 1);
          }
        }
        if (y < R - 1 && x > 0 && z > 0) {
          const s1 = solid[idx(x, y + 1, z)];
          if (s0 !== s1) {
            quad(getV(x - 1, y, z - 1), getV(x - 1, y, z), getV(x, y, z), getV(x, y, z - 1), s0 === 1);
          }
        }
        if (z < R - 1 && x > 0 && y > 0) {
          const s1 = solid[idx(x, y, z + 1)];
          if (s0 !== s1) {
            quad(getV(x - 1, y - 1, z), getV(x, y - 1, z), getV(x, y, z), getV(x - 1, y, z), s0 === 1);
          }
        }
      }
    }
  }

  // normals + per-vertex texture coordinate from the view that faces the vertex best
  const pos = new Float32Array(positions);
  const normals = new Float32Array(pos.length);
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t] * 3;
    const ib = indices[t + 1] * 3;
    const ic = indices[t + 2] * 3;
    const e1x = pos[ib] - pos[ia], e1y = pos[ib + 1] - pos[ia + 1], e1z = pos[ib + 2] - pos[ia + 2];
    const e2x = pos[ic] - pos[ia], e2y = pos[ic + 1] - pos[ia + 1], e2z = pos[ic + 2] - pos[ia + 2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    for (const i of [ia, ib, ic]) {
      normals[i] += nx;
      normals[i + 1] += ny;
      normals[i + 2] += nz;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= l;
    normals[i + 1] /= l;
    normals[i + 2] /= l;
  }

  const cols = opts.atlasCols || Math.ceil(Math.sqrt(prep.length));
  const rows = Math.ceil(prep.length / cols);
  const uvs = new Float32Array((pos.length / 3) * 2);
  for (let i = 0; i < pos.length; i += 3) {
    const nx = normals[i];
    const ny = normals[i + 1];
    const nz = normals[i + 2];
    let best = 0;
    let bestScore = -Infinity;
    let bestU = 0;
    let bestV = 0;
    for (let k = 0; k < prep.length; k += 1) {
      const v = prep[k];
      // facing the camera means the normal points back along the view direction
      const score = -(nx * v.sin + nz * v.cos);
      const u = (pos[i] * v.cos - pos[i + 2] * v.sin) / extent + 0.5;
      const t = pos[i + 1] / extent + 0.5;
      const inside = u > 0.02 && u < 0.98 && t > 0.02 && t < 0.98 ? 0.15 : 0;
      if (score + inside > bestScore) {
        bestScore = score + inside;
        best = k;
        bestU = u;
        bestV = t;
      }
    }
    const col = best % cols;
    const row = Math.floor(best / cols);
    const uvIndex = (i / 3) * 2;
    uvs[uvIndex] = (col + clamp(bestU, 0, 1)) / cols;
    // atlas rows run top to bottom, mesh v runs bottom to top
    uvs[uvIndex + 1] = 1 - (row + clamp(1 - bestV, 0, 1)) / rows;
  }

  return {
    positions: pos,
    normals,
    uvs,
    indices: new Uint32Array(indices),
    atlas: { cols, rows, count: prep.length },
  };
}

export { fuseViews };
