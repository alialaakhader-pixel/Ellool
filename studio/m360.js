// m360 - multi-photo 360 calibration + visual hull (pure JS, no deps)
//
// The four photos of the same object are taken by hand: different distances and
// unknown yaw. This module normalises every silhouette to a common height, then
// searches the yaw of each view so that the carved hull reprojects onto every
// silhouette as closely as possible (mean IoU). The result feeds fuseViews.

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// src: {m: Uint8Array(w*h) 0/1, w, h} -> {m, w: S, h: S} with the object height = S
export function normalizeMask(src, S, axis = 'height') {
  let minx = src.w, maxx = -1, miny = src.h, maxy = -1;
  for (let y = 0; y < src.h; y += 1) {
    for (let x = 0; x < src.w; x += 1) {
      if (!src.m[y * src.w + x]) continue;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
    }
  }
  if (maxx < minx) return { m: new Uint8Array(S * S), w: S, h: S, scale: 1 };
  const bw = maxx - minx + 1;
  const bh = maxy - miny + 1;
  const scale = axis === 'width' ? S / bw : S / bh;
  const dw = clamp(Math.round(bw * scale), 1, S);
  const out = new Uint8Array(S * S);
  const x0 = Math.floor((S - dw) / 2);
  for (let y = 0; y < S; y += 1) {
    const sy = miny + Math.min(bh - 1, Math.floor(y / scale));
    for (let x = 0; x < dw; x += 1) {
      const sx = minx + Math.min(bw - 1, Math.floor(x / scale));
      out[y * S + x0 + x] = src.m[sy * src.w + sx];
    }
  }
  return { m: out, w: S, h: S, scale };
}

export function carveHull(views, R, extent, top) {
  const step = extent / R;
  const origin = -extent / 2 + step / 2;
  const solid = new Uint8Array(R * R * R);
  for (let z = 0; z < R; z += 1) {
    const pz = origin + z * step;
    for (let y = 0; y < R; y += 1) {
      const py = origin + y * step;
      for (let x = 0; x < R; x += 1) {
        const px = origin + x * step;
        let inside = true;
        for (let k = 0; k < views.length && inside; k += 1) {
          const v = views[k];
          const depthAxis = px * v.sin + pz * v.cos;
          const rightAxis = px * v.cos - pz * v.sin;
          const u = rightAxis / extent + 0.5;
          const t = py / extent + 0.5;
          if (u < 0 || u > 1 || t < 0 || t > 1) { inside = false; break; }
          const sx = Math.round(u * (v.w - 1));
          const sy = Math.round((1 - t) * (v.h - 1));
          if (!v.m[sy * v.w + sx]) inside = false;
        }
        if (inside && top) {
          const u = px / extent + 0.5;
          const w2 = pz / extent + 0.5;
          if (u < 0 || u > 1 || w2 < 0 || w2 > 1) inside = false;
          else if (!top.m[Math.round(w2 * (top.h - 1)) * top.w + Math.round(u * (top.w - 1))]) inside = false;
        }
        solid[(z * R + y) * R + x] = inside ? 1 : 0;
      }
    }
  }
  return { solid, R, step, origin };
}

function lowResMask(view, R) {
  const out = new Uint8Array(R * R);
  for (let y = 0; y < R; y += 1) {
    const sy = Math.min(view.h - 1, Math.round((y + 0.5) / R * view.h));
    for (let x = 0; x < R; x += 1) {
      const sx = Math.min(view.w - 1, Math.round((x + 0.5) / R * view.w));
      out[y * R + x] = view.m[sy * view.w + sx];
    }
  }
  return out;
}

function iou(solid, R, extent, view) {
  const step = extent / R;
  const origin = -extent / 2 + step / 2;
  const W = view.w, H = view.h;
  const proj = new Uint8Array(W * H);
  let inter = 0, union = 0;
  for (let z = 0; z < R; z += 1) {
    const pz = origin + z * step;
    for (let y = 0; y < R; y += 1) {
      const py = origin + y * step;
      for (let x = 0; x < R; x += 1) {
        if (!solid[(z * R + y) * R + x]) continue;
        const px = origin + x * step;
        const rightAxis = px * view.cos - pz * view.sin;
        const u = rightAxis / extent + 0.5;
        const t = py / extent + 0.5;
        if (u < 0 || u > 1 || t < 0 || t > 1) continue;
        proj[Math.round((1 - t) * (H - 1)) * W + Math.round(u * (W - 1))] = 1;
      }
    }
  }
  const ref = lowResMask(view, R);
  for (let y = 0; y < R; y += 1) {
    for (let x = 0; x < R; x += 1) {
      const a = proj[Math.round((y + 0.5) / R * (H - 1)) * W + Math.round((x + 0.5) / R * (W - 1))];
      const b = ref[y * R + x];
      if (a && b) inter += 1;
      if (a || b) union += 1;
    }
  }
  return union ? inter / union : 0;
}

