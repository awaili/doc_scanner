/**
 * scanner.js — Zero-dependency client-side document detection, perspective
 * rectification, and scan enhancement engine.
 *
 * Pipeline:
 *  1. Downscaled paper likelihood map (lum - 1.65*chroma) + Otsu threshold
 *  2. Erosion -> largest connected component -> dilation -> flood-fill holes
 *  3. Sequential RANSAC + TLS line fitting for 4 dominant sides
 *  4. Full-res sub-pixel edge refinement for BOTH printed frame outer edge
 *     (certificates) and true outer white-paper edge (plain sheets)
 *  5. 8-DOF homography DLT + Catmull-Rom bicubic inverse warp + out-of-frame
 *     corner extension along the parallel frame axis
 *  6. Tile-based illumination normalization + smoothstep white-paper cleanup
 *     + color-preserving levels + 3x3 unsharp mask
 */
(function (global) {
  'use strict';

  const A4_RATIO = 297 / 210;
  const LETTER_RATIO = 11 / 8.5;

  // ---------- Basic geometry ----------

  function lineFromTwoPoints(p1, p2) {
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return null;
    const a = -dy / len;
    const b = dx / len;
    return { a, b, c: -(a * p1.x + b * p1.y) };
  }

  function lineDist(l, p) {
    return Math.abs(l.a * p.x + l.b * p.y + l.c);
  }

  function lineSignedDist(l, p) {
    return l.a * p.x + l.b * p.y + l.c;
  }

  function intersectLines(l1, l2) {
    const det = l1.a * l2.b - l2.a * l1.b;
    if (Math.abs(det) < 1e-9) return null;
    return {
      x: (l1.b * l2.c - l2.b * l1.c) / det,
      y: (l2.a * l1.c - l1.a * l2.c) / det
    };
  }

  function fitLineTLS(pts) {
    const n = pts.length;
    if (n < 2) return null;
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += pts[i].x; my += pts[i].y; }
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      const dx = pts[i].x - mx;
      const dy = pts[i].y - my;
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
    }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const a = -Math.sin(theta);
    const b = Math.cos(theta);
    return { a, b, c: -(a * mx + b * my) };
  }

  function makeRNG(seed) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s;
    };
  }

  function fitLineRANSAC(pts, threshold, iterations, seed) {
    if (pts.length < 10) return null;
    const next = makeRNG(seed || 42);
    let bestLine = null, bestCount = 0, bestScore = -Infinity;
    const n = pts.length;
    for (let it = 0; it < (iterations || 600); it++) {
      const i1 = next() % n;
      const i2 = next() % n;
      if (i1 === i2) continue;
      const p1 = pts[i1], p2 = pts[i2];
      if (Math.hypot(p2.x - p1.x, p2.y - p1.y) < 15) continue;
      const cand = lineFromTwoPoints(p1, p2);
      if (!cand) continue;
      let count = 0, score = 0;
      for (let i = 0; i < n; i++) {
        const d = lineDist(cand, pts[i]);
        if (d < threshold) {
          count++;
          score += 1 - (d / threshold) * 0.5;
        }
      }
      if (score > bestScore) {
        bestScore = score; bestCount = count; bestLine = cand;
      }
    }
    if (!bestLine || bestCount < 8) return null;
    let line = bestLine;
    let inliers = [];
    for (let pass = 0; pass < 3; pass++) {
      const t = pass === 0 ? threshold : threshold * 0.75;
      inliers = [];
      for (let i = 0; i < n; i++) {
        if (lineDist(line, pts[i]) < t) inliers.push(pts[i]);
      }
      if (inliers.length >= 8) {
        const ref = fitLineTLS(inliers);
        if (ref) line = ref;
      }
    }
    return { line, inliers };
  }

  // ---------- Homography & aspect ratio ----------

  function solveLinearSystem(A_in, b_in) {
    const n = b_in.length;
    const A = A_in.map(row => row.slice());
    const b = b_in.slice();
    for (let col = 0; col < n; col++) {
      let maxRow = col, maxVal = Math.abs(A[col][col]);
      for (let r = col + 1; r < n; r++) {
        const v = Math.abs(A[r][col]);
        if (v > maxVal) { maxVal = v; maxRow = r; }
      }
      if (maxVal < 1e-12) return null;
      if (maxRow !== col) {
        [A[col], A[maxRow]] = [A[maxRow], A[col]];
        [b[col], b[maxRow]] = [b[maxRow], b[col]];
      }
      const pivot = A[col][col];
      for (let r = col + 1; r < n; r++) {
        const factor = A[r][col] / pivot;
        if (factor === 0) continue;
        for (let c = col; c < n; c++) A[r][c] -= factor * A[col][c];
        b[r] -= factor * b[col];
      }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
      let sum = b[r];
      for (let c = r + 1; c < n; c++) sum -= A[r][c] * x[c];
      x[r] = sum / A[r][r];
    }
    return x;
  }

  function computeHomography(src, dst) {
    const A = new Array(8);
    const b = new Array(8);
    for (let i = 0; i < 4; i++) {
      const sx = src[i].x, sy = src[i].y;
      const dx = dst[i].x, dy = dst[i].y;
      A[i * 2] = [sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy];
      b[i * 2] = dx;
      A[i * 2 + 1] = [0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy];
      b[i * 2 + 1] = dy;
    }
    const h = solveLinearSystem(A, b);
    if (!h) return null;
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function estimateTrueAspectRatio(corners, cx, cy) {
    const [tl, tr, br, bl] = corners;
    const to3 = p => [p.x - cx, p.y - cy, 1];
    const cross = (a, b) => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0]
    ];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const m1 = to3(tl), m2 = to3(tr), m3 = to3(bl), m4 = to3(br);
    const d2 = dot(cross(m2, m4), m3);
    const d3 = dot(cross(m3, m4), m2);
    if (Math.abs(d2) < 1e-9 || Math.abs(d3) < 1e-9) return null;
    const k2 = dot(cross(m1, m4), m3) / d2;
    const k3 = dot(cross(m1, m4), m2) / d3;
    const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
    const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
    if (Math.abs(n2[2] * n3[2]) < 1e-9) return null;
    const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    if (!Number.isFinite(f2) || f2 <= 100) return null;
    const ratio = Math.sqrt(
      (n3[0] * n3[0] + n3[1] * n3[1] + f2 * n3[2] * n3[2]) /
      (n2[0] * n2[0] + n2[1] * n2[1] + f2 * n2[2] * n2[2])
    );
    if (!Number.isFinite(ratio) || ratio < 0.3 || ratio > 3.5) return null;
    return ratio;
  }

  function orderQuad(pts) {
    // Order arbitrary 4 points as TL, TR, BR, BL
    const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
    const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
    const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    // Find top-left (smallest x + y)
    let tlIdx = 0, bestSum = Infinity;
    for (let i = 0; i < 4; i++) {
      const s = sorted[i].x + sorted[i].y;
      if (s < bestSum) { bestSum = s; tlIdx = i; }
    }
    return [0, 1, 2, 3].map(k => sorted[(tlIdx + k) % 4]);
  }

  function quadAspectRatio(corners, imgW, imgH) {
    const vp = estimateTrueAspectRatio(corners, imgW * 0.5, imgH * 0.5);
    const wTop = Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y);
    const wBot = Math.hypot(corners[2].x - corners[3].x, corners[2].y - corners[3].y);
    const hLeft = Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y);
    const hRight = Math.hypot(corners[2].x - corners[1].x, corners[2].y - corners[1].y);
    const naive = Math.max(hLeft, hRight) / Math.max(1, Math.max(wTop, wBot));
    return vp || naive;
  }

  // ---------- Step 1: Detection ----------

  function paperScore(r, g, b) {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    return lum - 1.65 * (maxC - minC);
  }

  function otsuThreshold(values, minVal, maxVal) {
    const bins = 256;
    const hist = new Int32Array(bins);
    const span = maxVal - minVal;
    const inv = (bins - 1) / span;
    for (let i = 0; i < values.length; i++) {
      let b = ((values[i] - minVal) * inv) | 0;
      if (b < 0) b = 0; else if (b >= bins) b = bins - 1;
      hist[b]++;
    }
    const total = values.length;
    let sumAll = 0;
    for (let i = 0; i < bins; i++) sumAll += i * hist[i];
    let sumB = 0, wB = 0, maxVar = -1, bestT = 128;
    for (let i = 0; i < bins; i++) {
      wB += hist[i];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += i * hist[i];
      const mB = sumB / wB;
      const mF = (sumAll - sumB) / wF;
      const varB = wB * wF * (mB - mF) * (mB - mF);
      if (varB > maxVar) { maxVar = varB; bestT = i; }
    }
    return minVal + (bestT / (bins - 1)) * span;
  }

  function detectDocument(imgData) {
    const W = imgData.width, H = imgData.height, data = imgData.data;
    const scale = Math.max(2, Math.round(Math.min(W, H) / 270));
    const sw = Math.floor(W / scale);
    const sh = Math.floor(H / scale);
    const total = sw * sh;

    const scores = new Float32Array(total);
    const lums = new Float32Array(total);
    const sats = new Float32Array(total);
    const invArea = 1 / (scale * scale);

    for (let sy = 0; sy < sh; sy++) {
      for (let sx = 0; sx < sw; sx++) {
        let rS = 0, gS = 0, bS = 0;
        const y0 = sy * scale, x0 = sx * scale;
        for (let dy = 0; dy < scale; dy++) {
          let idx = ((y0 + dy) * W + x0) * 4;
          for (let dx = 0; dx < scale; dx++) {
            rS += data[idx]; gS += data[idx + 1]; bS += data[idx + 2];
            idx += 4;
          }
        }
        const r = rS * invArea, g = gS * invArea, b = bS * invArea;
        const k = sy * sw + sx;
        scores[k] = paperScore(r, g, b);
        lums[k] = 0.299 * r + 0.587 * g + 0.114 * b;
        const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
        sats[k] = maxC > 1 ? (maxC - minC) / maxC : 0;
      }
    }

    const thresh = otsuThreshold(scores, -100, 255);
    const mask = new Uint8Array(total);
    for (let k = 0; k < total; k++) {
      if (scores[k] > thresh && lums[k] > 95 && sats[k] < 0.26) mask[k] = 1;
    }

    // Erode 3x3
    const eroded = new Uint8Array(total);
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        let ok = 1;
        for (let dy = -1; dy <= 1 && ok; dy++) {
          const row = (y + dy) * sw;
          for (let dx = -1; dx <= 1; dx++) {
            if (mask[row + x + dx] === 0) { ok = 0; break; }
          }
        }
        eroded[y * sw + x] = ok;
      }
    }

    // Largest connected component (BFS)
    const visited = new Int32Array(total);
    const queue = new Int32Array(total);
    let bestLabel = 0, bestArea = 0, curLabel = 0;
    for (let k = 0; k < total; k++) {
      if (eroded[k] === 1 && visited[k] === 0) {
        curLabel++;
        visited[k] = curLabel;
        let head = 0, tail = 0;
        queue[tail++] = k;
        while (head < tail) {
          const p = queue[head++];
          const px = p % sw, py = (p - px) / sw;
          if (px > 0 && eroded[p - 1] === 1 && visited[p - 1] === 0) { visited[p - 1] = curLabel; queue[tail++] = p - 1; }
          if (px < sw - 1 && eroded[p + 1] === 1 && visited[p + 1] === 0) { visited[p + 1] = curLabel; queue[tail++] = p + 1; }
          if (py > 0 && eroded[p - sw] === 1 && visited[p - sw] === 0) { visited[p - sw] = curLabel; queue[tail++] = p - sw; }
          if (py < sh - 1 && eroded[p + sw] === 1 && visited[p + sw] === 0) { visited[p + sw] = curLabel; queue[tail++] = p + sw; }
        }
        if (tail > bestArea) { bestArea = tail; bestLabel = curLabel; }
      }
    }

    const fallbackQuad = () => {
      const mx = W * 0.06, my = H * 0.06;
      const c = [
        { x: mx, y: my }, { x: W - mx, y: my },
        { x: W - mx, y: H - my }, { x: mx, y: H - my }
      ];
      return {
        frameCorners: c, paperCorners: c, frameFound: false,
        frameInliers: [], paperInliers: [],
        recommendedMode: 'paper', estimatedRatio: H / W,
        componentPct: 0
      };
    };

    if (bestArea < total * 0.08) return fallbackQuad();

    // Dilate 3x3 back
    const comp = new Uint8Array(total);
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        let any = 0;
        for (let dy = -1; dy <= 1 && !any; dy++) {
          const row = (y + dy) * sw;
          for (let dx = -1; dx <= 1; dx++) {
            if (visited[row + x + dx] === bestLabel) { any = 1; break; }
          }
        }
        comp[y * sw + x] = any;
      }
    }

    // Exterior flood-fill to fill interior holes (text, borders, stamps)
    const exterior = new Uint8Array(total);
    let head = 0, tail = 0;
    const pushExt = (x, y) => {
      const k = y * sw + x;
      if (comp[k] === 0 && exterior[k] === 0) { exterior[k] = 1; queue[tail++] = k; }
    };
    for (let x = 0; x < sw; x++) { pushExt(x, 0); pushExt(x, sh - 1); }
    for (let y = 0; y < sh; y++) { pushExt(0, y); pushExt(sw - 1, y); }
    while (head < tail) {
      const p = queue[head++];
      const px = p % sw, py = (p - px) / sw;
      if (px > 0) pushExt(px - 1, py);
      if (px < sw - 1) pushExt(px + 1, py);
      if (py > 0) pushExt(px, py - 1);
      if (py < sh - 1) pushExt(px, py + 1);
    }
    const filled = new Uint8Array(total);
    for (let k = 0; k < total; k++) if (exterior[k] === 0) filled[k] = 1;

    // Boundary points
    const boundaryPts = [];
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const k = y * sw + x;
        if (filled[k] === 1 && (filled[k - 1] === 0 || filled[k + 1] === 0 || filled[k - sw] === 0 || filled[k + sw] === 0)) {
          boundaryPts.push({ x: (x + 0.5) * scale, y: (y + 0.5) * scale });
        }
      }
    }

    if (boundaryPts.length < 40) return fallbackQuad();

    // Extreme-point fallback quad from mask boundary
    const extremeQuad = () => {
      let tl = boundaryPts[0], tr = boundaryPts[0], br = boundaryPts[0], bl = boundaryPts[0];
      for (const p of boundaryPts) {
        if (p.x + p.y < tl.x + tl.y) tl = p;
        if (p.x - p.y > tr.x - tr.y) tr = p;
        if (p.x + p.y > br.x + br.y) br = p;
        if (p.x - p.y < bl.x - bl.y) bl = p;
      }
      return [tl, tr, br, bl];
    };

    // Sequential RANSAC for 4 dominant straight sides
    let remaining = boundaryPts;
    const rawLines = [];
    for (let i = 0; i < 4; i++) {
      const res = fitLineRANSAC(remaining, scale * 2.5, 650, 100 + i * 37);
      if (!res) break;
      rawLines.push(res.line);
      const cut = scale * 3.5;
      remaining = remaining.filter(p => lineDist(res.line, p) >= cut);
    }

    if (rawLines.length < 4) {
      const q = extremeQuad();
      return {
        frameCorners: q, paperCorners: q, frameFound: false,
        frameInliers: [], paperInliers: [],
        recommendedMode: 'paper', estimatedRatio: quadAspectRatio(q, W, H),
        componentPct: (bestArea / total) * 100
      };
    }

    let cx = 0, cy = 0;
    for (const p of boundaryPts) { cx += p.x; cy += p.y; }
    cx /= boundaryPts.length; cy /= boundaryPts.length;
    const center = { x: cx, y: cy };

    const horiz = [], vert = [];
    for (const l of rawLines) {
      if (Math.abs(l.b) > Math.abs(l.a)) horiz.push(l); else vert.push(l);
    }
    if (horiz.length !== 2 || vert.length !== 2) {
      const q = extremeQuad();
      return {
        frameCorners: q, paperCorners: q, frameFound: false,
        frameInliers: [], paperInliers: [],
        recommendedMode: 'paper', estimatedRatio: quadAspectRatio(q, W, H),
        componentPct: (bestArea / total) * 100
      };
    }

    const yAtX = (l, x) => -(l.a * x + l.c) / l.b;
    const xAtY = (l, y) => -(l.b * y + l.c) / l.a;
    const topC = yAtX(horiz[0], cx) < yAtX(horiz[1], cx) ? horiz[0] : horiz[1];
    const botC = yAtX(horiz[0], cx) < yAtX(horiz[1], cx) ? horiz[1] : horiz[0];
    const leftC = xAtY(vert[0], cy) < xAtY(vert[1], cy) ? vert[0] : vert[1];
    const rightC = xAtY(vert[0], cy) < xAtY(vert[1], cy) ? vert[1] : vert[0];

    const outNormal = l => (lineSignedDist(l, center) > 0 ? { x: -l.a, y: -l.b } : { x: l.a, y: l.b });

    const scoreAt = (fx, fy) => {
      const x = Math.max(0, Math.min(W - 1, Math.round(fx)));
      const y = Math.max(0, Math.min(H - 1, Math.round(fy)));
      const i = (y * W + x) * 4;
      return paperScore(data[i], data[i + 1], data[i + 2]);
    };

    const maxScan = Math.round(Math.max(90, Math.min(W, H) * 0.10));

    function refineSide(pStart, pEnd, outN, samples) {
      const framePts = [];
      const paperPts = [];
      const trim = 0.08;
      const minOff = -16, maxOff = maxScan;
      const len = maxOff - minOff + 1;
      const prof = new Float32Array(len);

      for (let s = 0; s < samples; s++) {
        const t = trim + (1 - 2 * trim) * s / (samples - 1);
        const bx = pStart.x + (pEnd.x - pStart.x) * t;
        const by = pStart.y + (pEnd.y - pStart.y) * t;

        for (let k = 0; k < len; k++) {
          const off = minOff + k;
          prof[k] = scoreAt(bx + outN.x * off, by + outN.y * off);
        }

        // White -> printed frame drop near coarse mask edge
        let dropIdx = -1, bestDrop = -Infinity;
        const dropLimit = Math.min(len - 3, 18 - minOff);
        for (let k = 2; k < dropLimit; k++) {
          const inside = (prof[k - 2] + prof[k - 1]) * 0.5;
          const outside = (prof[k + 1] + prof[k + 2]) * 0.5;
          const d = inside - outside;
          if (d > bestDrop) { bestDrop = d; dropIdx = k; }
        }

        // Frame -> outer white margin rise
        let frameOutIdx = -1;
        if (dropIdx >= 0 && bestDrop > 25) {
          let bestRise = -Infinity;
          const sEnd = Math.min(len - 3, dropIdx + Math.round(Math.min(W, H) * 0.045));
          for (let k = dropIdx + 5; k < sEnd; k++) {
            const inside = (prof[k - 2] + prof[k - 1]) * 0.5;
            const outside = (prof[k + 1] + prof[k + 2]) * 0.5;
            const rise = outside - inside;
            if (rise > bestRise) { bestRise = rise; frameOutIdx = k; }
          }
          if (frameOutIdx >= 0 && bestRise > 25) {
            let off = minOff + frameOutIdx;
            if (frameOutIdx >= 3 && frameOutIdx < len - 3) {
              const gL = (prof[frameOutIdx - 1] + prof[frameOutIdx]) * 0.5 - (prof[frameOutIdx - 3] + prof[frameOutIdx - 2]) * 0.5;
              const gC = bestRise;
              const gR = (prof[frameOutIdx + 2] + prof[frameOutIdx + 3]) * 0.5 - (prof[frameOutIdx] + prof[frameOutIdx + 1]) * 0.5;
              const denom = gL - 2 * gC + gR;
              if (Math.abs(denom) > 1e-6) off += Math.max(-0.5, Math.min(0.5, 0.5 * (gL - gR) / denom));
            }
            framePts.push({ x: bx + outN.x * off, y: by + outN.y * off });
          }
        }

        // Outer white paper -> desk background drop
        const searchStart = Math.max(frameOutIdx > 0 ? frameOutIdx + 8 : Math.max(8, -minOff - 6), 4);
        if (searchStart < len - 3) {
          let bestPaperDrop = -Infinity, paperIdx = -1;
          for (let k = searchStart; k < len - 3; k++) {
            const inside = (prof[k - 2] + prof[k - 1]) * 0.5;
            const outside = (prof[k + 1] + prof[k + 2]) * 0.5;
            const d = inside - outside;
            if (d > bestPaperDrop && inside > 95 && outside < 90) {
              bestPaperDrop = d; paperIdx = k;
            }
          }
          if (paperIdx >= 0 && bestPaperDrop > 28) {
            const off = minOff + paperIdx;
            paperPts.push({ x: bx + outN.x * off, y: by + outN.y * off });
          } else if (frameOutIdx < 0 && dropIdx >= 0 && bestDrop > 30) {
            // Plain paper without a frame: the first drop IS the outer paper edge
            paperPts.push({ x: bx + outN.x * (minOff + dropIdx), y: by + outN.y * (minOff + dropIdx) });
          }
        }
      }

      const fallbackLine = lineFromTwoPoints(pStart, pEnd);
      const frameRes = fitLineRANSAC(framePts, 3.2, 500, 555);
      const paperRes = fitLineRANSAC(paperPts, 4.5, 500, 888);
      return {
        frameLine: frameRes ? frameRes.line : fallbackLine,
        frameInliers: frameRes ? frameRes.inliers : [],
        paperLine: paperRes ? paperRes.line : (frameRes ? frameRes.line : fallbackLine),
        paperInliers: paperRes ? paperRes.inliers : []
      };
    }

    const cTL = intersectLines(topC, leftC);
    const cTR = intersectLines(topC, rightC);
    const cBR = intersectLines(botC, rightC);
    const cBL = intersectLines(botC, leftC);
    if (!cTL || !cTR || !cBR || !cBL) {
      const q = extremeQuad();
      return {
        frameCorners: q, paperCorners: q, frameFound: false,
        frameInliers: [], paperInliers: [],
        recommendedMode: 'paper', estimatedRatio: quadAspectRatio(q, W, H),
        componentPct: (bestArea / total) * 100
      };
    }

    const samples = 110;
    const topR = refineSide(cTL, cTR, outNormal(topC), samples);
    const rightR = refineSide(cTR, cBR, outNormal(rightC), samples);
    const botR = refineSide(cBL, cBR, outNormal(botC), samples);
    const leftR = refineSide(cTL, cBL, outNormal(leftC), samples);

    const frameCounts = [
      topR.frameInliers.length, rightR.frameInliers.length,
      botR.frameInliers.length, leftR.frameInliers.length
    ];
    const minFrameCount = Math.min(...frameCounts);
    const frameFound = minFrameCount >= 40;

    const frameCorners = orderQuad([
      intersectLines(topR.frameLine, leftR.frameLine) || cTL,
      intersectLines(topR.frameLine, rightR.frameLine) || cTR,
      intersectLines(botR.frameLine, rightR.frameLine) || cBR,
      intersectLines(botR.frameLine, leftR.frameLine) || cBL
    ]);
    const paperCorners = orderQuad([
      intersectLines(topR.paperLine, leftR.paperLine) || cTL,
      intersectLines(topR.paperLine, rightR.paperLine) || cTR,
      intersectLines(botR.paperLine, rightR.paperLine) || cBR,
      intersectLines(botR.paperLine, leftR.paperLine) || cBL
    ]);

    const active = frameFound ? frameCorners : paperCorners;
    return {
      frameCorners,
      paperCorners,
      frameFound,
      frameCounts,
      paperCounts: [
        topR.paperInliers.length, rightR.paperInliers.length,
        botR.paperInliers.length, leftR.paperInliers.length
      ],
      frameInliers: [topR.frameInliers, rightR.frameInliers, botR.frameInliers, leftR.frameInliers],
      paperInliers: [topR.paperInliers, rightR.paperInliers, botR.paperInliers, leftR.paperInliers],
      recommendedMode: frameFound ? 'frame' : 'paper',
      estimatedRatio: quadAspectRatio(active, W, H),
      componentPct: (bestArea / total) * 100
    };
  }

  // ---------- Step 2: Perspective warp (Catmull-Rom bicubic) ----------

  function cubicWeight(t) {
    const a = t < 0 ? -t : t;
    if (a <= 1) return 1.5 * a * a * a - 2.5 * a * a + 1;
    if (a < 2) return -0.5 * a * a * a + 2.5 * a * a - 4 * a + 2;
    return 0;
  }

  function warpPerspective(srcImgData, corners, opts) {
    const outW = opts.outW;
    const outH = opts.outH;
    const marginXFrac = opts.marginX || 0;
    const marginYFrac = opts.marginY || 0;
    const whiteMargin = Boolean(opts.whiteMargin);

    const mx = outW * marginXFrac;
    const my = outH * marginYFrac;
    const dstQuad = [
      { x: mx, y: my },
      { x: outW - 1 - mx, y: my },
      { x: outW - 1 - mx, y: outH - 1 - my },
      { x: mx, y: outH - 1 - my }
    ];
    const Hinv = computeHomography(dstQuad, corners);
    const out = new ImageData(outW, outH);
    const od = out.data;
    if (!Hinv) return out;

    const sw = srcImgData.width, sh = srcImgData.height, sd = srcImgData.data;
    const h0 = Hinv[0], h1 = Hinv[1], h2 = Hinv[2];
    const h3 = Hinv[3], h4 = Hinv[4], h5 = Hinv[5];
    const h6 = Hinv[6], h7 = Hinv[7], h8 = Hinv[8];
    const rightBound = outW - 1 - mx;
    const botBound = outH - 1 - my;

    for (let v = 0; v < outH; v++) {
      const outsideY = whiteMargin && (v < my || v > botBound);
      const rowBase = v * outW * 4;
      for (let u = 0; u < outW; u++) {
        const idx = rowBase + u * 4;
        if (outsideY || (whiteMargin && (u < mx || u > rightBound))) {
          od[idx] = 255; od[idx + 1] = 255; od[idx + 2] = 255; od[idx + 3] = 255;
          continue;
        }
        const w = h6 * u + h7 * v + h8;
        let sx = (h0 * u + h1 * v + h2) / w;
        let sy = (h3 * u + h4 * v + h5) / w;

        // Out-of-bounds corner reconstruction along parallel frame axis
        if (sx < 0 || sx > sw - 1 || sy < 0 || sy > sh - 1) {
          const dL = u - mx, dR = rightBound - u;
          const dT = v - my, dB = botBound - v;
          const alongV = Math.min(dL, dR) <= Math.min(dT, dB);
          const stepV = dB < dT ? -2 : 2;
          const stepU = dR < dL ? -2 : 2;
          let uu = u, vv = v;
          for (let it = 0; it < 260; it++) {
            if (alongV) vv += stepV; else uu += stepU;
            const ww = h6 * uu + h7 * vv + h8;
            sx = (h0 * uu + h1 * vv + h2) / ww;
            sy = (h3 * uu + h4 * vv + h5) / ww;
            if (sx >= 4 && sx <= sw - 5 && sy >= 4 && sy <= sh - 5) break;
          }
        }

        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const fx = sx - x0, fy = sy - y0;
        const wx0 = cubicWeight(-1 - fx), wx1 = cubicWeight(-fx), wx2 = cubicWeight(1 - fx), wx3 = cubicWeight(2 - fx);

        let r = 0, g = 0, b = 0;
        for (let j = -1; j <= 2; j++) {
          const wy = cubicWeight(j - fy);
          let syi = y0 + j;
          if (syi < 0) syi = 0; else if (syi >= sh) syi = sh - 1;
          const sRow = syi * sw * 4;
          let rr = 0, gg = 0, bb = 0;
          for (let i = -1; i <= 2; i++) {
            let sxi = x0 + i;
            if (sxi < 0) sxi = 0; else if (sxi >= sw) sxi = sw - 1;
            const si = sRow + sxi * 4;
            const wt = i === -1 ? wx0 : (i === 0 ? wx1 : (i === 1 ? wx2 : wx3));
            rr += sd[si] * wt; gg += sd[si + 1] * wt; bb += sd[si + 2] * wt;
          }
          r += rr * wy; g += gg * wy; b += bb * wy;
        }
        od[idx] = r < 0 ? 0 : (r > 255 ? 255 : (r + 0.5) | 0);
        od[idx + 1] = g < 0 ? 0 : (g > 255 ? 255 : (g + 0.5) | 0);
        od[idx + 2] = b < 0 ? 0 : (b > 255 ? 255 : (b + 0.5) | 0);
        od[idx + 3] = 255;
      }
    }
    return out;
  }

  // ---------- Step 3: Illumination-normalized scan enhancement ----------

  function estimateBackground(imgData, tile) {
    const w = imgData.width, h = imgData.height, d = imgData.data;
    const gw = Math.max(4, Math.ceil(w / tile));
    const gh = Math.max(4, Math.ceil(h / tile));
    const bgR = new Float32Array(gw * gh).fill(-1);
    const bgG = new Float32Array(gw * gh).fill(-1);
    const bgB = new Float32Array(gw * gh).fill(-1);

    const lumVals = [], rVals = [], gVals = [], bVals = [];
    for (let gy = 0; gy < gh; gy++) {
      const y0 = Math.floor(gy * h / gh), y1 = Math.floor((gy + 1) * h / gh);
      for (let gx = 0; gx < gw; gx++) {
        const x0 = Math.floor(gx * w / gw), x1 = Math.floor((gx + 1) * w / gw);
        lumVals.length = 0; rVals.length = 0; gVals.length = 0; bVals.length = 0;
        for (let y = y0; y < y1; y += 2) {
          for (let x = x0; x < x1; x += 2) {
            const i = (y * w + x) * 4;
            const r = d[i], g = d[i + 1], b = d[i + 2];
            const chroma = Math.max(r, g, b) - Math.min(r, g, b);
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (chroma < 30 && lum > 100 && lum < 248) {
              lumVals.push(lum); rVals.push(r); gVals.push(g); bVals.push(b);
            }
          }
        }
        if (lumVals.length >= 10) {
          const sorted = lumVals.slice().sort((a, b) => a - b);
          const lo = sorted[Math.floor(sorted.length * 0.60)];
          const hi = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.90))];
          let sr = 0, sg = 0, sb = 0, sc = 0;
          for (let k = 0; k < lumVals.length; k++) {
            if (lumVals[k] >= lo && lumVals[k] <= hi) {
              sr += rVals[k]; sg += gVals[k]; sb += bVals[k]; sc++;
            }
          }
          if (sc > 0) {
            const gi = gy * gw + gx;
            bgR[gi] = sr / sc; bgG[gi] = sg / sc; bgB[gi] = sb / sc;
          }
        }
      }
    }

    // Fill empty tiles from nearest valid tile
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const gi = gy * gw + gx;
        if (bgR[gi] < 0) {
          let bestD = 1e9, rr = 220, gg = 220, bb = 220;
          for (let ny = 0; ny < gh; ny++) {
            for (let nx = 0; nx < gw; nx++) {
              const ni = ny * gw + nx;
              if (bgR[ni] >= 0) {
                const dist = (nx - gx) * (nx - gx) + (ny - gy) * (ny - gy);
                if (dist < bestD) { bestD = dist; rr = bgR[ni]; gg = bgG[ni]; bb = bgB[ni]; }
              }
            }
          }
          bgR[gi] = rr; bgG[gi] = gg; bgB[gi] = bb;
        }
      }
    }

    const blurGrid = (arr, rad) => {
      const tmp = new Float32Array(gw * gh);
      const out = new Float32Array(gw * gh);
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          let sum = 0, cnt = 0;
          for (let dx = -rad; dx <= rad; dx++) {
            const nx = Math.max(0, Math.min(gw - 1, x + dx));
            sum += arr[y * gw + nx]; cnt++;
          }
          tmp[y * gw + x] = sum / cnt;
        }
      }
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          let sum = 0, cnt = 0;
          for (let dy = -rad; dy <= rad; dy++) {
            const ny = Math.max(0, Math.min(gh - 1, y + dy));
            sum += tmp[ny * gw + x]; cnt++;
          }
          out[y * gw + x] = sum / cnt;
        }
      }
      return out;
    };

    return {
      gw, gh,
      r: blurGrid(blurGrid(bgR, 1), 1),
      g: blurGrid(blurGrid(bgG, 1), 1),
      b: blurGrid(blurGrid(bgB, 1), 1)
    };
  }

  /**
   * Robust illumination estimator that handles BOTH deep shadows (lum ~35)
   * AND blown-out glare hotspots (lum ~255), while ignoring solid colored
   * stamps, borders, and photos via neutral-chroma filtering + iterative diffusion.
   */
  function estimateBackgroundUnrestricted(imgData, tile) {
    const w = imgData.width, h = imgData.height, d = imgData.data;
    const gw = Math.max(4, Math.ceil(w / tile));
    const gh = Math.max(4, Math.ceil(h / tile));
    const count = gw * gh;
    const bgR = new Float32Array(count).fill(-1);
    const bgG = new Float32Array(count).fill(-1);
    const bgB = new Float32Array(count).fill(-1);
    const valid = new Uint8Array(count);

    const lums = [], rs = [], gs = [], bs = [];
    for (let gy = 0; gy < gh; gy++) {
      const y0 = Math.floor(gy * h / gh), y1 = Math.floor((gy + 1) * h / gh);
      for (let gx = 0; gx < gw; gx++) {
        const x0 = Math.floor(gx * w / gw), x1 = Math.floor((gx + 1) * w / gw);
        lums.length = 0; rs.length = 0; gs.length = 0; bs.length = 0;
        let totalSampled = 0;
        for (let y = y0; y < y1; y += 2) {
          for (let x = x0; x < x1; x += 2) {
            totalSampled++;
            const i = (y * w + x) * 4;
            const r = d[i], g = d[i + 1], b = d[i + 2];
            // Skip synthetic pure-white outer margin added by frame warp
            if (r === 255 && g === 255 && b === 255) continue;
            const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
            const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
            const chroma = maxC - minC;
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            // Allow ALL paper brightnesses (even deep shadow lum=28 and glare lum=254)
            // Keep chroma threshold loose in bright/shadow extremes where WB shifts tint slightly
            const chromaCap = lum < 95 ? 48 : 38;
            if (chroma <= chromaCap && lum >= 24) {
              lums.push(lum); rs.push(r); gs.push(g); bs.push(b);
            }
          }
        }
        if (lums.length >= Math.max(8, totalSampled * 0.14)) {
          const sorted = lums.slice().sort((a, b) => a - b);
          // Upper-percentile (78%-94%) isolates paper background even when text/lines fill half the tile
          const lo = sorted[Math.floor(sorted.length * 0.76)];
          const hi = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.94))];
          let sr = 0, sg = 0, sb = 0, sc = 0;
          for (let k = 0; k < lums.length; k++) {
            if (lums[k] >= lo && lums[k] <= hi) {
              sr += rs[k]; sg += gs[k]; sb += bs[k]; sc++;
            }
          }
          if (sc > 0) {
            const gi = gy * gw + gx;
            bgR[gi] = sr / sc; bgG[gi] = sg / sc; bgB[gi] = sb / sc;
            valid[gi] = 1;
          }
        }
      }
    }

    // Also include tiles that are solid glare (255,255,255) surrounded by bright pixels (>230)
    // and inpaint any invalid (dark stamp/border/photo) tiles via smooth neighbor diffusion.
    let globalR = 200, globalG = 200, globalB = 200, gCnt = 0;
    let sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < count; i++) {
      if (valid[i]) { sr += bgR[i]; sg += bgG[i]; sb += bgB[i]; gCnt++; }
    }
    if (gCnt > 0) { globalR = sr / gCnt; globalG = sg / gCnt; globalB = sb / gCnt; }

    // Seed invalid tiles via nearest valid tile first
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const gi = gy * gw + gx;
        if (!valid[gi]) {
          let bestD = 1e9, rr = globalR, gg = globalG, bb = globalB;
          for (let ny = Math.max(0, gy - 6); ny <= Math.min(gh - 1, gy + 6); ny++) {
            for (let nx = Math.max(0, gx - 6); nx <= Math.min(gw - 1, gx + 6); nx++) {
              const ni = ny * gw + nx;
              if (valid[ni]) {
                const dist = (nx - gx) * (nx - gx) + (ny - gy) * (ny - gy);
                if (dist < bestD) { bestD = dist; rr = bgR[ni]; gg = bgG[ni]; bb = bgB[ni]; }
              }
            }
          }
          bgR[gi] = rr; bgG[gi] = gg; bgB[gi] = bb;
        }
      }
    }

    // Gentle iterative diffusion smooths tile seams without erasing real shadow edges
    const smoothOnce = arr => {
      const out = new Float32Array(count);
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          let sum = 0, wsum = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = Math.max(0, Math.min(gh - 1, y + dy));
            for (let dx = -1; dx <= 1; dx++) {
              const nx = Math.max(0, Math.min(gw - 1, x + dx));
              const wt = (dx === 0 && dy === 0) ? 4 : (dx === 0 || dy === 0 ? 2 : 1);
              sum += arr[ny * gw + nx] * wt;
              wsum += wt;
            }
          }
          out[y * gw + x] = sum / wsum;
        }
      }
      return out;
    };

    // Single gentle smoothing pass keeps tile seams invisible while hugging sharp shadow edges tightly
    let rF = smoothOnce(bgR), gF = smoothOnce(bgG), bF = smoothOnce(bgB);

    // Clamp outlier dip inside any huge solid dark region using 3x3 max-neighbor guard:
    // true paper illumination shouldn't plunge drastically below surrounding paper tiles on a single tile
    const raiseDarkPits = arr => {
      const out = new Float32Array(count);
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          const ci = y * gw + x;
          let sum = 0, cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = Math.max(0, Math.min(gh - 1, y + dy));
            for (let dx = -1; dx <= 1; dx++) {
              const nx = Math.max(0, Math.min(gw - 1, x + dx));
              sum += arr[ny * gw + nx]; cnt++;
            }
          }
          const avg = sum / cnt;
          // If a single tile dipped >15% below local average (likely dark logo/stamp), pull it up
          out[ci] = (!valid[ci] && arr[ci] < avg * 0.85) ? avg : arr[ci];
        }
      }
      return out;
    };

    return {
      gw, gh,
      r: raiseDarkPits(rF),
      g: raiseDarkPits(gF),
      b: raiseDarkPits(bF),
      globalR, globalG, globalB
    };
  }

  /**
   * Intelligent Auto Exposure, Shadow & Glare Equalizer, Local White Balance & Clarity.
   * Built specifically for harsh uneven phone lighting (dark shadow half + blown glare spot):
   *  - Unrestricted per-channel illumination map (tracks lum 24..254 seamlessly)
   *  - Dual-scale Retinex normalization (handles sharp phone shadows up to 4.5x lift)
   *  - Glare/overbright ink recovery (darkens washed-out text inside lamp/window hotspots)
   *  - Per-pixel mixed local+global white balance (removes two-tone warm/cool lighting casts)
   *  - Shadow-adaptive noise suppression + edge-aware unsharp mask
   */
  function enhanceAutoBalanced(srcImgData, opts) {
    const w = srcImgData.width, h = srcImgData.height, d = srcImgData.data;
    const whiteClean = (opts.whiteClean !== undefined ? opts.whiteClean : 60) / 100;
    const userGamma = opts.contrast !== undefined ? opts.contrast : 1.14;
    const sharpAmount = opts.sharpness !== undefined ? opts.sharpness : 0.42;

    // Fine grid catches sharp phone/hand shadows and compact lamp glare spots tightly
    const fineTile = Math.max(18, Math.round(w / 42));
    const bgF = estimateBackgroundUnrestricted(srcImgData, fineTile);

    // Measure local darkness (p05) per tile for glare ink-recovery detection
    const { gw, gh } = bgF;
    const tileDarkRefl = new Float32Array(gw * gh).fill(0.06);
    const tmpArr = [];
    for (let gy = 0; gy < gh; gy++) {
      const y0 = Math.floor(gy * h / gh), y1 = Math.floor((gy + 1) * h / gh);
      for (let gx = 0; gx < gw; gx++) {
        const x0 = Math.floor(gx * w / gw), x1 = Math.floor((gx + 1) * w / gw);
        const gi = gy * gw + gx;
        const br = Math.max(28, bgF.r[gi]), bg = Math.max(28, bgF.g[gi]), bb = Math.max(28, bgF.b[gi]);
        const bLum = 0.299 * br + 0.587 * bg + 0.114 * bb;
        tmpArr.length = 0;
        for (let y = y0; y < y1; y += 2) {
          for (let x = x0; x < x1; x += 2) {
            const i = (y * w + x) * 4;
            const r = d[i], g = d[i + 1], b = d[i + 2];
            if (r === 255 && g === 255 && b === 255) continue;
            const rl = (0.299 * r / br + 0.587 * g / bg + 0.114 * b / bb);
            tmpArr.push(rl);
          }
        }
        if (tmpArr.length >= 8 && bLum > 228) {
          tmpArr.sort((a, b) => a - b);
          const p04 = tmpArr[Math.floor(tmpArr.length * 0.04)];
          // Inside a glared region with actual text/lines, p04 sits washed-out between 0.20..0.78
          if (p04 > 0.16 && p04 < 0.78) {
            tileDarkRefl[gi] = Math.min(0.42, p04 * 0.85);
          }
        }
      }
    }

    const bilinear = (arr, x, y) => {
      const fgy = (y + 0.5) / h * gh - 0.5;
      const gy0 = Math.max(0, Math.min(gh - 1, Math.floor(fgy)));
      const gy1 = Math.min(gh - 1, gy0 + 1);
      const wy = Math.max(0, Math.min(1, fgy - gy0));
      const fgx = (x + 0.5) / w * gw - 0.5;
      const gx0 = Math.max(0, Math.min(gw - 1, Math.floor(fgx)));
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const wx = Math.max(0, Math.min(1, fgx - gx0));
      const i00 = gy0 * gw + gx0, i10 = gy0 * gw + gx1;
      const i01 = gy1 * gw + gx0, i11 = gy1 * gw + gx1;
      return (arr[i00] * (1 - wx) + arr[i10] * wx) * (1 - wy) + (arr[i01] * (1 - wx) + arr[i11] * wx) * wy;
    };

    const gLum = Math.max(40, 0.299 * bgF.globalR + 0.587 * bgF.globalG + 0.114 * bgF.globalB);
    const finalGamma = Math.max(0.82, Math.min(1.65, 1.12 * (userGamma / 1.14)));

    // Smooth white cleanup: lifts subtle uneven paper grain to clean white without eating pale colors
    const liftStart = 0.96 - whiteClean * 0.15; // default 0.60 -> 0.87
    const liftEnd = Math.min(0.995, liftStart + 0.085);
    const liftSpan = Math.max(0.02, liftEnd - liftStart);

    const norm = new Float32Array(w * h * 3);
    const shadowAmt = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const si = (y * w + x) * 4;
        const sr = d[si], sg = d[si + 1], sb = d[si + 2];
        const idx = y * w + x;
        const o = idx * 3;
        if (sr === 255 && sg === 255 && sb === 255) {
          norm[o] = 255; norm[o + 1] = 255; norm[o + 2] = 255;
          continue;
        }

        // Local per-channel paper illumination
        const lrBg = Math.max(28, bilinear(bgF.r, x, y));
        const lgBg = Math.max(28, bilinear(bgF.g, x, y));
        const lbBg = Math.max(28, bilinear(bgF.b, x, y));
        const bgLum = 0.299 * lrBg + 0.587 * lgBg + 0.114 * lbBg;

        // Track how deep the local shadow is (for gentle noise damping on lifted shadows)
        shadowAmt[idx] = bgLum < 125 ? Math.min(1, (125 - bgLum) / 85) : 0;

        // Strong local per-channel WB (92%) eliminates sharp two-tone warm-lamp / cool-shadow casts
        // (clamp keeps red/gold seals safe from over-correction)
        const tR = Math.max(0.70, Math.min(1.42, (0.92 * (bgLum / lrBg) + 0.08 * (gLum / bgF.globalR))));
        const tG = Math.max(0.70, Math.min(1.42, (0.92 * (bgLum / lgBg) + 0.08 * (gLum / bgF.globalG))));
        const tB = Math.max(0.70, Math.min(1.42, (0.92 * (bgLum / lbBg) + 0.08 * (gLum / bgF.globalB))));

        // Full dynamic-range Retinex ratio (up to 4.8x lift rescues even 22% dark shadows!)
        const invBg = Math.min(4.8, 1 / Math.max(0.18, bgLum / 255));
        let r = (sr / 255) * invBg * tR;
        let g = (sg / 255) * invBg * tG;
        let b = (sb / 255) * invBg * tB;

        // Local glare ink-recovery: pulls washed-out gray text in overbright hotspots back to crisp dark
        const bLo = bilinear(tileDarkRefl, x, y);
        const glareBoost = bgLum > 228 ? Math.min(1, (bgLum - 228) / 26) : 0;
        const blackPt = 0.06 + (bLo - 0.06) * glareBoost;
        const whitePt = 0.97;
        const span = Math.max(0.32, whitePt - blackPt);

        const lr = r <= blackPt ? 0 : (r >= whitePt ? 1 : (r - blackPt) / span);
        const lg = g <= blackPt ? 0 : (g >= whitePt ? 1 : (g - blackPt) / span);
        const lb = b <= blackPt ? 0 : (b >= whitePt ? 1 : (b - blackPt) / span);

        // Extra gentle midtone firmness strictly inside glared zones (makes faint text pop!)
        const gExp = finalGamma + glareBoost * 0.28;
        r = Math.pow(lr, gExp);
        g = Math.pow(lg, gExp);
        b = Math.pow(lb, gExp);

        // Subtle S-curve protects highlights from clipping while keeping midtones balanced
        const sCurve = v => {
          const s = v * v * (3 - 2 * v);
          return v * 0.78 + s * 0.22;
        };
        r = sCurve(r); g = sCurve(g); b = sCurve(b);

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);

        // Smooth near-white paper cleanup (removes faint shadow-lip / lamp haze without eating real colors)
        if (lum > liftStart && sat < 0.085) {
          const t = Math.max(0, Math.min(1, (lum - liftStart) / liftSpan));
          const lift = t * t * (3 - 2 * t);
          r += (1 - r) * lift; g += (1 - g) * lift; b += (1 - b) * lift;
        } else if (sat > 0.085) {
          const boost = 1.09 + glareBoost * 0.14; // restore color washed out by glare
          r = Math.max(0, Math.min(1, lum + (r - lum) * boost));
          g = Math.max(0, Math.min(1, lum + (g - lum) * boost));
          b = Math.max(0, Math.min(1, lum + (b - lum) * boost));
        }

        norm[o] = r * 255; norm[o + 1] = g * 255; norm[o + 2] = b * 255;
      }
    }

    // Shadow-adaptive denoising + noise-gated edge-aware unsharp mask
    const out = new ImageData(w, h);
    const od = out.data;
    const stride = w * 3;
    const coring = 3.5;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const o = idx * 3;
        const di = idx * 4;
        if (x === 0 || x === w - 1 || y === 0 || y === h - 1) {
          od[di] = norm[o]; od[di + 1] = norm[o + 1]; od[di + 2] = norm[o + 2]; od[di + 3] = 255;
          continue;
        }
        const rowU = o - stride, rowD = o + stride;
        const sh = shadowAmt[idx];
        for (let c = 0; c < 3; c++) {
          const ctr = norm[o + c];
          const blur = (
            norm[rowU - 3 + c] + 2 * norm[rowU + c] + norm[rowU + 3 + c] +
            2 * norm[o - 3 + c] + 4 * ctr + 2 * norm[o + 3 + c] +
            norm[rowD - 3 + c] + 2 * norm[rowD + c] + norm[rowD + 3 + c]
          ) * 0.0625;
          const diff = ctr - blur;
          const absD = diff < 0 ? -diff : diff;
          let v;
          if (sh > 0.25 && absD < 14) {
            // Smooth sensor grain amplified inside rescued deep shadows (keep crisp ink edges untouched)
            const blend = sh * 0.55 * (1 - absD / 14);
            v = ctr * (1 - blend) + blur * blend;
          } else if (sharpAmount > 0.01 && absD > coring) {
            const edge = diff > 0 ? diff - coring : diff + coring;
            v = ctr + sharpAmount * edge * 1.15;
          } else {
            v = ctr;
          }
          od[di + c] = v < 0 ? 0 : (v > 255 ? 255 : (v + 0.5) | 0);
        }
        od[di + 3] = 255;
      }
    }
    return out;
  }

  function enhanceScan(srcImgData, opts) {
    const preset = opts.preset || 'auto';
    if (preset === 'raw') return srcImgData;
    if (preset === 'auto') return enhanceAutoBalanced(srcImgData, opts);

    const w = srcImgData.width, h = srcImgData.height, d = srcImgData.data;
    const whiteClean = (opts.whiteClean !== undefined ? opts.whiteClean : 68) / 100; // 0..1
    const gamma = opts.contrast !== undefined ? opts.contrast : 1.18;
    const sharpAmount = opts.sharpness !== undefined ? opts.sharpness : 0.38;

    const tile = Math.max(28, Math.round(w / 31));
    const bg = estimateBackground(srcImgData, tile);
    const { gw, gh } = bg;

    // White lift threshold: higher whiteClean lifts fainter gray creases to pure white
    const liftStart = 0.97 - whiteClean * 0.17; // 0.97 down to 0.80 (default ~0.854)
    const liftEnd = Math.min(0.995, liftStart + 0.09);
    const liftSpan = Math.max(0.02, liftEnd - liftStart);

    const norm = new Float32Array(w * h * 3);
    const blackPt = 0.06, whitePt = 0.99;
    const span = whitePt - blackPt;

    for (let y = 0; y < h; y++) {
      const fgy = (y + 0.5) / h * gh - 0.5;
      const gy0 = Math.max(0, Math.min(gh - 1, Math.floor(fgy)));
      const gy1 = Math.min(gh - 1, gy0 + 1);
      const wy = Math.max(0, Math.min(1, fgy - gy0));

      for (let x = 0; x < w; x++) {
        const fgx = (x + 0.5) / w * gw - 0.5;
        const gx0 = Math.max(0, Math.min(gw - 1, Math.floor(fgx)));
        const gx1 = Math.min(gw - 1, gx0 + 1);
        const wx = Math.max(0, Math.min(1, fgx - gx0));

        const i00 = gy0 * gw + gx0, i10 = gy0 * gw + gx1;
        const i01 = gy1 * gw + gx0, i11 = gy1 * gw + gx1;
        const br = (bg.r[i00] * (1 - wx) + bg.r[i10] * wx) * (1 - wy) + (bg.r[i01] * (1 - wx) + bg.r[i11] * wx) * wy;
        const bgg = (bg.g[i00] * (1 - wx) + bg.g[i10] * wx) * (1 - wy) + (bg.g[i01] * (1 - wx) + bg.g[i11] * wx) * wy;
        const bb = (bg.b[i00] * (1 - wx) + bg.b[i10] * wx) * (1 - wy) + (bg.b[i01] * (1 - wx) + bg.b[i11] * wx) * wy;

        const si = (y * w + x) * 4;
        const sr = d[si], sg = d[si + 1], sb = d[si + 2];
        const o = (y * w + x) * 3;

        if (sr === 255 && sg === 255 && sb === 255) {
          norm[o] = 255; norm[o + 1] = 255; norm[o + 2] = 255;
          continue;
        }

        let r = sr / Math.max(60, br);
        let g = sg / Math.max(60, bgg);
        let b = sb / Math.max(60, bb);

        const tr = r <= blackPt ? 0 : (r >= whitePt ? 1 : (r - blackPt) / span);
        const tg = g <= blackPt ? 0 : (g >= whitePt ? 1 : (g - blackPt) / span);
        const tb = b <= blackPt ? 0 : (b >= whitePt ? 1 : (b - blackPt) / span);
        r = Math.pow(tr, gamma);
        g = Math.pow(tg, gamma);
        b = Math.pow(tb, gamma);

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;

        if (preset === 'bw') {
          const bwThresh = 0.62 + (whiteClean - 0.68) * 0.25;
          const v = lum > bwThresh ? 255 : (lum < bwThresh - 0.12 ? 0 : Math.round(((lum - (bwThresh - 0.12)) / 0.12) * 255));
          norm[o] = v; norm[o + 1] = v; norm[o + 2] = v;
          continue;
        }

        if (preset === 'gray') {
          let gVal = lum;
          if (gVal > liftStart) {
            const t = Math.max(0, Math.min(1, (gVal - liftStart) / liftSpan));
            gVal = gVal + (1 - gVal) * (t * t * (3 - 2 * t));
          }
          const v = gVal * 255;
          norm[o] = v; norm[o + 1] = v; norm[o + 2] = v;
          continue;
        }

        // Magic Color preset: natural antique gold + crisp red stamp + pure white paper
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum > liftStart && sat < 0.055) {
          const t = Math.max(0, Math.min(1, (lum - liftStart) / liftSpan));
          const lift = t * t * (3 - 2 * t);
          r += (1 - r) * lift; g += (1 - g) * lift; b += (1 - b) * lift;
        } else if (sat > 0.08) {
          const boost = 1.08;
          r = Math.max(0, Math.min(1, lum + (r - lum) * boost));
          g = Math.max(0, Math.min(1, lum + (g - lum) * boost));
          b = Math.max(0, Math.min(1, lum + (b - lum) * boost));
        }

        norm[o] = r * 255; norm[o + 1] = g * 255; norm[o + 2] = b * 255;
      }
    }

    const out = new ImageData(w, h);
    const od = out.data;
    if (sharpAmount <= 0.01) {
      for (let i = 0, p = 0; i < w * h * 4; i += 4, p += 3) {
        od[i] = norm[p]; od[i + 1] = norm[p + 1]; od[i + 2] = norm[p + 2]; od[i + 3] = 255;
      }
      return out;
    }

    const stride = w * 3;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 3;
        const di = (y * w + x) * 4;
        if (x === 0 || x === w - 1 || y === 0 || y === h - 1) {
          od[di] = norm[o]; od[di + 1] = norm[o + 1]; od[di + 2] = norm[o + 2]; od[di + 3] = 255;
          continue;
        }
        const rowU = o - stride, rowD = o + stride;
        for (let c = 0; c < 3; c++) {
          const ctr = norm[o + c];
          const blur = (
            norm[rowU - 3 + c] + 2 * norm[rowU + c] + norm[rowU + 3 + c] +
            2 * norm[o - 3 + c] + 4 * ctr + 2 * norm[o + 3 + c] +
            norm[rowD - 3 + c] + 2 * norm[rowD + c] + norm[rowD + 3 + c]
          ) * 0.0625;
          const v = ctr + sharpAmount * (ctr - blur);
          od[di + c] = v < 0 ? 0 : (v > 255 ? 255 : (v + 0.5) | 0);
        }
        od[di + 3] = 255;
      }
    }
    return out;
  }

  function computeOutputSize(aspectMode, targetW, estRatio) {
    let ratio = A4_RATIO;
    if (aspectMode === 'letter') ratio = LETTER_RATIO;
    else if (aspectMode === 'auto') ratio = Math.max(0.45, Math.min(2.2, estRatio || A4_RATIO));
    // Keep landscape if detected ratio < 1
    if (estRatio && estRatio < 0.9 && aspectMode !== 'auto') ratio = 1 / ratio;
    const outW = targetW;
    const outH = Math.round(outW * ratio);
    return { outW, outH, ratio };
  }

  // ---------- ID Card (ISO/IEC 7810 ID-1: 85.6 x 54.0 mm) ----------

  const ID1_RATIO = 54.0 / 85.6; // height / width (~0.6308, landscape)
  const ID1_CORNER_FRAC = 3.18 / 85.6; // rounded corner radius / width

  function detectIDCard(imgData) {
    const W = imgData.width, H = imgData.height, data = imgData.data;
    const scale = Math.max(2, Math.round(Math.min(W, H) / 270));
    const sw = Math.floor(W / scale);
    const sh = Math.floor(H / scale);
    const total = sw * sh;

    const scores = new Float32Array(total);
    const lums = new Float32Array(total);
    const sats = new Float32Array(total);
    const invArea = 1 / (scale * scale);

    for (let sy = 0; sy < sh; sy++) {
      for (let sx = 0; sx < sw; sx++) {
        let rS = 0, gS = 0, bS = 0;
        const y0 = sy * scale, x0 = sx * scale;
        for (let dy = 0; dy < scale; dy++) {
          let idx = ((y0 + dy) * W + x0) * 4;
          for (let dx = 0; dx < scale; dx++) {
            rS += data[idx]; gS += data[idx + 1]; bS += data[idx + 2];
            idx += 4;
          }
        }
        const r = rS * invArea, g = gS * invArea, b = bS * invArea;
        const k = sy * sw + sx;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
        const chroma = maxC - minC;
        // Slightly gentler chroma penalty for pale cyan/blue ID card security background
        scores[k] = lum - 1.25 * chroma;
        lums[k] = lum;
        sats[k] = maxC > 1 ? chroma / maxC : 0;
      }
    }

    const thresh = otsuThreshold(scores, -100, 255);
    const mask = new Uint8Array(total);
    for (let k = 0; k < total; k++) {
      if (scores[k] > thresh && lums[k] > 85 && sats[k] < 0.40) mask[k] = 1;
    }

    // Erode 3x3 -> largest CC -> dilate 3x3 -> exterior flood-fill
    const eroded = new Uint8Array(total);
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        let ok = 1;
        for (let dy = -1; dy <= 1 && ok; dy++) {
          const row = (y + dy) * sw;
          for (let dx = -1; dx <= 1; dx++) {
            if (mask[row + x + dx] === 0) { ok = 0; break; }
          }
        }
        eroded[y * sw + x] = ok;
      }
    }

    const visited = new Int32Array(total);
    const queue = new Int32Array(total);
    let bestLabel = 0, bestArea = 0, curLabel = 0;
    for (let k = 0; k < total; k++) {
      if (eroded[k] === 1 && visited[k] === 0) {
        curLabel++; visited[k] = curLabel;
        let head = 0, tail = 0; queue[tail++] = k;
        while (head < tail) {
          const p = queue[head++];
          const px = p % sw, py = (p - px) / sw;
          if (px > 0 && eroded[p - 1] === 1 && visited[p - 1] === 0) { visited[p - 1] = curLabel; queue[tail++] = p - 1; }
          if (px < sw - 1 && eroded[p + 1] === 1 && visited[p + 1] === 0) { visited[p + 1] = curLabel; queue[tail++] = p + 1; }
          if (py > 0 && eroded[p - sw] === 1 && visited[p - sw] === 0) { visited[p - sw] = curLabel; queue[tail++] = p - sw; }
          if (py < sh - 1 && eroded[p + sw] === 1 && visited[p + sw] === 0) { visited[p + sw] = curLabel; queue[tail++] = p + sw; }
        }
        if (tail > bestArea) { bestArea = tail; bestLabel = curLabel; }
      }
    }

    const fallback = () => {
      const mx = W * 0.06, my = H * 0.10;
      return { corners: [{ x: mx, y: my }, { x: W - mx, y: my }, { x: W - mx, y: H - my }, { x: mx, y: H - my }], found: false };
    };
    if (bestArea < total * 0.06) return fallback();

    const comp = new Uint8Array(total);
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        let any = 0;
        for (let dy = -1; dy <= 1 && !any; dy++) {
          const row = (y + dy) * sw;
          for (let dx = -1; dx <= 1; dx++) {
            if (visited[row + x + dx] === bestLabel) { any = 1; break; }
          }
        }
        comp[y * sw + x] = any;
      }
    }

    const exterior = new Uint8Array(total);
    let head = 0, tail = 0;
    const pushExt = (x, y) => {
      const k = y * sw + x;
      if (comp[k] === 0 && exterior[k] === 0) { exterior[k] = 1; queue[tail++] = k; }
    };
    for (let x = 0; x < sw; x++) { pushExt(x, 0); pushExt(x, sh - 1); }
    for (let y = 0; y < sh; y++) { pushExt(0, y); pushExt(sw - 1, y); }
    while (head < tail) {
      const p = queue[head++];
      const px = p % sw, py = (p - px) / sw;
      if (px > 0) pushExt(px - 1, py);
      if (px < sw - 1) pushExt(px + 1, py);
      if (py > 0) pushExt(px, py - 1);
      if (py < sh - 1) pushExt(px, py + 1);
    }

    const boundaryPts = [];
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const k = y * sw + x;
        if (exterior[k] === 0 && (exterior[k - 1] !== 0 || exterior[k + 1] !== 0 || exterior[k - sw] !== 0 || exterior[k + sw] !== 0)) {
          boundaryPts.push({ x: (x + 0.5) * scale, y: (y + 0.5) * scale });
        }
      }
    }
    if (boundaryPts.length < 40) return fallback();

    // Sequential RANSAC for 4 outer straight sides of the card
    let remaining = boundaryPts;
    const rawLines = [];
    for (let i = 0; i < 4; i++) {
      const res = fitLineRANSAC(remaining, scale * 2.5, 650, 300 + i * 41);
      if (!res) break;
      rawLines.push(res.line);
      const cut = scale * 3.5;
      remaining = remaining.filter(p => lineDist(res.line, p) >= cut);
    }
    if (rawLines.length < 4) return fallback();

    let cx = 0, cy = 0;
    for (const p of boundaryPts) { cx += p.x; cy += p.y; }
    cx /= boundaryPts.length; cy /= boundaryPts.length;

    const horiz = [], vert = [];
    for (const l of rawLines) {
      if (Math.abs(l.b) > Math.abs(l.a)) horiz.push(l); else vert.push(l);
    }
    if (horiz.length !== 2 || vert.length !== 2) return fallback();

    const yAtX = (l, x) => -(l.a * x + l.c) / l.b;
    const xAtY = (l, y) => -(l.b * y + l.c) / l.a;
    const topL = yAtX(horiz[0], cx) < yAtX(horiz[1], cx) ? horiz[0] : horiz[1];
    const botL = yAtX(horiz[0], cx) < yAtX(horiz[1], cx) ? horiz[1] : horiz[0];
    const leftL = xAtY(vert[0], cy) < xAtY(vert[1], cy) ? vert[0] : vert[1];
    const rightL = xAtY(vert[0], cy) < xAtY(vert[1], cy) ? vert[1] : vert[0];

    const cTL = intersectLines(topL, leftL);
    const cTR = intersectLines(topL, rightL);
    const cBR = intersectLines(botL, rightL);
    const cBL = intersectLines(botL, leftL);
    if (!cTL || !cTR || !cBR || !cBL) return fallback();

    // Refine each side at full resolution (skip rounded corners: trim 14%)
    const center = { x: cx, y: cy };
    const outNormal = l => (lineSignedDist(l, center) > 0 ? { x: -l.a, y: -l.b } : { x: l.a, y: l.b });
    const scoreAt = (fx, fy) => {
      const x = Math.max(0, Math.min(W - 1, Math.round(fx)));
      const y = Math.max(0, Math.min(H - 1, Math.round(fy)));
      const i = (y * W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      return (0.299 * r + 0.587 * g + 0.114 * b) - 1.25 * (Math.max(r, g, b) - Math.min(r, g, b));
    };

    const refineCardEdge = (pStart, pEnd, outN) => {
      const pts = [];
      const minOff = -18, maxOff = 22, len = maxOff - minOff + 1;
      const prof = new Float32Array(len);
      const samples = 90;
      for (let s = 0; s < samples; s++) {
        const t = 0.14 + 0.72 * s / (samples - 1);
        const bx = pStart.x + (pEnd.x - pStart.x) * t;
        const by = pStart.y + (pEnd.y - pStart.y) * t;
        for (let k = 0; k < len; k++) {
          const off = minOff + k;
          prof[k] = scoreAt(bx + outN.x * off, by + outN.y * off);
        }
        let bestDrop = -Infinity, bestIdx = -1;
        for (let k = 2; k < len - 2; k++) {
          const inside = (prof[k - 2] + prof[k - 1]) * 0.5;
          const outside = (prof[k + 1] + prof[k + 2]) * 0.5;
          const d = inside - outside;
          if (d > bestDrop) { bestDrop = d; bestIdx = k; }
        }
        if (bestIdx >= 0 && bestDrop > 22) {
          pts.push({ x: bx + outN.x * (minOff + bestIdx), y: by + outN.y * (minOff + bestIdx) });
        }
      }
      const res = fitLineRANSAC(pts, 3.5, 450, 611);
      return res ? res.line : lineFromTwoPoints(pStart, pEnd);
    };

    const rTop = refineCardEdge(cTL, cTR, outNormal(topL));
    const rRight = refineCardEdge(cTR, cBR, outNormal(rightL));
    const rBot = refineCardEdge(cBL, cBR, outNormal(botL));
    const rLeft = refineCardEdge(cTL, cBL, outNormal(leftL));

    const corners = orderQuad([
      intersectLines(rTop, rLeft) || cTL,
      intersectLines(rTop, rRight) || cTR,
      intersectLines(rBot, rRight) || cBR,
      intersectLines(rBot, rLeft) || cBL
    ]);
    return { corners, found: true };
  }

  function applyRoundedRectClip(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /**
   * Combine front (人像面) and back (国徽面) ID card canvases into one print-ready canvas.
   */
  function composeIDSheet(frontCanvas, backCanvas, opts) {
    const dpi = opts.dpi || 150;
    const layout = opts.layout || 'a4'; // 'a4' | 'compact' | 'side'
    const rounded = opts.rounded !== false;
    const border = opts.border !== false;
    const watermark = (opts.watermark || '').trim();
    const scale = dpi / 150;

    // Exact physical ID-1 dimensions: 85.6mm x 54.0mm
    // At 150 DPI: 1 mm = 5.9055 px -> 505.5 x 318.9 px
    // At 300 DPI: 1011 x 638 px
    let outW, outH, cardW, cardH, frontPos, backPos;
    if (layout === 'a4') {
      outW = Math.round(1240 * scale);
      outH = Math.round(1754 * scale);
      cardW = Math.round(505.5 * scale);
      cardH = Math.round(cardW * ID1_RATIO);
      const cx = Math.round((outW - cardW) * 0.5);
      const gap = Math.round(220 * scale);
      const topY = Math.round((outH - (cardH * 2 + gap)) * 0.5);
      frontPos = { x: cx, y: topY };
      backPos = { x: cx, y: topY + cardH + gap };
    } else if (layout === 'compact') {
      cardW = Math.round(640 * scale);
      cardH = Math.round(cardW * ID1_RATIO);
      const pad = Math.round(48 * scale);
      const gap = Math.round(40 * scale);
      outW = cardW + pad * 2;
      outH = cardH * 2 + gap + pad * 2;
      frontPos = { x: pad, y: pad };
      backPos = { x: pad, y: pad + cardH + gap };
    } else {
      // 'side' (horizontal 2-up)
      cardW = Math.round(560 * scale);
      cardH = Math.round(cardW * ID1_RATIO);
      const pad = Math.round(48 * scale);
      const gap = Math.round(40 * scale);
      outW = cardW * 2 + gap + pad * 2;
      outH = cardH + pad * 2;
      frontPos = { x: pad, y: pad };
      backPos = { x: pad + cardW + gap, y: pad };
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);

    const radius = rounded ? cardW * ID1_CORNER_FRAC : 0;

    const drawCard = (card, pos, placeholderLabel) => {
      ctx.save();
      if (card) {
        if (radius > 0) {
          applyRoundedRectClip(ctx, pos.x, pos.y, cardW, cardH, radius);
          ctx.clip();
        }
        ctx.drawImage(card, pos.x, pos.y, cardW, cardH);
        ctx.restore();

        if (border) {
          ctx.save();
          if (radius > 0) applyRoundedRectClip(ctx, pos.x, pos.y, cardW, cardH, radius);
          else { ctx.beginPath(); ctx.rect(pos.x, pos.y, cardW, cardH); }
          ctx.strokeStyle = '#cbd5e1';
          ctx.lineWidth = Math.max(1, scale * 1.1);
          ctx.stroke();
          ctx.restore();
        }
      } else {
        if (radius > 0) applyRoundedRectClip(ctx, pos.x, pos.y, cardW, cardH, radius);
        else { ctx.beginPath(); ctx.rect(pos.x, pos.y, cardW, cardH); }
        ctx.fillStyle = '#f8fafc';
        ctx.fill();
        ctx.setLineDash([8 * scale, 6 * scale]);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1.5, scale * 1.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#94a3b8';
        ctx.font = `600 ${Math.round(18 * scale)}px -apple-system, "PingFang SC", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(placeholderLabel, pos.x + cardW * 0.5, pos.y + cardH * 0.5);
        ctx.restore();
      }
    };

    drawCard(frontCanvas, frontPos, 'Front / 人像面');
    drawCard(backCanvas, backPos, 'Back / 国徽面');

    // Optional anti-misuse security watermark tiled gently over the cards
    if (watermark) {
      ctx.save();
      const fontSize = Math.round(Math.max(14, 17 * scale));
      ctx.font = `600 ${fontSize}px -apple-system, "PingFang SC", "Hiragino Sans GB", sans-serif`;
      ctx.fillStyle = 'rgba(71, 85, 105, 0.22)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const drawMarksOnCard = pos => {
        ctx.save();
        if (radius > 0) applyRoundedRectClip(ctx, pos.x, pos.y, cardW, cardH, radius);
        else { ctx.beginPath(); ctx.rect(pos.x, pos.y, cardW, cardH); }
        ctx.clip();
        ctx.translate(pos.x + cardW * 0.5, pos.y + cardH * 0.5);
        ctx.rotate(-Math.PI / 7);
        const stepX = Math.max(180 * scale, ctx.measureText(watermark).width + 44 * scale);
        const stepY = 82 * scale;
        for (let y = -cardH; y <= cardH; y += stepY) {
          for (let x = -cardW; x <= cardW; x += stepX) {
            ctx.fillText(watermark, x, y);
          }
        }
        ctx.restore();
      };
      if (frontCanvas) drawMarksOnCard(frontPos);
      if (backCanvas) drawMarksOnCard(backPos);
      ctx.restore();
    }

    return canvas;
  }

  // ---------- Hybrid AI + Sub-Pixel Geometric Refiner ----------

  function refineFromAIQuad(imgData, aiCorners) {
    const W = imgData.width, H = imgData.height, data = imgData.data;
    const c = orderQuad(aiCorners);
    const cx = (c[0].x + c[1].x + c[2].x + c[3].x) * 0.25;
    const cy = (c[0].y + c[1].y + c[2].y + c[3].y) * 0.25;
    const center = { x: cx, y: cy };

    const scoreAt = (fx, fy) => {
      const x = Math.max(0, Math.min(W - 1, Math.round(fx)));
      const y = Math.max(0, Math.min(H - 1, Math.round(fy)));
      const i = (y * W + x) * 4;
      return paperScore(data[i], data[i + 1], data[i + 2]);
    };

    const maxInward = Math.round(Math.max(85, Math.min(W, H) * 0.11));
    const maxOutward = Math.round(Math.max(24, Math.min(W, H) * 0.03));

    const refineSide = (pStart, pEnd) => {
      const baseLine = lineFromTwoPoints(pStart, pEnd);
      if (!baseLine) return null;
      const d = lineSignedDist(baseLine, center);
      const outN = d > 0 ? { x: -baseLine.a, y: -baseLine.b } : { x: baseLine.a, y: baseLine.b };

      const framePts = [];
      const paperPts = [];
      const samples = 110;
      const minOff = -maxInward, maxOff = maxOutward;
      const len = maxOff - minOff + 1;
      const prof = new Float32Array(len);

      for (let s = 0; s < samples; s++) {
        const t = 0.09 + 0.82 * s / (samples - 1);
        const bx = pStart.x + (pEnd.x - pStart.x) * t;
        const by = pStart.y + (pEnd.y - pStart.y) * t;
        // Skip rays whose base point lies outside the image (cropped edge like cert2 BR)
        if (bx < 4 || bx > W - 5 || by < 4 || by > H - 5) continue;

        for (let k = 0; k < len; k++) {
          const off = minOff + k;
          prof[k] = scoreAt(bx + outN.x * off, by + outN.y * off);
        }

        // 1. Snap paper edge near off = 0 (within [-24, +maxOutward])
        const pStartK = Math.max(2, (-24) - minOff);
        const pEndK = Math.min(len - 3, maxOutward - minOff);
        let bestPDrop = -Infinity, bestPK = -1;
        for (let k = pStartK; k < pEndK; k++) {
          const inside = (prof[k - 2] + prof[k - 1]) * 0.5;
          const outside = (prof[k + 1] + prof[k + 2]) * 0.5;
          const drop = inside - outside;
          if (drop > bestPDrop) { bestPDrop = drop; bestPK = k; }
        }
        if (bestPK >= 0 && bestPDrop > 22) {
          paperPts.push({ x: bx + outN.x * (minOff + bestPK), y: by + outN.y * (minOff + bestPK) });
        }

        // 2. Search slightly inward from paper edge for printed certificate frame (white -> frame -> white)
        const refPaperK = bestPK >= 0 ? bestPK : (0 - minOff);
        const fEndK = Math.max(4, refPaperK - 8);
        const fStartK = Math.max(2, refPaperK - maxInward + 8);
        let bestRise = -Infinity, frameOutK = -1;
        for (let k = fStartK; k < fEndK; k++) {
          const inside = (prof[k - 2] + prof[k - 1]) * 0.5;
          const outside = (prof[k + 1] + prof[k + 2]) * 0.5;
          const rise = outside - inside;
          if (rise > bestRise && outside > 105 && inside < 95) {
            bestRise = rise; frameOutK = k;
          }
        }
        if (frameOutK >= 0 && bestRise > 28) {
          // Verify there's a dark/colored frame bar directly inside frameOutK
          let hasDropInside = false;
          const dStart = Math.max(2, frameOutK - Math.round(Math.min(W, H) * 0.045));
          for (let k = dStart; k < frameOutK - 3; k++) {
            const inner = (prof[k - 2] + prof[k - 1]) * 0.5;
            const bar = (prof[k + 1] + prof[k + 2]) * 0.5;
            if (inner - bar > 25) { hasDropInside = true; break; }
          }
          if (hasDropInside) {
            let off = minOff + frameOutK;
            if (frameOutK >= 3 && frameOutK < len - 3) {
              const gL = (prof[frameOutK - 1] + prof[frameOutK]) * 0.5 - (prof[frameOutK - 3] + prof[frameOutK - 2]) * 0.5;
              const gC = bestRise;
              const gR = (prof[frameOutK + 2] + prof[frameOutK + 3]) * 0.5 - (prof[frameOutK] + prof[frameOutK + 1]) * 0.5;
              const denom = gL - 2 * gC + gR;
              if (Math.abs(denom) > 1e-6) off += Math.max(-0.5, Math.min(0.5, 0.5 * (gL - gR) / denom));
            }
            framePts.push({ x: bx + outN.x * off, y: by + outN.y * off });
          }
        }
      }

      const paperRes = fitLineRANSAC(paperPts, 4.0, 450, 911);
      const frameRes = fitLineRANSAC(framePts, 3.2, 450, 977);
      return {
        paperLine: paperRes ? paperRes.line : baseLine,
        paperInliers: paperRes ? paperRes.inliers : [],
        frameLine: frameRes ? frameRes.line : null,
        frameInliers: frameRes ? frameRes.inliers : []
      };
    };

    const sides = [
      refineSide(c[0], c[1]), // top
      refineSide(c[1], c[2]), // right
      refineSide(c[2], c[3]), // bottom
      refineSide(c[3], c[0])  // left
    ];

    const paperCorners = orderQuad([
      intersectLines(sides[0].paperLine, sides[3].paperLine) || c[0],
      intersectLines(sides[0].paperLine, sides[1].paperLine) || c[1],
      intersectLines(sides[2].paperLine, sides[1].paperLine) || c[2],
      intersectLines(sides[2].paperLine, sides[3].paperLine) || c[3]
    ]);

    const frameCounts = sides.map(s => s.frameInliers.length);
    const frameFound = sides.every(s => s.frameLine) && Math.min(...frameCounts) >= 38;
    const frameCorners = frameFound ? orderQuad([
      intersectLines(sides[0].frameLine, sides[3].frameLine) || paperCorners[0],
      intersectLines(sides[0].frameLine, sides[1].frameLine) || paperCorners[1],
      intersectLines(sides[2].frameLine, sides[1].frameLine) || paperCorners[2],
      intersectLines(sides[2].frameLine, sides[3].frameLine) || paperCorners[3]
    ]) : paperCorners;

    return {
      frameCorners,
      paperCorners,
      aiCorners: c,
      frameFound,
      frameCounts,
      paperCounts: sides.map(s => s.paperInliers.length),
      frameInliers: sides.map(s => s.frameInliers),
      paperInliers: sides.map(s => s.paperInliers),
      recommendedMode: frameFound ? 'frame' : 'paper',
      estimatedRatio: quadAspectRatio(frameFound ? frameCorners : paperCorners, W, H),
      source: 'ai'
    };
  }

  function refineIDCardFromAIQuad(imgData, aiCorners) {
    const W = imgData.width, H = imgData.height, data = imgData.data;
    const c = orderQuad(aiCorners);
    const center = {
      x: (c[0].x + c[1].x + c[2].x + c[3].x) * 0.25,
      y: (c[0].y + c[1].y + c[2].y + c[3].y) * 0.25
    };
    const scoreAt = (fx, fy) => {
      const x = Math.max(0, Math.min(W - 1, Math.round(fx)));
      const y = Math.max(0, Math.min(H - 1, Math.round(fy)));
      const i = (y * W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      return (0.299 * r + 0.587 * g + 0.114 * b) - 1.25 * (Math.max(r, g, b) - Math.min(r, g, b));
    };

    const refineEdge = (pStart, pEnd) => {
      const baseLine = lineFromTwoPoints(pStart, pEnd);
      if (!baseLine) return null;
      const outN = lineSignedDist(baseLine, center) > 0
        ? { x: -baseLine.a, y: -baseLine.b }
        : { x: baseLine.a, y: baseLine.b };
      const pts = [];
      const minOff = -18, maxOff = 18, len = 37;
      const prof = new Float32Array(len);
      for (let s = 0; s < 80; s++) {
        const t = 0.14 + 0.72 * s / 79;
        const bx = pStart.x + (pEnd.x - pStart.x) * t;
        const by = pStart.y + (pEnd.y - pStart.y) * t;
        for (let k = 0; k < len; k++) {
          prof[k] = scoreAt(bx + outN.x * (minOff + k), by + outN.y * (minOff + k));
        }
        let bestDrop = -Infinity, bestK = -1;
        for (let k = 2; k < len - 2; k++) {
          const drop = (prof[k - 2] + prof[k - 1]) * 0.5 - (prof[k + 1] + prof[k + 2]) * 0.5;
          if (drop > bestDrop) { bestDrop = drop; bestK = k; }
        }
        if (bestK >= 0 && bestDrop > 20) {
          pts.push({ x: bx + outN.x * (minOff + bestK), y: by + outN.y * (minOff + bestK) });
        }
      }
      const res = fitLineRANSAC(pts, 3.2, 400, 613);
      return res && res.inliers.length >= 25 ? res.line : baseLine;
    };

    const lT = refineEdge(c[0], c[1]);
    const lR = refineEdge(c[1], c[2]);
    const lB = refineEdge(c[2], c[3]);
    const lL = refineEdge(c[3], c[0]);
    const refined = orderQuad([
      intersectLines(lT, lL) || c[0],
      intersectLines(lT, lR) || c[1],
      intersectLines(lB, lR) || c[2],
      intersectLines(lB, lL) || c[3]
    ]);
    return { corners: refined, aiCorners: c, found: true, source: 'ai' };
  }

  global.DocScanner = {
    A4_RATIO,
    LETTER_RATIO,
    ID1_RATIO,
    ID1_CORNER_FRAC,
    detectDocument,
    detectIDCard,
    refineFromAIQuad,
    refineIDCardFromAIQuad,
    warpPerspective,
    enhanceScan,
    composeIDSheet,
    computeOutputSize,
    quadAspectRatio,
    orderQuad
  };
})(window);
