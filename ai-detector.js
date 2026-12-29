/**
 * ai-detector.js — 100% browser-local neural document & ID card corner detector
 * powered by ONNX Runtime Web (WASM) + DocAligner LCNet100 (4.5 MB, FP32).
 *
 * Input:  [1, 3, 256, 256] float32 BGR normalized [0, 1]
 * Output: [1, 4, H, W] float32 Sigmoid corner heatmaps (TL, TR, BR, BL)
 */
(function (global) {
  'use strict';

  const MODEL_URL = new URL('./vendor/ai/docaligner-lcnet100.onnx', document.baseURI).href;
  const WASM_PATH = new URL('./vendor/ai/', document.baseURI).href;
  const INFER_SIZE = 256;
  const HM_THRESH = 0.30;

  let session = null;
  let loadPromise = null;
  let status = 'idle'; // 'idle' | 'loading' | 'ready' | 'failed'
  let lastError = '';
  const listeners = new Set();

  function setStatus(s, err) {
    status = s;
    if (err !== undefined) lastError = String(err);
    for (const fn of listeners) {
      try { fn(status, lastError); } catch (_) {}
    }
  }

  function onStatus(fn) {
    listeners.add(fn);
    fn(status, lastError);
    return () => listeners.delete(fn);
  }

  async function init() {
    if (session) return session;
    if (loadPromise) return loadPromise;
    if (typeof global.ort === 'undefined') {
      setStatus('failed', 'onnxruntime-web not loaded');
      return null;
    }

    setStatus('loading');
    loadPromise = (async () => {
      try {
        ort.env.wasm.wasmPaths = WASM_PATH;
        // Single-threaded SIMD works on every browser without COOP/COEP headers
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.simd = true;

        const sess = await ort.InferenceSession.create(MODEL_URL, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        });
        session = sess;
        setStatus('ready');
        return sess;
      } catch (err) {
        setStatus('failed', err && err.message ? err.message : err);
        loadPromise = null;
        return null;
      }
    })();

    return loadPromise;
  }

  function imgDataToBGRTensor(imgData) {
    const origW = imgData.width, origH = imgData.height;
    const tmp = document.createElement('canvas');
    tmp.width = origW;
    tmp.height = origH;
    tmp.getContext('2d').putImageData(imgData, 0, 0);

    // Aspect-ratio-preserving square letterbox keeps A4 / ID-1 proportions undistorted
    const side = Math.max(origW, origH);
    const scale = INFER_SIZE / side;
    const dw = origW * scale;
    const dh = origH * scale;
    const padX = (INFER_SIZE - dw) * 0.5;
    const padY = (INFER_SIZE - dh) * 0.5;

    const rz = document.createElement('canvas');
    rz.width = INFER_SIZE;
    rz.height = INFER_SIZE;
    const ctx = rz.getContext('2d');
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, INFER_SIZE, INFER_SIZE);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tmp, padX, padY, dw, dh);

    const { data } = ctx.getImageData(0, 0, INFER_SIZE, INFER_SIZE);
    const plane = INFER_SIZE * INFER_SIZE;
    const input = new Float32Array(3 * plane);
    const inv255 = 1 / 255;

    // DocAligner expects BGR channel order scaled to [0, 1]
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      input[p] = data[i + 2] * inv255;            // B
      input[plane + p] = data[i + 1] * inv255;    // G
      input[plane * 2 + p] = data[i] * inv255;    // R
    }
    return {
      tensor: new ort.Tensor('float32', input, [1, 3, INFER_SIZE, INFER_SIZE]),
      scale, padX, padY
    };
  }

  function extractCornerFromHeatmap(hm, offset, hmW, hmH, letterbox) {
    const total = hmW * hmH;
    let maxVal = 0, maxIdx = 0;
    for (let k = 0; k < total; k++) {
      const v = hm[offset + k];
      if (v > maxVal) { maxVal = v; maxIdx = k; }
    }
    if (maxVal < 0.08) return { point: null, peak: maxVal };

    const thr = maxVal >= HM_THRESH ? HM_THRESH : maxVal * 0.5;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);

    let bestSumW = 0, bestSumX = 0, bestSumY = 0, bestCount = 0;
    for (let k = 0; k < total; k++) {
      if (hm[offset + k] >= thr && !visited[k]) {
        let head = 0, tail = 0;
        visited[k] = 1;
        queue[tail++] = k;
        let sumW = 0, sumX = 0, sumY = 0;
        while (head < tail) {
          const p = queue[head++];
          const px = p % hmW, py = (p - px) / hmW;
          const wt = hm[offset + p];
          sumW += wt; sumX += px * wt; sumY += py * wt;
          if (px > 0 && !visited[p - 1] && hm[offset + p - 1] >= thr) { visited[p - 1] = 1; queue[tail++] = p - 1; }
          if (px < hmW - 1 && !visited[p + 1] && hm[offset + p + 1] >= thr) { visited[p + 1] = 1; queue[tail++] = p + 1; }
          if (py > 0 && !visited[p - hmW] && hm[offset + p - hmW] >= thr) { visited[p - hmW] = 1; queue[tail++] = p - hmW; }
          if (py < hmH - 1 && !visited[p + hmW] && hm[offset + p + hmW] >= thr) { visited[p + hmW] = 1; queue[tail++] = p + hmW; }
        }
        if (tail > bestCount) {
          bestCount = tail; bestSumW = sumW; bestSumX = sumX; bestSumY = sumY;
        }
      }
    }

    const cx = (bestCount > 0 && bestSumW > 0) ? (bestSumX / bestSumW) : (maxIdx % hmW);
    const cy = (bestCount > 0 && bestSumW > 0) ? (bestSumY / bestSumW) : Math.floor(maxIdx / hmW);
    const x256 = ((cx + 0.5) / hmW) * INFER_SIZE;
    const y256 = ((cy + 0.5) / hmH) * INFER_SIZE;
    return {
      point: {
        x: (x256 - letterbox.padX) / letterbox.scale,
        y: (y256 - letterbox.padY) / letterbox.scale
      },
      peak: maxVal
    };
  }

  /**
   * Run neural document corner detection.
   * Returns { corners, peaks, avgConf, minConf, found, inferenceMs, heatmapSize } or null if unavailable.
   */
  async function detectCorners(imgData) {
    const sess = await init();
    if (!sess) return null;

    const t0 = performance.now();
    const lb = imgDataToBGRTensor(imgData);
    const inputName = sess.inputNames[0] || 'img';
    const results = await sess.run({ [inputName]: lb.tensor });
    const outputName = sess.outputNames[0] || 'heatmap';
    const outTensor = results[outputName];
    const dims = outTensor.dims; // [1, 4, hmH, hmW]
    const hmData = outTensor.data;
    const hmH = dims[2], hmW = dims[3];
    const plane = hmH * hmW;

    const rawPts = [];
    const peaks = [];
    for (let c = 0; c < 4; c++) {
      const { point, peak } = extractCornerFromHeatmap(hmData, c * plane, hmW, hmH, lb);
      if (point) rawPts.push(point);
      peaks.push(peak);
    }

    const inferenceMs = Math.round(performance.now() - t0);
    const avgConf = peaks.reduce((a, b) => a + b, 0) / 4;
    const minConf = Math.min(...peaks);

    // Ensure quad is valid (non-degenerate, 4 distinct points)
    let valid = rawPts.length === 4 && avgConf >= 0.25 && minConf >= 0.08;
    let corners = valid ? DocScanner.orderQuad(rawPts) : null;
    if (valid) {
      // Signed shoelace area check (ignore collapsed/tiny quads)
      let area = 0;
      for (let i = 0; i < 4; i++) {
        const a = corners[i], b = corners[(i + 1) % 4];
        area += a.x * b.y - b.x * a.y;
      }
      area = Math.abs(area) * 0.5;
      if (area < imgData.width * imgData.height * 0.04) valid = false;
    }

    return {
      corners,
      peaks,
      avgConf,
      minConf,
      found: valid,
      inferenceMs,
      heatmapSize: [hmW, hmH]
    };
  }

  global.AIDetector = {
    init,
    onStatus,
    getStatus: () => ({ status, lastError }),
    detectCorners
  };
})(window);