// masks: normalised side views [{m,w,h}] in the order the user picked them.
// top: optional normalised footprint (photo from above) used as a plan constraint.
// returns { angles, scores } - angles in radians, view 0 pinned at 0.
export function calibrateAngles(masks, top, opts = {}) {
  const R = opts.R || 40;
  const extent = opts.extent || 1;
  const coarse = opts.coarse || 24;
  const refine = opts.refine || 8;
  const build = (angs) => masks.map((m, i) => ({ m: m.m, w: m.w, h: m.h, angle: angs[i], sin: Math.sin(angs[i]), cos: Math.cos(angs[i]) }));
  const score = (angs) => {
    const views = build(angs);
    const { solid } = carveHull(views, R, extent, top);
    let s = 0;
    for (let i = 0; i < views.length; i += 1) s += iou(solid, R, extent, views[i]);
    return s / views.length;
  };
  // coordinate descent over the relative yaw of every view except the first
  let best = masks.map((_, i) => (i === 0 ? 0 : (i / masks.length) * Math.PI * 2));
  let bestScore = score(best);
  for (let pass = 0; pass < 2; pass += 1) {
    const steps = pass === 0 ? coarse : refine;
    const span = pass === 0 ? 24 : 8;
    for (let i = 1; i < masks.length; i += 1) {
      for (let d = -span; d <= span; d += steps) {
        const cand = best.slice();
        cand[i] = best[i] + (d * Math.PI) / 180;
        const s = score(cand);
        if (s > bestScore) { bestScore = s; best = cand; }
      }
    }
  }
  return { angles: best, score: bestScore };
}

export function normalizeShared(masks, S, opts = {}) {
  const targetW = opts.targetW || Math.round(S * 0.72);
  const stats = masks.map((src) => {
    let maxy = -1, maxW = 0;
    const rows = [];
    for (let y = 0; y < src.h; y += 1) {
      let lo = 1e9, hi = -1e9;
      for (let x = 0; x < src.w; x += 1) {
        if (!src.m[y * src.w + x]) continue;
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
      const w = hi >= lo ? hi - lo + 1 : 0;
      rows.push(w ? [lo, hi, (lo + hi) / 2, w] : null);
      if (w) { if (y > maxy) maxy = y; if (w > maxW) maxW = w; }
    }
    const mid = rows.slice(Math.floor(rows.length * 0.35), Math.floor(rows.length * 0.7)).filter(Boolean);
    const cx = mid.length ? mid.reduce((a, r) => a + r[2], 0) / mid.length : src.w / 2;
    return { maxy, maxW: Math.max(1, maxW), cx };
  });
  const scale = targetW / (stats.reduce((a, s) => a + s.maxW, 0) / stats.length);
  const out = [];
  for (let i = 0; i < masks.length; i += 1) {
    const src = masks[i], st = stats[i];
    const m = new Uint8Array(S * S);
    for (let y = 0; y < S; y += 1) {
      const sy = Math.round(st.maxy - (S - 1 - y) / scale);
      if (sy < 0 || sy >= src.h) continue;
      for (let x = 0; x < S; x += 1) {
        const sx = Math.round(st.cx + (x - S / 2) / scale);
        if (sx < 0 || sx >= src.w) continue;
        m[y * S + x] = src.m[sy * src.w + sx];
      }
    }
    out.push({ m, w: S, h: S, scale, cx: st.cx, maxy: st.maxy });
  }
  return out;
}

// Split a silhouette into the body and the handle: the body is the central band
// whose width is the typical row width, the handle is whatever sticks out of it.
export function splitHandle(mask) {
  const { m, w, h } = mask;
  const rows = [];
  for (let y = 0; y < h; y += 1) {
    let lo = 1e9, hi = -1e9;
    for (let x = 0; x < w; x += 1) {
      if (!m[y * w + x]) continue;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    rows.push(hi >= lo ? { y, lo, hi, w: hi - lo + 1 } : null);
  }
  const widths = rows.filter(Boolean).map((r) => r.w).sort((a, b) => a - b);
  const med = widths.length ? widths[Math.floor(widths.length * 0.55)] : w * 0.5;
  const centers = rows.filter(Boolean).map((r) => (r.lo + r.hi) / 2).sort((a, b) => a - b);
  const cx = centers.length ? centers[Math.floor(centers.length / 2)] : w / 2;
  const half = med / 2;
  const body = new Uint8Array(w * h);
  const handle = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!m[y * w + x]) continue;
      if (Math.abs(x - cx) <= half * 1.02) body[y * w + x] = 1;
      else handle[y * w + x] = 1;
    }
  }
  return { body, handle, cx, half };
}

