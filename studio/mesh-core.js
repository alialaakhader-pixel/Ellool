// Lite3D Pro - mesh core (pure JS, runs in a Web Worker)
//
// A single photo becomes a closed shell: a front surface driven by the depth
// map, a flat back plate, and a side wall that stitches the two along the
// silhouette. Rim vertices keep their own depth (they are NOT pushed back to
// the back plane) so the front surface stays smooth right up to the cut, and
// the wall is a short, clean band instead of a stretched sheet.

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function blur(src, w, h, passes) {
  let a = src;
  let b = new Float32Array(src.length);
  for (let p = 0; p < passes; p += 1) {
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        let sum = 0;
        let count = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            sum += a[ny * w + nx];
            count += 1;
          }
        }
        b[i] = sum / count;
      }
    }
    const swap = a;
    a = b;
    b = swap;
  }
  return a;
}

// background = the far part of the depth map; keep the largest connected blob only.
function depthMask(depth, w, h, pct) {
  let min = 255;
  let max = 0;
  for (let i = 0; i < depth.length; i += 1) {
    if (depth[i] < min) min = depth[i];
    if (depth[i] > max) max = depth[i];
  }
  const cut = min + (max - min) * pct;
  const keep = new Uint8Array(w * h);
  for (let i = 0; i < depth.length; i += 1) keep[i] = depth[i] > cut ? 1 : 0;

  const label = new Int32Array(w * h).fill(-1);
  const stack = [];
  let bestLabel = -1;
  let bestSize = 0;
  let current = 0;
  for (let start = 0; start < keep.length; start += 1) {
    if (!keep[start] || label[start] !== -1) continue;
    let size = 0;
    label[start] = current;
    stack.push(start);
    while (stack.length) {
      const index = stack.pop();
      size += 1;
      const x = index % w;
      const y = (index - x) / w;
      const neighbours = [
        x > 0 ? index - 1 : -1,
        x < w - 1 ? index + 1 : -1,
        y > 0 ? index - w : -1,
        y < h - 1 ? index + w : -1,
      ];
      for (const next of neighbours) {
        if (next < 0 || !keep[next] || label[next] !== -1) continue;
        label[next] = current;
        stack.push(next);
      }
    }
    if (size > bestSize) {
      bestSize = size;
      bestLabel = current;
    }
    current += 1;
  }
  if (bestLabel < 0) return new Uint8Array(w * h).fill(255);

  const subject = new Uint8Array(w * h);
  for (let i = 0; i < label.length; i += 1) subject[i] = label[i] === bestLabel ? 1 : 0;

  const outside = new Uint8Array(w * h);
  const queue = [];
  for (let x = 0; x < w; x += 1) {
    for (const index of [x, (h - 1) * w + x]) {
      if (!subject[index] && !outside[index]) {
        outside[index] = 1;
        queue.push(index);
      }
    }
  }
  for (let y = 0; y < h; y += 1) {
    for (const index of [y * w, y * w + w - 1]) {
      if (!subject[index] && !outside[index]) {
        outside[index] = 1;
        queue.push(index);
      }
    }
  }
  while (queue.length) {
    const index = queue.pop();
    const x = index % w;
    const y = (index - x) / w;
    const neighbours = [
      x > 0 ? index - 1 : -1,
      x < w - 1 ? index + 1 : -1,
      y > 0 ? index - w : -1,
      y < h - 1 ? index + w : -1,
    ];
    for (const next of neighbours) {
      if (next < 0 || subject[next] || outside[next]) continue;
      outside[next] = 1;
      queue.push(next);
    }
  }
  const filled = new Uint8Array(w * h);
  for (let i = 0; i < filled.length; i += 1) filled[i] = outside[i] ? 0 : 255;

  // open: erode then dilate, to drop specks and smooth the rim
  const eroded = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!filled[i]) continue;
      const edge =
        x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        !filled[i - 1] || !filled[i + 1] || !filled[i - w] || !filled[i + w];
      eroded[i] = edge ? 0 : 255;
    }
  }
  const dilated = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (eroded[i]) {
        dilated[i] = 255;
        continue;
      }
      const near =
        (x > 0 && eroded[i - 1]) || (x < w - 1 && eroded[i + 1]) ||
        (y > 0 && eroded[i - w]) || (y < h - 1 && eroded[i + w]);
      dilated[i] = near ? 255 : 0;
    }
  }
  return dilated;
}