// Body from the intersection of every silhouette (solid, no wings), handle from a
// 2-of-3 vote of the handle regions (union-like, so a thin feature survives), then
// one merged grid that fuseViews turns into a single mesh.
export function carveMug(views, R, extent, top, opts = {}) {
  const step = extent / R;
  const origin = -extent / 2 + step / 2;
  const parts = views.map((v) => {
    const sin = v.sin === undefined ? Math.sin(v.angle || 0) : v.sin;
    const cos = v.cos === undefined ? Math.cos(v.angle || 0) : v.cos;
    const mask = v.mask || v.m;
    const sp = splitHandle({ m: mask, w: v.w, h: v.h }) || {};
    // some masks have no separable handle; the whole mask is then the body
    return { ...v, sin, cos, body: sp.body || mask, handle: sp.handle || null };
  });
  const solid = new Uint8Array(R * R * R);
  const idx = (x, y, z) => (z * R + y) * R + x;
  const sample = (grid, v, px, py, pz) => {
    const rightAxis = px * v.cos - pz * v.sin;
    const u = rightAxis / extent + 0.5;
    const t = py / extent + 0.5;
    if (u < 0 || u > 1 || t < 0 || t > 1) return 0;
    const sx = Math.round(u * (v.w - 1));
    const sy = Math.round((1 - t) * (v.h - 1));
    return grid[sy * v.w + sx];
  };
  for (let z = 0; z < R; z += 1) {
    const pz = origin + z * step;
    for (let y = 0; y < R; y += 1) {
      const py = origin + y * step;
      for (let x = 0; x < R; x += 1) {
        const px = origin + x * step;
        let inBody = true;
        for (const v of parts) {
          if (!sample(v.body, v, px, py, pz)) { inBody = false; break; }
        }
        if (inBody && top) {
          const tu = px / extent + 0.5;
          const tw = pz / extent + 0.5;
          if (tu < 0 || tu > 1 || tw < 0 || tw > 1) inBody = false;
          else if (!top.m[Math.round(tw * (top.h - 1)) * top.w + Math.round(tu * (top.w - 1))]) inBody = false;
        }
        if (inBody) { solid[idx(x, y, z)] = 1; continue; }
        let votes = 0;
        for (const v of parts) if (sample(v.handle, v, px, py, pz)) votes += 1;
        if (votes >= (opts.votes || 2)) solid[idx(x, y, z)] = 2;
      }
    }
  }
  const reach = opts.reach || 4;
  const keep = new Uint8Array(solid.length);
  let frontier = new Uint8Array(solid.length);
  for (let i = 0; i < solid.length; i += 1) if (solid[i] === 1) frontier[i] = 1;
  for (let r = 0; r < reach; r += 1) {
    const next = new Uint8Array(solid.length);
    for (let z = 0; z < R; z += 1) {
      for (let y = 0; y < R; y += 1) {
        for (let x = 0; x < R; x += 1) {
          const i = idx(x, y, z);
          if (frontier[i]) { next[i] = 1; continue; }
          if ((x > 0 && frontier[i - 1]) || (x < R - 1 && frontier[i + 1]) ||
              (y > 0 && frontier[i - R]) || (y < R - 1 && frontier[i + R]) ||
              (z > 0 && frontier[i - R * R]) || (z < R - 1 && frontier[i + R * R])) next[i] = 1;
        }
      }
    }
    frontier = next;
  }
  for (let i = 0; i < solid.length; i += 1) keep[i] = solid[i] === 1 || (solid[i] === 2 && frontier[i]) ? 1 : 0;
  return keep;
}

// The handle is a thin loop: at voxel resolution the mask union turns it into a
// blob, so build it as real geometry instead. Its direction comes from the top-down
// footprint's bump, its height span and reach from the side views' handle masks.
export function handleParams(views, top, extent = 1) {
  const sp = views.map((v) => splitHandle({ m: v.mask || v.m, w: v.w, h: v.h }));
  let minY = 1e9, maxY = -1e9, reach = 0;
  views.forEach((v, i) => {
    const h = sp[i].handle;
    for (let y = 0; y < v.h; y += 1) {
      for (let x = 0; x < v.w; x += 1) {
        if (!h[y * v.w + x]) continue;
        const wy = (1 - y / (v.h - 1) - 0.5) * extent;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        const dx = (x / (v.w - 1) - 0.5) * extent;
        const d = Math.abs(dx) - (sp[i].half / v.w) * extent;
        if (d > reach) reach = d;
      }
    }
  });
  let theta = 0;
  if (top) {
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < top.h; y += 1) {
      for (let x = 0; x < top.w; x += 1) {
        if (top.m[y * top.w + x]) { sx += x; sy += y; n += 1; }
      }
    }
    const cx = n ? sx / n : top.w / 2;
    const cy = n ? sy / n : top.h / 2;
    let best = -1, bx = cx, by = cy;
    for (let y = 0; y < top.h; y += 1) {
      for (let x = 0; x < top.w; x += 1) {
        if (!top.m[y * top.w + x]) continue;
        const d = (x - cx) ** 2 + (y - cy) ** 2;
        if (d > best) { best = d; bx = x; by = y; }
      }
    }
    theta = Math.atan2(by - cy, bx - cx);
  }
  const bodyHalf = sp.reduce((a, s) => a + s.half / s.w, 0) / sp.length * extent;
  return {
    theta,
    bodyRadius: bodyHalf,
    reach: Math.max(0.03, reach),
    spanY: Math.max(0.08, maxY - minY),
    centerY: (minY + maxY) / 2,
  };
}

export function torusGeometry(p, seg = 22, tubeSeg = 10) {
  const a = Math.max(0.05, (p.spanY / 2) * 0.85);
  const r = Math.max(0.012, Math.min(a * 0.34, p.reach * 0.75));
  const ux = Math.cos(p.theta), uz = Math.sin(p.theta);
  const cx = ux * (p.bodyRadius * 0.88 + a * 0.12), cz = uz * (p.bodyRadius * 0.88 + a * 0.12);
  const positions = [], normals = [], uvs = [], indices = [];
  for (let i = 0; i <= seg; i += 1) {
    const phi = (i / seg) * Math.PI * 2;
    const ox = Math.cos(phi), oy = Math.sin(phi);
    for (let j = 0; j <= tubeSeg; j += 1) {
      const psi = (j / tubeSeg) * Math.PI * 2;
      positions.push(
        cx + ux * a * ox + ux * r * Math.cos(psi),
        p.centerY + a * oy + r * Math.sin(psi),
        cz + uz * a * ox + uz * r * Math.cos(psi)
      );
      normals.push(ux * ox * Math.cos(psi), Math.sin(psi), uz * ox * Math.cos(psi));
      uvs.push(i / seg, j / tubeSeg);
    }
  }
  const row = tubeSeg + 1;
  for (let i = 0; i < seg; i += 1) {
    for (let j = 0; j < tubeSeg; j += 1) {
      const a0 = i * row + j, b0 = (i + 1) * row + j;
      indices.push(a0, b0, a0 + 1, b0, b0 + 1, a0 + 1);
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices };
}

export function appendGeometry(mesh, extra) {
  const pos = new Float32Array(mesh.positions.length + extra.positions.length);
  pos.set(mesh.positions, 0); pos.set(extra.positions, mesh.positions.length);
  const nor = new Float32Array(mesh.normals.length + extra.normals.length);
  nor.set(mesh.normals, 0); nor.set(extra.normals, mesh.normals.length);
  const uv = new Float32Array(mesh.uvs.length + extra.uvs.length);
  uv.set(mesh.uvs, 0); uv.set(extra.uvs, mesh.uvs.length);
  const base = mesh.positions.length / 3;
  const idx = new Uint32Array(mesh.indices.length + extra.indices.length);
  idx.set(mesh.indices, 0);
  for (let i = 0; i < extra.indices.length; i += 1) idx[mesh.indices.length + i] = extra.indices[i] + base;
  return { positions: pos, normals: nor, uvs: uv, indices: idx };
}

// Handle parameters from the top-down photo alone: the footprint's bump gives the
// direction, the median radius gives the body, the extra radius gives the reach.
export function handleParamsFromTop(top, extent = 1) {
  if (!top || !top.m) return { theta: 0, bodyRadius: extent * 0.18, reach: extent * 0.08, spanY: 0.6 * extent, centerY: 0 };
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < top.h; y += 1) {
    for (let x = 0; x < top.w; x += 1) {
      if (top.m[y * top.w + x]) { sx += x; sy += y; n += 1; }
    }
  }
  const cx = n ? sx / n : top.w / 2;
  const cy = n ? sy / n : top.h / 2;
  const bins = 72;
  const maxR = new Float64Array(bins);
  for (let y = 0; y < top.h; y += 1) {
    for (let x = 0; x < top.w; x += 1) {
      if (!top.m[y * top.w + x]) continue;
      const dx = x - cx, dy = y - cy;
      const r = Math.hypot(dx, dy);
      let b = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (Math.PI * 2)) * bins);
      if (b < 0) b = 0;
      if (b >= bins) b = bins - 1;
      if (r > maxR[b]) maxR[b] = r;
    }
  }
  const radii = Array.from(maxR).filter((r) => r > 0).sort((a, b) => a - b);
  if (!radii.length) return { theta: 0, bodyRadius: extent * 0.18, reach: extent * 0.08, spanY: 0.6 * extent, centerY: 0 };
  const bodyRpx = radii[Math.floor(radii.length * 0.35)];
  const maxRpx = radii[radii.length - 1];
  let bestBin = 0, bestVal = -1;
  for (let i = 0; i < bins; i += 1) if (maxR[i] > bestVal) { bestVal = maxR[i]; bestBin = i; }
  const theta = ((bestBin + 0.5) / bins) * Math.PI * 2 - Math.PI;
  const scale = extent / top.w;
  return {
    theta,
    bodyRadius: bodyRpx * scale,
    reach: Math.max(0.02 * extent, (maxRpx - bodyRpx) * scale),
    spanY: 0.62 * extent,
    centerY: 0,
  };
}

// Laplacian smoothing that leaves silhouette edges alone: vertices on an open
// boundary (an edge used by only one triangle) stay put, interior vertices drift
// toward their neighbours. This removes the staircase bands from the voxel carve
// without rounding off the outline the photos agree on.
export function smoothMesh(mesh, opts = {}) {
  // Taubin smoothing (lambda / mu alternating): removes the staircase bands from
  // the voxel carve without the volume loss plain Laplacian gives. Vertices on an
  // open boundary (an edge used by only one triangle) stay put so the silhouette
  // the photos agree on is not rounded away.
  const rounds = opts.rounds === undefined ? 6 : opts.rounds;
  const lambda = opts.lambda === undefined ? 0.5 : opts.lambda;
  const mu = opts.mu === undefined ? -0.53 : opts.mu;
  const pos = Float32Array.from(mesh.positions);
  const idx = mesh.indices;
  const n = pos.length / 3;
  const edgeCount = new Uint8Array(n);
  const neighbours = Array.from({ length: n }, () => []);
  const seen = new Set();
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i], b = idx[i + 1], c = idx[i + 2];
    const tri = [a, b, c];
    for (let e = 0; e < 3; e += 1) {
      const u = tri[e], v = tri[(e + 1) % 3];
      const key = u < v ? u * n + v : v * n + u;
      if (seen.has(key)) continue;
      seen.add(key);
      edgeCount[u] += 1;
      edgeCount[v] += 1;
      neighbours[u].push(v);
      neighbours[v].push(u);
    }
  }
  // Taubin is volume preserving, so the whole surface can move: pinning every
  // open-boundary vertex leaves most of the carved shell rigid and the bands stay
  const fixed = new Uint8Array(n);
  const pass = (factor) => {
    const next = Float32Array.from(pos);
    for (let i = 0; i < n; i += 1) {
      if (fixed[i]) continue;
      const nb = neighbours[i];
      if (!nb.length) continue;
      let sx = 0, sy = 0, sz = 0;
      for (let k = 0; k < nb.length; k += 1) {
        const j = nb[k];
        sx += pos[j * 3]; sy += pos[j * 3 + 1]; sz += pos[j * 3 + 2];
      }
      const inv = 1 / nb.length;
      const i3 = i * 3;
      next[i3] = pos[i3] + ((sx * inv) - pos[i3]) * factor;
      next[i3 + 1] = pos[i3 + 1] + ((sy * inv) - pos[i3 + 1]) * factor;
      next[i3 + 2] = pos[i3 + 2] + ((sz * inv) - pos[i3 + 2]) * factor;
    }
    pos.set(next);
  };
  for (let r = 0; r < rounds; r += 1) { pass(lambda); pass(mu); }
  return { positions: pos, normals: mesh.normals, uvs: mesh.uvs, indices: mesh.indices };
}