function sampleField(src, sw, sh, u, v, scale = 1) {
  const sx = clamp(u * (sw - 1), 0, sw - 1);
  const sy = clamp((1 - v) * (sh - 1), 0, sh - 1);
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(sw - 1, x0 + 1);
  const y1 = Math.min(sh - 1, y0 + 1);
  const fx = sx - x0;
  const fy = sy - y0;
  const top = src[y0 * sw + x0] * (1 - fx) + src[y0 * sw + x1] * fx;
  const bottom = src[y1 * sw + x0] * (1 - fx) + src[y1 * sw + x1] * fx;
  return (top * (1 - fy) + bottom * fy) / scale;
}

function buildMesh(depth, dw, dh, mask, strength, smooth, segments, bevel = 0.05, frameBevel = 0.22) {
  const N = segments;
  const size = N + 1;
  const field = new Float32Array(size * size);
  const maskField = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = x / N;
      const v = y / N;
      const i = y * size + x;
      field[i] = sampleField(depth, dw, dh, u, v, 255);
      maskField[i] = mask ? sampleField(mask, dw, dh, u, v, 255) : 1;
    }
  }
  const blurred = blur(field, size, size, Math.round(smooth));

  const inside = new Uint8Array(size * size);
  for (let i = 0; i < maskField.length; i += 1) inside[i] = maskField[i] > 0.5 ? 1 : 0;

  // a cell is part of the surface only when all four corners are inside
  const filled = new Uint8Array(N * N);
  const used = new Uint8Array(size * size);
  for (let y = 0; y < N; y += 1) {
    for (let x = 0; x < N; x += 1) {
      const a = y * size + x;
      const b = a + 1;
      const c = a + size;
      const d = c + 1;
      if (!inside[a] || !inside[b] || !inside[c] || !inside[d]) continue;
      filled[y * N + x] = 1;
      used[a] = 1; used[b] = 1; used[c] = 1; used[d] = 1;
    }
  }

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < blurred.length; i += 1) {
    if (!used[i]) continue;
    if (blurred[i] < min) min = blurred[i];
    if (blurred[i] > max) max = blurred[i];
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 1e-6) {
    min = 0;
    max = 1;
  }
  const span = max - min;
  const aspect = dw / dh;

  // raw depth per vertex
  const zRaw = new Float32Array(size * size);
  let zMin = Infinity;
  for (let i = 0; i < blurred.length; i += 1) {
    if (!used[i]) continue;
    const value = clamp((blurred[i] - min) / span, 0, 1);
    zRaw[i] = (value - 0.5) * strength + 0.08 * strength;
    if (zRaw[i] < zMin) zMin = zRaw[i];
  }
  if (!Number.isFinite(zMin)) zMin = 0;
  const lip = Math.max(0.02 * strength, 0.006);
  // back plate sits just behind the lowest point of the surface: a thin, solid slab
  const backZ = zMin - lip;

  // Distance (in cells) from the silhouette. Where the photo cuts the subject
  // off (frame edge, a hard depth step) the surface curls back into the base
  // over a few cells instead of dropping as a single tall wall.
  const K = Math.max(3, Math.round(N * bevel));
  const KF = Math.max(K, Math.round(N * frameBevel));
  const dist = new Int32Array(size * size).fill(-1);
  const queue = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = y * size + x;
      if (!used[i]) continue;
      const edge =
        x === 0 || y === 0 || x === size - 1 || y === size - 1 ||
        !used[i - 1] || !used[i + 1] || !used[i - size] || !used[i + size];
      if (edge) {
        dist[i] = 0;
        queue.push(i);
      }
    }
  }
  // distance from the photo frame, where the subject is cut off rather than
  // ending on its own silhouette
  const frameDist = new Int32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      frameDist[y * size + x] = Math.min(x, y, size - 1 - x, size - 1 - y);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head];
    const d = dist[i];
    if (d >= K) continue;
    const x = i % size;
    const y = (i - x) / size;
    const neighbours = [
      x > 0 ? i - 1 : -1,
      x < size - 1 ? i + 1 : -1,
      y > 0 ? i - size : -1,
      y < size - 1 ? i + size : -1,
    ];
    for (const next of neighbours) {
      if (next < 0 || !used[next] || dist[next] !== -1) continue;
      dist[next] = d + 1;
      queue.push(next);
    }
  }

  const zf = new Float32Array(size * size);
  for (let i = 0; i < zRaw.length; i += 1) {
    if (!used[i]) continue;
    const d = dist[i] < 0 ? K : dist[i];
    const tMask = clamp(d / K, 0, 1);
    const tFrame = clamp(frameDist[i] / KF, 0, 1);
    const t = Math.min(tMask, tFrame);
    const s = t * t * (3 - 2 * t);
    zf[i] = zMin * (1 - s) + zRaw[i] * s;
  }

  const positions = [];
  const uvs = [];
  const frontMap = new Int32Array(size * size).fill(-1);
  const backMap = new Int32Array(size * size).fill(-1);
  const vertex = (map, i, z) => {
    if (map[i] < 0) {
      const x = i % size;
      const y = (i - x) / size;
      map[i] = positions.length / 3;
      positions.push((x / N - 0.5) * aspect, y / N - 0.5, z);
      uvs.push(x / N, y / N);
    }
    return map[i];
  };

  const indices = [];

  // front surface (+Z)
  for (let y = 0; y < N; y += 1) {
    for (let x = 0; x < N; x += 1) {
      if (!filled[y * N + x]) continue;
      const a = y * size + x;
      const b = a + 1;
      const c = a + size;
      const d = c + 1;
      const ia = vertex(frontMap, a, zf[a]);
      const ib = vertex(frontMap, b, zf[b]);
      const ic = vertex(frontMap, c, zf[c]);
      const id = vertex(frontMap, d, zf[d]);
      indices.push(ia, ib, ic, ib, id, ic);
    }
  }

  // back plate (-Z)
  for (let y = 0; y < N; y += 1) {
    for (let x = 0; x < N; x += 1) {
      if (!filled[y * N + x]) continue;
      const a = y * size + x;
      const b = a + 1;
      const c = a + size;
      const d = c + 1;
      const ia = vertex(backMap, a, backZ);
      const ib = vertex(backMap, b, backZ);
      const ic = vertex(backMap, c, backZ);
      const id = vertex(backMap, d, backZ);
      indices.push(ia, ic, ib, ib, ic, id);
    }
  }

  // side wall: every cell edge whose neighbour cell is empty
  const isFilled = (x, y) => x >= 0 && y >= 0 && x < N && y < N && filled[y * N + x] === 1;
  const quad = (g0, g1, flip) => {
    const f0 = vertex(frontMap, g0, zf[g0]);
    const f1 = vertex(frontMap, g1, zf[g1]);
    const b0 = vertex(backMap, g0, backZ);
    const b1 = vertex(backMap, g1, backZ);
    if (flip) indices.push(f0, b1, f1, f0, b0, b1);
    else indices.push(f0, f1, b1, f0, b1, b0);
  };
  for (let y = 0; y < N; y += 1) {
    for (let x = 0; x < N; x += 1) {
      if (!filled[y * N + x]) continue;
      const a = y * size + x;
      if (!isFilled(x, y + 1)) quad(a + size, a + size + 1, false); // top edge, +Y
      if (!isFilled(x, y - 1)) quad(a, a + 1, true); // bottom edge, -Y
      if (!isFilled(x - 1, y)) quad(a, a + size, false); // left edge, -X
      if (!isFilled(x + 1, y)) quad(a + 1, a + size + 1, true); // right edge, +X
    }
  }

  // normals (area weighted)
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t] * 3;
    const ib = indices[t + 1] * 3;
    const ic = indices[t + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= length;
    normals[i + 1] /= length;
    normals[i + 2] /= length;
  }

  return {
    positions: new Float32Array(positions),
    normals,
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
  };
}


export { clamp, blur, depthMask, sampleField, buildMesh };