// The carve builds with Y as the vertical axis. If the finished mesh is clearly
// wider than it is tall it came out on its side, so stand it up and re-centre.
export function upright(mesh) {
  const pos = mesh.positions;
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, minZ = 1e9, maxZ = -1e9;
  for (let i = 0; i < pos.length; i += 3) {
    minX = Math.min(minX, pos[i]); maxX = Math.max(maxX, pos[i]);
    minY = Math.min(minY, pos[i + 1]); maxY = Math.max(maxY, pos[i + 1]);
    minZ = Math.min(minZ, pos[i + 2]); maxZ = Math.max(maxZ, pos[i + 2]);
  }
  const w = maxX - minX, h = maxY - minY, d = maxZ - minZ;
  let out = pos;
  if (h < 0.75 * Math.max(w, d)) {
    // rotate -90 degrees about X: y -> -z, z -> y
    out = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 3) {
      out[i] = pos[i];
      out[i + 1] = pos[i + 2];
      out[i + 2] = -pos[i + 1];
    }
  }
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < out.length; i += 3) { cx += out[i]; cy += out[i + 1]; cz += out[i + 2]; }
  const k = out.length / 3;
  cx /= k; cz /= k;
  let lo = 1e9, hi = -1e9;
  for (let i = 1; i < out.length; i += 3) { lo = Math.min(lo, out[i]); hi = Math.max(hi, out[i]); }
  const shift = -(lo + hi) / 2;
  for (let i = 0; i < out.length; i += 3) {
    out[i] -= cx;
    out[i + 1] += shift;
    out[i + 2] -= cz;
  }
  return { positions: out, normals: mesh.normals, uvs: mesh.uvs, indices: mesh.indices };
}

// Carving leaves a few floating slivers around the rim. Keep only the biggest
// connected blob of solid voxels so nothing detached survives into the mesh.
export function largestComponent(solid, R) {
  const seen = new Uint8Array(R * R * R);
  const stack = new Int32Array(R * R * R);
  let best = -1, bestSize = 0;
  for (let s = 0; s < solid.length; s += 1) {
    if (!solid[s] || seen[s]) continue;
    let top = 0, size = 0;
    stack[top++] = s; seen[s] = 1;
    const members = [];
    while (top) {
      const v = stack[--top];
      members.push(v); size += 1;
      const z = (v / (R * R)) | 0, rem = v - z * R * R, y = (rem / R) | 0, x = rem - y * R;
      const push = (nx, ny, nz) => {
        if (nx < 0 || ny < 0 || nz < 0 || nx >= R || ny >= R || nz >= R) return;
        const ni = (nz * R + ny) * R + nx;
        if (!solid[ni] || seen[ni]) return;
        seen[ni] = 1; stack[top++] = ni;
      };
      push(x + 1, y, z); push(x - 1, y, z);
      push(x, y + 1, z); push(x, y - 1, z);
      push(x, y, z + 1); push(x, y, z - 1);
    }
    if (size > bestSize) { bestSize = size; best = s; }
    if (size < bestSize) for (const v of members) if (v !== best) { /* keep, decided later */ }
  }
  // second pass: mark everything not in the biggest blob as empty
  const out = new Uint8Array(solid.length);
  if (best < 0) return solid;
  const seen2 = new Uint8Array(R * R * R);
  let top = 0;
  stack[top++] = best; seen2[best] = 1;
  while (top) {
    const v = stack[--top];
    out[v] = 1;
    const z = (v / (R * R)) | 0, rem = v - z * R * R, y = (rem / R) | 0, x = rem - y * R;
    const push = (nx, ny, nz) => {
      if (nx < 0 || ny < 0 || nz < 0 || nx >= R || ny >= R || nz >= R) return;
      const ni = (nz * R + ny) * R + nx;
      if (!solid[ni] || seen2[ni]) return;
      seen2[ni] = 1; stack[top++] = ni;
    };
    push(x + 1, y, z); push(x - 1, y, z);
    push(x, y + 1, z); push(x, y - 1, z);
    push(x, y, z + 1); push(x, y, z - 1);
  }
  return out;
}

// A few voxel corners survive as thin fins or spikes (usually at the rim). Any
// vertex that sits far outside its neighbours' average is pulled back onto it.
export function despike(mesh, opts = {}) {
  const rounds = opts.rounds === undefined ? 3 : opts.rounds;
  const pos = Float32Array.from(mesh.positions);
  const idx = mesh.indices;
  const n = pos.length / 3;
  const neighbours = Array.from({ length: n }, () => []);
  const seen = new Set();
  let edgeSum = 0, edgeN = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const tri = [idx[i], idx[i + 1], idx[i + 2]];
    for (let e = 0; e < 3; e += 1) {
      const u = tri[e], v = tri[(e + 1) % 3];
      const key = u < v ? u * n + v : v * n + u;
      if (seen.has(key)) continue;
      seen.add(key);
      neighbours[u].push(v);
      neighbours[v].push(u);
      const d = Math.hypot(pos[u * 3] - pos[v * 3], pos[u * 3 + 1] - pos[v * 3 + 1], pos[u * 3 + 2] - pos[v * 3 + 2]);
      edgeSum += d; edgeN += 1;
    }
  }
  const meanEdge = edgeN ? edgeSum / edgeN : 0.01;
  const limit = meanEdge * (opts.limit === undefined ? 2.2 : opts.limit);
  for (let r = 0; r < rounds; r += 1) {
    const next = Float32Array.from(pos);
    for (let i = 0; i < n; i += 1) {
      const nb = neighbours[i];
      if (nb.length < 2) continue;
      let sx = 0, sy = 0, sz = 0;
      for (const j of nb) { sx += pos[j * 3]; sy += pos[j * 3 + 1]; sz += pos[j * 3 + 2]; }
      const inv = 1 / nb.length;
      const mx = sx * inv, my = sy * inv, mz = sz * inv;
      const d = Math.hypot(pos[i * 3] - mx, pos[i * 3 + 1] - my, pos[i * 3 + 2] - mz);
      if (d > limit) {
        next[i * 3] = mx; next[i * 3 + 1] = my; next[i * 3 + 2] = mz;
      }
    }
    pos.set(next);
  }
  return { positions: pos, normals: mesh.normals, uvs: mesh.uvs, indices: mesh.indices };
}

// Revolve a side silhouette around the vertical axis. Intersecting several
// silhouettes on a voxel grid always leaves the jagged edges of every photo in
// the surface; a lathe takes one clean profile and produces a smooth body by
// construction, which is what a mug (a solid of revolution) wants.
export function latheBody(mask, opts = {}) {
  const extent = opts.extent === undefined ? 1 : opts.extent;
  const segments = opts.segments || 64;
  const m = mask.m, w = mask.w, h = mask.h;
  // horizontal centre of the silhouette, so the profile radius is measured from
  // the axis the object actually turns around
  let lo = w, hi = -1, top = h, bot = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!m[y * w + x]) continue;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
      if (y < top) top = y;
      if (y > bot) bot = y;
    }
  }
  if (hi < lo) return { positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0), indices: new Uint32Array(0) };
  const cx = (lo + hi + 1) / 2;
  const rows = [];
  for (let y = top; y <= bot; y += 1) {
    let minx = w, maxx = -1;
    for (let x = 0; x < w; x += 1) {
      if (!m[y * w + x]) continue;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
    }
    if (maxx < minx) continue;
    // half the row's own width: a handle stub on one side cannot drag the profile
    // out of round the way a shared centre would
    const rpx = (maxx - minx + 1) / 2;
    rows.push({ y, r: rpx / Math.max(1, bot - top + 1) * extent });
  }
  if (rows.length < 3) return { positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0), indices: new Uint32Array(0) };
  // thin protrusions (a handle top, a reflection, a bit of background) would
  // revolve into a spike; keep only the rows that are actually body-wide
  const maxR = Math.max(...rows.map((r) => r.r));
  const wide = rows.map((r) => r.r >= maxR * 0.55);
  let peak = 0;
  rows.forEach((r, i) => { if (r.r === maxR) peak = i; });
  let a0 = peak, b0 = peak;
  while (a0 > 0 && wide[a0 - 1]) a0 -= 1;
  while (b0 < rows.length - 1 && wide[b0 + 1]) b0 += 1;
  rows.splice(0, rows.length, ...rows.slice(a0, b0 + 1));
  top = rows[0].y; bot = rows[rows.length - 1].y;
  // gentle 3-tap smoothing of the profile removes the pixel steps before revolve
  const smooth = opts.profileSmooth === undefined ? 2 : opts.profileSmooth;
  for (let pass = 0; pass < smooth; pass += 1) {
    const next = rows.map((r) => r.r);
    for (let i = 1; i < rows.length - 1; i += 1) next[i] = (rows[i - 1].r + rows[i].r * 2 + rows[i + 1].r) / 4;
    rows.forEach((r, i) => { r.r = next[i]; });
  }
  // a mug body is close to a straight cylinder: the photo's rim lip and foot would
  // otherwise revolve into a collar and a base ring, which reads as a thermos
  // A low-pass over the radius curve removes the photo's rim lip and foot ring
  // (sharp steps) while a gentle bulge survives, so a mug comes out as a clean
  // cylinder and a vase keeps its belly - no per-object tuning needed.
  const lowPass = opts.profileLowPass === undefined ? 26 : opts.profileLowPass;
  for (let pass = 0; pass < lowPass; pass += 1) {
    const next = rows.map((r) => r.r);
    for (let i = 1; i < rows.length - 1; i += 1) next[i] = (rows[i - 1].r + rows[i].r * 2 + rows[i + 1].r) / 4;
    rows.forEach((r, i) => { r.r = next[i]; });
  }
  if (opts.hardStraighten) {
    // a handle is the one clear signal that this is a mug, and a mug's wall is a
    // cylinder: flatten to the median so a cut-out handle cannot leave a waist
    const sorted = rows.map((r) => r.r).sort((x, y) => x - y);
    const median = sorted[Math.floor(sorted.length / 2)];
    rows.forEach((r, i) => {
      const t = i / Math.max(1, rows.length - 1);
      r.r = median * (0.985 + 0.03 * t);
    });
  }
  if (opts.straighten !== false) {
    const n = rows.length;
    const edge = Math.max(1, Math.round(n * 0.06));
    const topRef = rows[Math.min(n - 1, edge)].r;
    const botRef = rows[Math.max(0, n - 1 - edge)].r;
    for (let i = 0; i < edge; i += 1) {
      const k = 1 - i / edge;
      rows[i].r = rows[i].r * (1 - k * 0.8) + topRef * (k * 0.8);
      const j = n - 1 - i;
      rows[j].r = rows[j].r * (1 - k * 0.8) + botRef * (k * 0.8);
    }
  }
  const yOf = (row) => extent * 0.5 - ((row.y + 0.5 - top) / (bot - top + 1)) * extent;
  const positions = [], uvs = [], indices = [];
  const ringStart = [];
  for (let i = 0; i < rows.length; i += 1) {
    ringStart.push(positions.length / 3);
    const y = yOf(rows[i]);
    const r = Math.max(rows[i].r, extent * 0.004);
    for (let j = 0; j <= segments; j += 1) {
      const a = (j / segments) * Math.PI * 2;
      positions.push(Math.cos(a) * r, y, Math.sin(a) * r);
      uvs.push(j / segments, i / (rows.length - 1));
    }
  }
  const per = segments + 1;
  for (let i = 0; i < rows.length - 1; i += 1) {
    for (let j = 0; j < segments; j += 1) {
      const a = ringStart[i] + j, b = ringStart[i] + j + 1;
      const c = ringStart[i + 1] + j + 1, d = ringStart[i + 1] + j;
      indices.push(a, d, c, a, c, b);
    }
  }
  // flat caps so the mesh is closed and the GLB reader has no holes to fill
  const cap = (ringIndex, up) => {
    const y = yOf(rows[ringIndex]);
    const centre = positions.length / 3;
    positions.push(0, y, 0);
    uvs.push(0.5, 0.5);
    for (let j = 0; j < segments; j += 1) {
      const a = ringStart[ringIndex] + j, b = ringStart[ringIndex] + j + 1;
      if (up) indices.push(centre, a, b);
      else indices.push(centre, b, a);
    }
  };
  cap(rows.length - 1, false);
  // an opening instead of a lid: a rim ring, a short inner wall, and a floor a
  // little below the rim, so the top reads as a cup you can pour into
  const topY = yOf(rows[0]);
  const rTop = rows[0].r;
  const rimIn = rTop * 0.84;
  const depth = Math.min(0.16, extent * 0.16);
  const addRing = (y, r) => {
    const start = positions.length / 3;
    for (let j = 0; j <= segments; j += 1) {
      const a2 = (j / segments) * Math.PI * 2;
      positions.push(Math.cos(a2) * r, y, Math.sin(a2) * r);
      uvs.push(j / segments, 0.5);
    }
    return start;
  };
  const rimB = addRing(topY - 0.006, rimIn);
  const floor = addRing(topY - depth, rimIn * 0.96);
  const outerTop = ringStart[0];
  for (let j = 0; j < segments; j += 1) {
    // rim annulus (faces up)
    indices.push(outerTop + j, rimB + j, rimB + j + 1, outerTop + j, rimB + j + 1, outerTop + j + 1);
    // inner wall (faces inward)
    indices.push(rimB + j, floor + j, floor + j + 1, rimB + j, floor + j + 1, rimB + j + 1);
  }
  const fc = positions.length / 3;
  positions.push(0, topY - depth, 0);
  uvs.push(0.5, 0.5);
  for (let j = 0; j < segments; j += 1) indices.push(fc, floor + j + 1, floor + j);
  // normals from face normals
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3, ib = indices[i + 1] * 3, ic = indices[i + 2] * 3;
    const e1x = positions[ib] - positions[ia], e1y = positions[ib + 1] - positions[ia + 1], e1z = positions[ib + 2] - positions[ia + 2];
    const e2x = positions[ic] - positions[ia], e2y = positions[ic + 1] - positions[ia + 1], e2z = positions[ic + 2] - positions[ia + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l;
  }
  return {
    positions: new Float32Array(positions),
    normals,
    uvs: new Float32Array(uvs),
    // writeGlb reads typedArray.buffer: a plain Array here breaks the export
    indices: new Uint32Array(indices),
    radius: Math.max(...rows.map((r) => r.r)),
  };
}

// A mug handle built directly: a vertical ring standing in the XY plane at the
// body's side, overlapping the wall slightly so it reads as one piece. The
// generic torus helper guesses its plane from a footprint and kept coming out
// edge-on or sunk into the body.
export function mugHandle(bodyRadius, opts = {}) {
  const rx = opts.rx === undefined ? 0.17 : opts.rx;
  const ry = opts.ry === undefined ? 0.34 : opts.ry;
  const tube = opts.tube === undefined ? 0.04 : opts.tube;
  const seg = opts.seg || 56;
  const tubeSeg = opts.tubeSeg || 12;
  // the ring's inner edge sits just inside the wall so both ends weld to the body
  const cx = bodyRadius + rx - (opts.overlap === undefined ? 0.035 : opts.overlap);
  const cy = opts.centerY === undefined ? 0 : opts.centerY;
  const positions = [], uvs = [], indices = [];
  for (let i = 0; i <= seg; i += 1) {
    const u = (i / seg) * Math.PI * 2;
    const cu = Math.cos(u), su = Math.sin(u);
    // outward radial direction of the ellipse at this angle
    const nx = cu / Math.max(rx, 1e-6), ny = su / Math.max(ry, 1e-6);
    const nl = Math.hypot(nx, ny) || 1;
    for (let j = 0; j <= tubeSeg; j += 1) {
      const v = (j / tubeSeg) * Math.PI * 2;
      const cv = Math.cos(v), sv = Math.sin(v);
      positions.push(
        cx + rx * cu + tube * cv * (nx / nl),
        cy + ry * su + tube * cv * (ny / nl),
        tube * sv
      );
      uvs.push(i / seg, j / tubeSeg);
    }
  }
  const per = tubeSeg + 1;
  for (let i = 0; i < seg; i += 1) {
    for (let j = 0; j < tubeSeg; j += 1) {
      const a = i * per + j, b = i * per + j + 1, c = (i + 1) * per + j + 1, d = (i + 1) * per + j;
      indices.push(a, d, c, a, c, b);
    }
  }
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3, ib = indices[i + 1] * 3, ic = indices[i + 2] * 3;
    const e1x = positions[ib] - positions[ia], e1y = positions[ib + 1] - positions[ia + 1], e1z = positions[ib + 2] - positions[ia + 2];
    const e2x = positions[ic] - positions[ia], e2y = positions[ic + 1] - positions[ia + 1], e2z = positions[ic + 2] - positions[ia + 2];
    const nx2 = e1y * e2z - e1z * e2y, ny2 = e1z * e2x - e1x * e2z, nz2 = e1x * e2y - e1y * e2x;
    normals[ia] += nx2; normals[ia + 1] += ny2; normals[ia + 2] += nz2;
    normals[ib] += nx2; normals[ib + 1] += ny2; normals[ib + 2] += nz2;
    normals[ic] += nx2; normals[ic + 1] += ny2; normals[ic + 2] += nz2;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l;
  }
  return { positions: new Float32Array(positions), normals, uvs: new Float32Array(uvs), indices: new Uint32Array(indices) };
}

// Map a depth map into the same normalised frame a mask was mapped into, using the
// identical row statistics, so depth and silhouette line up pixel for pixel.
export function normalizeDepthShared(masks, depths, S, opts = {}) {
  const targetW = opts.targetW || Math.round(S * 0.72);
  const stats = masks.map((src) => {
    let maxy = -1; let maxW = 0;
    const rows = [];
    for (let y = 0; y < src.h; y += 1) {
      let lo = 1e9; let hi = -1e9;
      for (let x = 0; x < src.w; x += 1) {
        if (!src.m[y * src.w + x]) continue;
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
      const w = hi >= lo ? hi - lo + 1 : 0;
      rows.push(w ? [lo, hi, (lo + hi) / 2, w] : null);
      if (w) { if (y > maxy) maxy = y; if (w > maxW) maxW = w; }
    }
    const mid = rows.slice(Math.floor(rows.length * 0.35), Math.floor(rows.length * 0.7)).filter(Boolean);
    const cx = mid.length ? mid.reduce((a, r) => a + r[2], 0) / mid.length : src.w / 2;
    return { maxy, maxW: Math.max(1, maxW), cx };
  });
  const scale = targetW / (stats.reduce((a, s) => a + s.maxW, 0) / stats.length);
  return masks.map((src, i) => {
    const st = stats[i];
    const d = depths[i];
    const out = new Uint8Array(S * S).fill(128);
    if (!d || !d.data) return out;
    for (let y = 0; y < S; y += 1) {
      const sy = Math.round(st.maxy - (S - 1 - y) / scale);
      if (sy < 0 || sy >= d.h) continue;
      for (let x = 0; x < S; x += 1) {
        const sx = Math.round(st.cx + (x - S / 2) / scale);
        if (sx < 0 || sx >= d.w) continue;
        const px = Math.min(d.w - 1, Math.max(0, Math.round(sx * d.w / src.w)));
        const py = Math.min(d.h - 1, Math.max(0, Math.round(sy * d.h / src.h)));
        out[y * S + x] = d.data[py * d.w + px];
      }
    }
    return out;
  });
}
