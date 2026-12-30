/* app.js — Interactive UI controller for DocScan Local */
(function () {
  'use strict';

  const PREVIEW_W = 860;
  const SRC_PAD = 36; // padding around source image so out-of-frame corners stay draggable
  const isTouchUI = () => (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || window.innerWidth <= 820;
  const handleRadius = () => isTouchUI() ? 17 : 11;
  const hitRadius = () => isTouchUI() ? 58 : 34;

  const state = {
    appMode: 'doc',  // 'doc' | 'idcard'
    pages: [],       // [{ id, name, srcCanvas, srcData, det, mode, corners, rotation, thumbUrl }]
    activeIdx: -1,
    settings: {
      detector: 'ai', // 'ai' | 'classic'
      preset: 'auto',
      aspect: 'a4',
      dpi: 150,
      whiteClean: 60,
      contrast: 1.14,
      sharpness: 0.42,
      marginPct: 4.2,
      showEdges: false
    },
    idCard: {
      front: null,   // { name, srcCanvas, srcData, corners, _warped, _cacheKey }
      back: null,
      activeSide: 'front',
      layout: 'a4',  // 'a4' | 'compact' | 'side'
      preset: 'auto',
      dpi: 150,
      rounded: true,
      border: true,
      wmEnabled: false,
      wmText: '仅供办理业务使用，他用无效',
      whiteClean: 46,
      sharpness: 0.34,
      draggingCorner: -1,
      viewScale: 1,
      viewOffX: 0,
      viewOffY: 0,
      renderTimer: null
    },
    draggingCorner: -1,
    dragPos: null,
    viewScale: 1,
    viewOffX: 0,
    viewOffY: 0,
    lastRectified: null,
    renderTimer: null
  };

  // Load persisted settings (default new installs to 'auto' balanced AI enhance)
  try {
    const saved = JSON.parse(localStorage.getItem('docscan_local_settings') || 'null');
    if (saved) Object.assign(state.settings, saved);
  } catch (_) {}

  const saveSettings = () => {
    try { localStorage.setItem('docscan_local_settings', JSON.stringify(state.settings)); } catch (_) {}
  };

  // DOM helpers
  const $ = id => document.getElementById(id);
  const fileInput = $('file-input');
  const dropzone = $('dropzone');
  const editor = $('editor');
  const srcCanvas = $('src-canvas');
  const outCanvas = $('out-canvas');
  const srcCtx = srcCanvas.getContext('2d');
  const outCtx = outCanvas.getContext('2d');
  const scanMeta = $('scan-meta');
  const busyBadge = $('busy-badge');
  const queueBar = $('queue-bar');
  const queueList = $('queue-list');
  const btnJPG = $('btn-dl-jpg');
  const btnPNG = $('btn-dl-png');
  const btnPDF = $('btn-dl-pdf');

  // Sync UI controls with settings
  function syncControls() {
    document.querySelectorAll('#seg-detector .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === state.settings.detector));
    document.querySelectorAll('#seg-preset .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === state.settings.preset));
    document.querySelectorAll('#mobile-quick-bar .qbtn').forEach(b => b.classList.toggle('active', b.dataset.qpreset === state.settings.preset));
    document.querySelectorAll('#seg-aspect .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === state.settings.aspect));
    document.querySelectorAll('#seg-dpi .seg-btn').forEach(b => b.classList.toggle('active', Number(b.dataset.val) === state.settings.dpi));
    $('sl-white').value = state.settings.whiteClean;
    $('val-white').textContent = state.settings.whiteClean;
    $('sl-contrast').value = state.settings.contrast;
    $('val-contrast').textContent = Number(state.settings.contrast).toFixed(2);
    $('sl-sharp').value = state.settings.sharpness;
    $('val-sharp').textContent = Number(state.settings.sharpness).toFixed(2);
    $('sl-margin').value = state.settings.marginPct;
    $('val-margin').textContent = Number(state.settings.marginPct).toFixed(1) + '%';
    $('chk-edges').checked = state.settings.showEdges;

    const p = activePage();
    if (p) {
      document.querySelectorAll('#seg-mode .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.val === p.mode));
    }
  }

  function activePage() {
    return state.activeIdx >= 0 ? state.pages[state.activeIdx] : null;
  }

  // ---------- Image loading & rotation ----------

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = err => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  function imageToCanvas(img, maxSide) {
    let w = img.naturalWidth || img.width;
    let h = img.naturalHeight || img.height;
    if (maxSide && Math.max(w, h) > maxSide) {
      const s = maxSide / Math.max(w, h);
      w = Math.round(w * s); h = Math.round(h * s);
    }
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return c;
  }

  function rotateCanvas90(src) {
    const c = document.createElement('canvas');
    c.width = src.height;
    c.height = src.width;
    const ctx = c.getContext('2d');
    ctx.translate(c.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, 0, 0);
    return c;
  }

  // ---------- Unified Hybrid AI + Classic Detection ----------

  async function detectDocumentSmart(srcData) {
    if (state.settings.detector === 'ai' && window.AIDetector) {
      try {
        const ai = await AIDetector.detectCorners(srcData);
        if (ai && ai.found && ai.corners) {
          const det = DocScanner.refineFromAIQuad(srcData, ai.corners);
          det.aiConf = ai.avgConf;
          det.aiMs = ai.inferenceMs;
          det.source = 'ai';
          return det;
        }
      } catch (err) {
        console.warn('AI doc detect failed, falling back to classic CV:', err);
      }
    }
    const det = DocScanner.detectDocument(srcData);
    det.source = 'classic';
    return det;
  }

  async function detectIDCardSmart(srcData) {
    if (state.settings.detector === 'ai' && window.AIDetector) {
      try {
        const ai = await AIDetector.detectCorners(srcData);
        if (ai && ai.found && ai.corners) {
          const det = DocScanner.refineIDCardFromAIQuad(srcData, ai.corners);
          det.aiConf = ai.avgConf;
          det.aiMs = ai.inferenceMs;
          det.source = 'ai';
          return det;
        }
      } catch (err) {
        console.warn('AI ID card detect failed, falling back to classic CV:', err);
      }
    }
    const det = DocScanner.detectIDCard(srcData);
    det.source = 'classic';
    return det;
  }

  async function addFiles(files) {
    const list = Array.from(files).filter(f => f.type.startsWith('image/'));
    if (!list.length) return;
    busyBadge.classList.remove('hidden');

    for (const file of list) {
      const img = await loadImageFile(file);
      // Keep full resolution up to 2400px longest side (plenty for 300 DPI print & fast browser processing)
      const srcCanvas = imageToCanvas(img, 2400);
      const srcData = srcCanvas.getContext('2d').getImageData(0, 0, srcCanvas.width, srcCanvas.height);
      const det = await detectDocumentSmart(srcData);
      const mode = det.recommendedMode;
      const corners = (mode === 'frame' ? det.frameCorners : det.paperCorners).map(p => ({ x: p.x, y: p.y }));

      // Tiny thumbnail
      const tc = imageToCanvas(srcCanvas, 120);
      state.pages.push({
        id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        name: file.name || 'scan.jpg',
        srcCanvas,
        srcData,
        det,
        mode,
        corners,
        thumbUrl: tc.toDataURL('image/jpeg', 0.72)
      });
    }

    dropzone.classList.add('hidden');
    editor.classList.remove('hidden');
    btnJPG.disabled = btnPNG.disabled = btnPDF.disabled = false;

    if (state.activeIdx < 0) state.activeIdx = 0;
    else state.activeIdx = state.pages.length - 1;

    renderQueue();
    syncControls();
    drawSource();
    scheduleScanRender(true);
  }

  // ---------- Queue strip ----------

  function renderQueue() {
    if (state.pages.length === 0) {
      queueBar.classList.add('hidden');
      dropzone.classList.remove('hidden');
      editor.classList.add('hidden');
      btnJPG.disabled = btnPNG.disabled = btnPDF.disabled = true;
      return;
    }
    queueBar.classList.toggle('hidden', state.pages.length < 1);
    queueList.innerHTML = '';
    state.pages.forEach((p, idx) => {
      const el = document.createElement('div');
      el.className = 'thumb' + (idx === state.activeIdx ? ' active' : '');
      el.innerHTML = `
        <img src="${p.thumbUrl}" alt="">
        <div class="thumb-meta">
          <span class="thumb-name"></span>
          <span class="thumb-num">Page ${idx + 1}</span>
        </div>
        <button class="thumb-del" type="button" title="Remove page">&times;</button>
      `;
      el.querySelector('.thumb-name').textContent = p.name;
      el.addEventListener('click', e => {
        if (e.target.classList.contains('thumb-del')) return;
        state.activeIdx = idx;
        state.lastRectified = null;
        syncControls();
        renderQueue();
        drawSource();
        scheduleScanRender(true);
      });
      el.querySelector('.thumb-del').addEventListener('click', e => {
        e.stopPropagation();
        state.pages.splice(idx, 1);
        if (state.activeIdx >= state.pages.length) state.activeIdx = state.pages.length - 1;
        state.lastRectified = null;
        renderQueue();
        if (state.activeIdx >= 0) {
          syncControls();
          drawSource();
          scheduleScanRender(true);
        }
      });
      queueList.appendChild(el);
    });
  }

  // ---------- Source canvas + draggable 4-corner handles + loupe ----------

  function drawSource() {
    const p = activePage();
    if (!p) return;
    const sw = p.srcCanvas.width, sh = p.srcCanvas.height;

    // Fit source + padding inside reasonable backing canvas resolution
    const maxDisplay = 960;
    const s = Math.min(1, maxDisplay / Math.max(sw, sh));
    const drawW = Math.round(sw * s);
    const drawH = Math.round(sh * s);
    const pad = SRC_PAD;

    srcCanvas.width = drawW + pad * 2;
    srcCanvas.height = drawH + pad * 2;
    state.viewScale = s;
    state.viewOffX = pad;
    state.viewOffY = pad;

    const toC = pt => ({ x: pad + pt.x * s, y: pad + pt.y * s });

    srcCtx.clearRect(0, 0, srcCanvas.width, srcCanvas.height);

    // Subtle dark frame border behind padded photo area
    srcCtx.fillStyle = '#d3dae4';
    srcCtx.fillRect(0, 0, srcCanvas.width, srcCanvas.height);
    srcCtx.drawImage(p.srcCanvas, pad, pad, drawW, drawH);

    // Darken exterior outside quad slightly
    const cPts = p.corners.map(toC);
    srcCtx.save();
    srcCtx.fillStyle = 'rgba(15, 23, 42, 0.34)';
    srcCtx.beginPath();
    srcCtx.rect(0, 0, srcCanvas.width, srcCanvas.height);
    srcCtx.moveTo(cPts[0].x, cPts[0].y);
    srcCtx.lineTo(cPts[3].x, cPts[3].y);
    srcCtx.lineTo(cPts[2].x, cPts[2].y);
    srcCtx.lineTo(cPts[1].x, cPts[1].y);
    srcCtx.closePath();
    srcCtx.fill('evenodd');
    srcCtx.restore();

    // Optional detected edge dots
    if (state.settings.showEdges && p.det) {
      const lists = p.mode === 'frame' ? p.det.frameInliers : p.det.paperInliers;
      srcCtx.fillStyle = p.mode === 'frame' ? '#22c55e' : '#06b6d4';
      for (const side of lists || []) {
        for (const pt of side) {
          const cp = toC(pt);
          srcCtx.beginPath();
          srcCtx.arc(cp.x, cp.y, 2.2, 0, Math.PI * 2);
          srcCtx.fill();
        }
      }
    }

    // Quad outline
    srcCtx.strokeStyle = p.mode === 'frame' ? '#ec4899' : '#0ea5e9';
    srcCtx.lineWidth = 2.6;
    srcCtx.beginPath();
    srcCtx.moveTo(cPts[0].x, cPts[0].y);
    for (let i = 1; i < 4; i++) srcCtx.lineTo(cPts[i].x, cPts[i].y);
    srcCtx.closePath();
    srcCtx.stroke();

    // Corner handles (larger on mobile touchscreens for accurate fingertip dragging)
    const hr = handleRadius();
    const labels = ['TL', 'TR', 'BR', 'BL'];
    cPts.forEach((pt, idx) => {
      const active = idx === state.draggingCorner;
      srcCtx.beginPath();
      srcCtx.arc(pt.x, pt.y, active ? hr + 4 : hr, 0, Math.PI * 2);
      srcCtx.fillStyle = active ? '#facc15' : '#ffffff';
      srcCtx.fill();
      srcCtx.lineWidth = isTouchUI() ? 3.5 : 3;
      srcCtx.strokeStyle = p.mode === 'frame' ? '#db2777' : '#0284c7';
      srcCtx.stroke();

      srcCtx.fillStyle = '#0f172a';
      srcCtx.font = `bold ${isTouchUI() ? 11 : 8.5}px -apple-system, sans-serif`;
      srcCtx.textAlign = 'center';
      srcCtx.textBaseline = 'middle';
      srcCtx.fillText(labels[idx], pt.x, pt.y + 0.5);
    });

    // Precision magnifier loupe while dragging (placed well above fingertip on touch devices)
    if (state.draggingCorner >= 0) {
      const pt = p.corners[state.draggingCorner];
      const cp = toC(pt);
      const r = isTouchUI() ? 66 : 56;
      const lx = isTouchUI()
        ? Math.max(r + 12, Math.min(srcCanvas.width - r - 12, cp.x))
        : (cp.x < srcCanvas.width * 0.5 ? srcCanvas.width - r - 18 : r + 18);
      const ly = isTouchUI()
        ? (cp.y > r * 2 + 24 ? cp.y - r - 42 : Math.min(srcCanvas.height - r - 12, cp.y + r + 48))
        : (cp.y < srcCanvas.height * 0.5 ? srcCanvas.height - r - 18 : r + 18);
      const zoom = 2.4;

      srcCtx.save();
      srcCtx.beginPath();
      srcCtx.arc(lx, ly, r, 0, Math.PI * 2);
      srcCtx.fillStyle = '#e2e8f0';
      srcCtx.fill();
      srcCtx.clip();
      const srcPatch = (r * 2) / zoom;
      srcCtx.drawImage(
        p.srcCanvas,
        pt.x - srcPatch * 0.5, pt.y - srcPatch * 0.5, srcPatch, srcPatch,
        lx - r, ly - r, r * 2, r * 2
      );
      // Crosshair
      srcCtx.strokeStyle = '#ef4444';
      srcCtx.lineWidth = 1.5;
      srcCtx.beginPath();
      srcCtx.moveTo(lx - 14, ly); srcCtx.lineTo(lx + 14, ly);
      srcCtx.moveTo(lx, ly - 14); srcCtx.lineTo(lx, ly + 14);
      srcCtx.stroke();
      srcCtx.restore();

      srcCtx.beginPath();
      srcCtx.arc(lx, ly, r, 0, Math.PI * 2);
      srcCtx.lineWidth = 3;
      srcCtx.strokeStyle = '#fff';
      srcCtx.stroke();
    }
  }

  function pointerToImageCoords(e) {
    const rect = srcCanvas.getBoundingClientRect();
    const cx = (e.clientX - rect.left) * (srcCanvas.width / rect.width);
    const cy = (e.clientY - rect.top) * (srcCanvas.height / rect.height);
    return {
      cx, cy,
      ix: (cx - state.viewOffX) / state.viewScale,
      iy: (cy - state.viewOffY) / state.viewScale
    };
  }

  srcCanvas.addEventListener('pointerdown', e => {
    const p = activePage();
    if (!p) return;
    const { cx, cy } = pointerToImageCoords(e);
    const pad = state.viewOffX, s = state.viewScale;
    let best = -1, bestD = hitRadius();
    p.corners.forEach((pt, idx) => {
      const d = Math.hypot(cx - (pad + pt.x * s), cy - (pad + pt.y * s));
      if (d < bestD) { bestD = d; best = idx; }
    });
    if (best >= 0) {
      state.draggingCorner = best;
      srcCanvas.setPointerCapture(e.pointerId);
      drawSource();
    }
  });

  srcCanvas.addEventListener('pointermove', e => {
    const p = activePage();
    if (!p) return;
    if (state.draggingCorner < 0) return;
    const { ix, iy } = pointerToImageCoords(e);
    // Allow dragging slightly outside image bounds for cropped-corner reconstruction
    const padImg = Math.max(p.srcCanvas.width, p.srcCanvas.height) * 0.08;
    p.corners[state.draggingCorner] = {
      x: Math.max(-padImg, Math.min(p.srcCanvas.width + padImg, ix)),
      y: Math.max(-padImg, Math.min(p.srcCanvas.height + padImg, iy))
    };
    drawSource();
    scheduleScanRender(true);
  });

  const endDrag = () => {
    if (state.draggingCorner >= 0) {
      state.draggingCorner = -1;
      drawSource();
      scheduleScanRender(true);
    }
  };
  srcCanvas.addEventListener('pointerup', endDrag);
  srcCanvas.addEventListener('pointercancel', endDrag);

  // ---------- Scan rendering ----------

  function computeMarginFracs(p, outW, outH) {
    if (p.mode !== 'frame') return { mx: 0, my: 0, whiteMargin: false };
    const mx = state.settings.marginPct / 100;
    // Match visual margin thickness on vertical edge to horizontal edge
    const my = mx * (outW / outH);
    return { mx, my, whiteMargin: mx > 0.001 };
  }

  function renderScanForPage(p, targetW, forceRewarp) {
    const estRatio = DocScanner.quadAspectRatio(p.corners, p.srcCanvas.width, p.srcCanvas.height);
    const { outW, outH } = DocScanner.computeOutputSize(state.settings.aspect, targetW, estRatio);
    const { mx, my, whiteMargin } = computeMarginFracs(p, outW, outH);

    let rectified;
    if (forceRewarp || !p._cached || p._cached.w !== outW || p._cached.h !== outH || p._cached.mx !== mx || p._cached.my !== my) {
      rectified = DocScanner.warpPerspective(p.srcData, p.corners, {
        outW, outH, marginX: mx, marginY: my, whiteMargin
      });
      if (targetW === PREVIEW_W) {
        p._cached = { w: outW, h: outH, mx, my, img: rectified };
      }
    } else {
      rectified = p._cached.img;
    }

    const enhanced = DocScanner.enhanceScan(rectified, {
      preset: state.settings.preset,
      whiteClean: state.settings.whiteClean,
      contrast: state.settings.contrast,
      sharpness: state.settings.sharpness
    });
    return { imgData: enhanced, outW, outH };
  }

  function scheduleScanRender(rewarp) {
    clearTimeout(state.renderTimer);
    state.renderTimer = setTimeout(() => {
      const p = activePage();
      if (!p) return;
      const t0 = performance.now();
      busyBadge.classList.remove('hidden');
      const { imgData, outW, outH } = renderScanForPage(p, PREVIEW_W, rewarp);
      outCanvas.width = outW;
      outCanvas.height = outH;
      outCtx.putImageData(imgData, 0, 0);
      const ms = Math.round(performance.now() - t0);
      const expTargetW = state.settings.dpi === 300 ? 2480 : 1240;
      const estRatio = DocScanner.quadAspectRatio(p.corners, p.srcCanvas.width, p.srcCanvas.height);
      const { outW: expW, outH: expH } = DocScanner.computeOutputSize(state.settings.aspect, expTargetW, estRatio);
      const detTag = p.det && p.det.source === 'ai'
        ? `AI ${Math.round((p.det.aiConf || 0) * 100)}%`
        : 'Classic CV';
      scanMeta.textContent = `${detTag} · ${expW} × ${expH} px (${state.settings.dpi} DPI) · ${ms} ms`;
      busyBadge.classList.add('hidden');
    }, rewarp ? 30 : 18);
  }

  // ---------- Full-res exports ----------

  function renderFullCanvas(p) {
    const targetW = state.settings.dpi === 300 ? 2480 : 1240;
    const { imgData, outW, outH } = renderScanForPage(p, targetW, true);
    const c = document.createElement('canvas');
    c.width = outW; c.height = outH;
    c.getContext('2d').putImageData(imgData, 0, 0);
    return c;
  }

  function baseName(filename) {
    return (filename || 'scan').replace(/\.[^.]+$/, '') + '_scanned';
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Saved ' + filename);
  }

  function exportSingleImage(mime, ext) {
    const p = activePage();
    if (!p) return;
    busyBadge.classList.remove('hidden');
    setTimeout(() => {
      const c = renderFullCanvas(p);
      c.toBlob(blob => {
        if (blob) downloadBlob(blob, baseName(p.name) + ext);
        busyBadge.classList.add('hidden');
      }, mime, 0.94);
    }, 20);
  }

  function exportPDF(allPages) {
    const targets = allPages ? state.pages : (activePage() ? [activePage()] : []);
    if (!targets.length) return;
    busyBadge.classList.remove('hidden');
    setTimeout(() => {
      const pdfPages = targets.map(p => {
        const c = renderFullCanvas(p);
        const dataUrl = c.toDataURL('image/jpeg', 0.93);
        const bytes = MiniPDF.dataURLToBytes(dataUrl);
        let pw = 595.28, ph = 841.89;
        if (state.settings.aspect === 'letter') { pw = 612; ph = 792; }
        else if (state.settings.aspect === 'auto') { ph = pw * (c.height / c.width); }
        if (c.width > c.height) { const t = pw; pw = ph; ph = t; }
        return { jpegBytes: bytes, widthPx: c.width, heightPx: c.height, pageWidthPt: pw, pageHeightPt: ph };
      });
      const blob = MiniPDF.buildPDF(pdfPages);
      const fname = targets.length > 1 ? 'scanned_documents.pdf' : baseName(targets[0].name) + '.pdf';
      downloadBlob(blob, fname);
      busyBadge.classList.add('hidden');
    }, 20);
  }

  // ---------- Event wiring ----------

  // File & camera pickers
  const cameraInput = $('camera-input');
  const btnCamera = $('btn-camera');
  if (btnCamera && cameraInput) {
    btnCamera.addEventListener('click', () => cameraInput.click());
    cameraInput.addEventListener('change', e => {
      addFiles(e.target.files);
      cameraInput.value = '';
    });
  }

  // Mobile step tabs (Crop | Preview | Adjust)
  document.querySelectorAll('#mobile-doc-tabs .mtab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.mtab;
      editor.setAttribute('data-mobile-tab', tab);
      document.querySelectorAll('#mobile-doc-tabs .mtab-btn').forEach(b => b.classList.toggle('active', b === btn));
      if (tab === 'crop') drawSource();
      if (tab === 'preview') scheduleScanRender(false);
    });
  });

  // Mobile quick filter bar directly beneath Preview
  document.querySelectorAll('#mobile-quick-bar .qbtn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.settings.preset = btn.dataset.qpreset;
      saveSettings(); syncControls(); scheduleScanRender(false);
    });
  });

  $('btn-browse').addEventListener('click', () => fileInput.click());
  $('btn-add').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', e => {
    addFiles(e.target.files);
    fileInput.value = '';
  });

  // Drag & drop across entire window
  let dragDepth = 0;
  window.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; if (state.appMode === 'doc') dropzone.classList.add('drag-over'); });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('dragleave', () => { dragDepth--; if (dragDepth <= 0) { dragDepth = 0; dropzone.classList.remove('drag-over'); } });
  window.addEventListener('drop', e => {
    e.preventDefault(); dragDepth = 0; dropzone.classList.remove('drag-over');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      if (state.appMode === 'idcard') addIDCardFiles(e.dataTransfer.files);
      else addFiles(e.dataTransfer.files);
    }
  });

  // Paste from clipboard
  window.addEventListener('paste', e => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    if (state.appMode === 'idcard') addIDCardFiles(files);
    else addFiles(files);
  });

  // Segmented buttons
  document.querySelectorAll('#seg-detector .seg-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      state.settings.detector = btn.dataset.val;
      saveSettings(); syncControls();
      const p = activePage();
      if (!p) return;
      busyBadge.classList.remove('hidden');
      p.det = await detectDocumentSmart(p.srcData);
      p.mode = p.det.recommendedMode;
      p.corners = (p.mode === 'frame' ? p.det.frameCorners : p.det.paperCorners).map(pt => ({ x: pt.x, y: pt.y }));
      p._cached = null;
      syncControls(); drawSource(); scheduleScanRender(true);
    });
  });

  document.querySelectorAll('#seg-mode .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = activePage();
      if (!p) return;
      p.mode = btn.dataset.val;
      p.corners = (p.mode === 'frame' ? p.det.frameCorners : p.det.paperCorners).map(pt => ({ x: pt.x, y: pt.y }));
      p._cached = null;
      syncControls();
      drawSource();
      scheduleScanRender(true);
    });
  });

  document.querySelectorAll('#seg-preset .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.settings.preset = btn.dataset.val;
      saveSettings(); syncControls(); scheduleScanRender(false);
    });
  });

  document.querySelectorAll('#seg-aspect .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.settings.aspect = btn.dataset.val;
      saveSettings(); syncControls(); scheduleScanRender(true);
    });
  });

  document.querySelectorAll('#seg-dpi .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.settings.dpi = Number(btn.dataset.val);
      saveSettings(); syncControls(); scheduleScanRender(false);
    });
  });

  // Sliders
  $('sl-white').addEventListener('input', e => {
    state.settings.whiteClean = Number(e.target.value);
    $('val-white').textContent = state.settings.whiteClean;
    saveSettings(); scheduleScanRender(false);
  });
  $('sl-contrast').addEventListener('input', e => {
    state.settings.contrast = Number(e.target.value);
    $('val-contrast').textContent = state.settings.contrast.toFixed(2);
    saveSettings(); scheduleScanRender(false);
  });
  $('sl-sharp').addEventListener('input', e => {
    state.settings.sharpness = Number(e.target.value);
    $('val-sharp').textContent = state.settings.sharpness.toFixed(2);
    saveSettings(); scheduleScanRender(false);
  });
  $('sl-margin').addEventListener('input', e => {
    state.settings.marginPct = Number(e.target.value);
    $('val-margin').textContent = state.settings.marginPct.toFixed(1) + '%';
    saveSettings(); scheduleScanRender(true);
  });

  $('chk-edges').addEventListener('change', e => {
    state.settings.showEdges = e.target.checked;
    saveSettings(); drawSource();
  });

  $('btn-rotate').addEventListener('click', async () => {
    const p = activePage();
    if (!p) return;
    busyBadge.classList.remove('hidden');
    p.srcCanvas = rotateCanvas90(p.srcCanvas);
    p.srcData = p.srcCanvas.getContext('2d').getImageData(0, 0, p.srcCanvas.width, p.srcCanvas.height);
    p.det = await detectDocumentSmart(p.srcData);
    p.corners = (p.mode === 'frame' ? p.det.frameCorners : p.det.paperCorners).map(pt => ({ x: pt.x, y: pt.y }));
    p.thumbUrl = imageToCanvas(p.srcCanvas, 120).toDataURL('image/jpeg', 0.72);
    p._cached = null;
    renderQueue();
    drawSource();
    scheduleScanRender(true);
  });

  $('btn-redetect').addEventListener('click', async () => {
    const p = activePage();
    if (!p) return;
    busyBadge.classList.remove('hidden');
    p.det = await detectDocumentSmart(p.srcData);
    p.mode = p.det.recommendedMode;
    p.corners = (p.mode === 'frame' ? p.det.frameCorners : p.det.paperCorners).map(pt => ({ x: pt.x, y: pt.y }));
    p._cached = null;
    syncControls();
    drawSource();
    scheduleScanRender(true);
  });

  btnJPG.addEventListener('click', () => state.appMode === 'idcard' ? exportIDSheet('image/jpeg', '.jpg') : exportSingleImage('image/jpeg', '.jpg'));
  btnPNG.addEventListener('click', () => state.appMode === 'idcard' ? exportIDSheet('image/png', '.png') : exportSingleImage('image/png', '.png'));
  btnPDF.addEventListener('click', () => state.appMode === 'idcard' ? exportIDPDF() : exportPDF(false));
  $('btn-export-all-pdf').addEventListener('click', () => exportPDF(true));

  // ---------- 2-Side Chinese ID Card Combiner ----------

  const idStudio = $('idcard-studio');
  const idSrcCanvas = $('id-src-canvas');
  const idOutCanvas = $('id-out-canvas');
  const idSrcCtx = idSrcCanvas.getContext('2d');
  const idSrcEmpty = $('id-src-empty');
  const idMeta = $('id-meta');
  const btnIdFromQueue = $('btn-id-from-queue');

  function updateExportButtons() {
    if (state.appMode === 'idcard') {
      const ready = Boolean(state.idCard.front || state.idCard.back);
      btnJPG.disabled = btnPNG.disabled = btnPDF.disabled = !ready;
      $('btn-add').classList.add('hidden');
    } else {
      const ready = state.pages.length > 0;
      btnJPG.disabled = btnPNG.disabled = btnPDF.disabled = !ready;
      $('btn-add').classList.remove('hidden');
    }
  }

  function setAppMode(mode) {
    state.appMode = mode;
    $('tab-doc').classList.toggle('active', mode === 'doc');
    $('tab-doc').setAttribute('aria-selected', String(mode === 'doc'));
    $('tab-idcard').classList.toggle('active', mode === 'idcard');
    $('tab-idcard').setAttribute('aria-selected', String(mode === 'idcard'));

    if (mode === 'idcard') {
      dropzone.classList.add('hidden');
      editor.classList.add('hidden');
      idStudio.classList.remove('hidden');
      btnIdFromQueue.classList.toggle('hidden', state.pages.length < 2);
      renderIDSlots();
      drawIDSource();
      scheduleIDRender();
    } else {
      idStudio.classList.add('hidden');
      if (state.pages.length > 0) {
        dropzone.classList.add('hidden');
        editor.classList.remove('hidden');
      } else {
        dropzone.classList.remove('hidden');
        editor.classList.add('hidden');
      }
    }
    updateExportButtons();
  }

  $('tab-doc').addEventListener('click', () => setAppMode('doc'));
  $('tab-idcard').addEventListener('click', () => setAppMode('idcard'));

  async function makeIDSideFromCanvas(srcCanvas, name) {
    const srcData = srcCanvas.getContext('2d').getImageData(0, 0, srcCanvas.width, srcCanvas.height);
    const det = await detectIDCardSmart(srcData);
    return {
      name: name || 'id.jpg',
      srcCanvas,
      srcData,
      corners: det.corners.map(p => ({ x: p.x, y: p.y })),
      det,
      _warped: null,
      _cacheKey: ''
    };
  }

  function autoChooseIDSide(explicitSide) {
    if (explicitSide) return explicitSide;
    if (!state.idCard.front) return 'front';
    if (!state.idCard.back) return 'back';
    return state.idCard.activeSide;
  }

  async function loadIDSideFile(file, side) {
    if (!file || !file.type.startsWith('image/')) return;
    const img = await loadImageFile(file);
    const c = imageToCanvas(img, 2000);
    state.idCard[side] = await makeIDSideFromCanvas(c, file.name);
    state.idCard.activeSide = side;
    renderIDSlots();
    drawIDSource();
    scheduleIDRender();
    updateExportButtons();
  }

  async function addIDCardFiles(files, targetSide) {
    const list = Array.from(files).filter(f => f.type.startsWith('image/'));
    if (!list.length) return;
    if (list.length >= 2 && !targetSide) {
      await loadIDSideFile(list[0], 'front');
      await loadIDSideFile(list[1], 'back');
    } else {
      await loadIDSideFile(list[0], autoChooseIDSide(targetSide));
    }
  }

  function renderIDCardCanvas(sideObj, cardW) {
    if (!sideObj) return null;
    const cardH = Math.round(cardW * DocScanner.ID1_RATIO);
    const key = `${cardW}x${cardH}|${sideObj.corners.map(p => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(';')}`;
    let rectified;
    if (sideObj._warped && sideObj._cacheKey === key) {
      rectified = sideObj._warped;
    } else {
      rectified = DocScanner.warpPerspective(sideObj.srcData, sideObj.corners, {
        outW: cardW, outH: cardH, marginX: 0, marginY: 0, whiteMargin: false
      });
      if (cardW <= 660) {
        sideObj._warped = rectified;
        sideObj._cacheKey = key;
      }
    }
    const enhanced = DocScanner.enhanceScan(rectified, {
      preset: state.idCard.preset,
      whiteClean: state.idCard.whiteClean,
      contrast: 1.12,
      sharpness: state.idCard.sharpness
    });
    const out = document.createElement('canvas');
    out.width = cardW; out.height = cardH;
    out.getContext('2d').putImageData(enhanced, 0, 0);
    return out;
  }

  function renderIDSlots() {
    ['front', 'back'].forEach(side => {
      const slot = $('slot-' + side);
      const body = $('slot-' + side + '-body');
      const obj = state.idCard[side];
      slot.classList.toggle('active', state.idCard.activeSide === side);
      if (obj) {
        const preview = renderIDCardCanvas(obj, 320);
        body.innerHTML = '';
        if (preview) {
          const img = document.createElement('img');
          img.src = preview.toDataURL('image/jpeg', 0.85);
          body.appendChild(img);
        }
      } else {
        body.innerHTML = side === 'front'
          ? '<span class="id-slot-placeholder">Click or drop Front photo<br><small>人像面 (85.6 × 54 mm)</small></span>'
          : '<span class="id-slot-placeholder">Click or drop Back photo<br><small>国徽面 (85.6 × 54 mm)</small></span>';
      }
    });
    $('id-editor-title').textContent = state.idCard.activeSide === 'front'
      ? 'Adjust Corners — Front (人像面)'
      : 'Adjust Corners — Back (国徽面)';
  }

  function drawIDSource() {
    const obj = state.idCard[state.idCard.activeSide];
    if (!obj) {
      idSrcCanvas.classList.add('hidden');
      idSrcEmpty.classList.remove('hidden');
      return;
    }
    idSrcCanvas.classList.remove('hidden');
    idSrcEmpty.classList.add('hidden');

    const sw = obj.srcCanvas.width, sh = obj.srcCanvas.height;
    const maxDisplay = 780;
    const s = Math.min(1, maxDisplay / Math.max(sw, sh));
    const drawW = Math.round(sw * s), drawH = Math.round(sh * s);
    const pad = 28;
    idSrcCanvas.width = drawW + pad * 2;
    idSrcCanvas.height = drawH + pad * 2;
    state.idCard.viewScale = s;
    state.idCard.viewOffX = pad;
    state.idCard.viewOffY = pad;

    const toC = pt => ({ x: pad + pt.x * s, y: pad + pt.y * s });
    idSrcCtx.fillStyle = '#d3dae4';
    idSrcCtx.fillRect(0, 0, idSrcCanvas.width, idSrcCanvas.height);
    idSrcCtx.drawImage(obj.srcCanvas, pad, pad, drawW, drawH);

    const cPts = obj.corners.map(toC);
    idSrcCtx.save();
    idSrcCtx.fillStyle = 'rgba(15, 23, 42, 0.34)';
    idSrcCtx.beginPath();
    idSrcCtx.rect(0, 0, idSrcCanvas.width, idSrcCanvas.height);
    idSrcCtx.moveTo(cPts[0].x, cPts[0].y);
    idSrcCtx.lineTo(cPts[3].x, cPts[3].y);
    idSrcCtx.lineTo(cPts[2].x, cPts[2].y);
    idSrcCtx.lineTo(cPts[1].x, cPts[1].y);
    idSrcCtx.closePath();
    idSrcCtx.fill('evenodd');
    idSrcCtx.restore();

    idSrcCtx.strokeStyle = '#0ea5e9';
    idSrcCtx.lineWidth = 2.6;
    idSrcCtx.beginPath();
    idSrcCtx.moveTo(cPts[0].x, cPts[0].y);
    for (let i = 1; i < 4; i++) idSrcCtx.lineTo(cPts[i].x, cPts[i].y);
    idSrcCtx.closePath();
    idSrcCtx.stroke();

    const idHr = handleRadius();
    const labels = ['TL', 'TR', 'BR', 'BL'];
    cPts.forEach((pt, idx) => {
      const active = idx === state.idCard.draggingCorner;
      idSrcCtx.beginPath();
      idSrcCtx.arc(pt.x, pt.y, active ? idHr + 4 : idHr, 0, Math.PI * 2);
      idSrcCtx.fillStyle = active ? '#facc15' : '#ffffff';
      idSrcCtx.fill();
      idSrcCtx.lineWidth = isTouchUI() ? 3.5 : 2.8;
      idSrcCtx.strokeStyle = '#0284c7';
      idSrcCtx.stroke();
      idSrcCtx.fillStyle = '#0f172a';
      idSrcCtx.font = `bold ${isTouchUI() ? 11 : 8}px -apple-system, sans-serif`;
      idSrcCtx.textAlign = 'center';
      idSrcCtx.textBaseline = 'middle';
      idSrcCtx.fillText(labels[idx], pt.x, pt.y + 0.5);
    });

    if (state.idCard.draggingCorner >= 0) {
      const pt = obj.corners[state.idCard.draggingCorner];
      const cp = toC(pt);
      const r = isTouchUI() ? 58 : 46, zoom = 2.4;
      const lx = isTouchUI()
        ? Math.max(r + 12, Math.min(idSrcCanvas.width - r - 12, cp.x))
        : (cp.x < idSrcCanvas.width * 0.5 ? idSrcCanvas.width - r - 14 : r + 14);
      const ly = isTouchUI()
        ? (cp.y > r * 2 + 24 ? cp.y - r - 38 : Math.min(idSrcCanvas.height - r - 12, cp.y + r + 42))
        : (cp.y < idSrcCanvas.height * 0.5 ? idSrcCanvas.height - r - 14 : r + 14);
      idSrcCtx.save();
      idSrcCtx.beginPath(); idSrcCtx.arc(lx, ly, r, 0, Math.PI * 2);
      idSrcCtx.fillStyle = '#e2e8f0'; idSrcCtx.fill(); idSrcCtx.clip();
      const patch = (r * 2) / zoom;
      idSrcCtx.drawImage(obj.srcCanvas, pt.x - patch * 0.5, pt.y - patch * 0.5, patch, patch, lx - r, ly - r, r * 2, r * 2);
      idSrcCtx.strokeStyle = '#ef4444'; idSrcCtx.lineWidth = 1.5;
      idSrcCtx.beginPath();
      idSrcCtx.moveTo(lx - 12, ly); idSrcCtx.lineTo(lx + 12, ly);
      idSrcCtx.moveTo(lx, ly - 12); idSrcCtx.lineTo(lx, ly + 12);
      idSrcCtx.stroke();
      idSrcCtx.restore();
      idSrcCtx.beginPath(); idSrcCtx.arc(lx, ly, r, 0, Math.PI * 2);
      idSrcCtx.lineWidth = 2.5; idSrcCtx.strokeStyle = '#fff'; idSrcCtx.stroke();
    }
  }

  function idPointerToImageCoords(e) {
    const rect = idSrcCanvas.getBoundingClientRect();
    const cx = (e.clientX - rect.left) * (idSrcCanvas.width / rect.width);
    const cy = (e.clientY - rect.top) * (idSrcCanvas.height / rect.height);
    return {
      cx, cy,
      ix: (cx - state.idCard.viewOffX) / state.idCard.viewScale,
      iy: (cy - state.idCard.viewOffY) / state.idCard.viewScale
    };
  }

  idSrcCanvas.addEventListener('pointerdown', e => {
    const obj = state.idCard[state.idCard.activeSide];
    if (!obj) return;
    const { cx, cy } = idPointerToImageCoords(e);
    const pad = state.idCard.viewOffX, s = state.idCard.viewScale;
    let best = -1, bestD = hitRadius();
    obj.corners.forEach((pt, idx) => {
      const d = Math.hypot(cx - (pad + pt.x * s), cy - (pad + pt.y * s));
      if (d < bestD) { bestD = d; best = idx; }
    });
    if (best >= 0) {
      state.idCard.draggingCorner = best;
      idSrcCanvas.setPointerCapture(e.pointerId);
      drawIDSource();
    }
  });

  idSrcCanvas.addEventListener('pointermove', e => {
    const obj = state.idCard[state.idCard.activeSide];
    if (!obj || state.idCard.draggingCorner < 0) return;
    const { ix, iy } = idPointerToImageCoords(e);
    const padImg = Math.max(obj.srcCanvas.width, obj.srcCanvas.height) * 0.08;
    obj.corners[state.idCard.draggingCorner] = {
      x: Math.max(-padImg, Math.min(obj.srcCanvas.width + padImg, ix)),
      y: Math.max(-padImg, Math.min(obj.srcCanvas.height + padImg, iy))
    };
    drawIDSource();
    scheduleIDRender();
  });

  const endIDDrag = () => {
    if (state.idCard.draggingCorner >= 0) {
      state.idCard.draggingCorner = -1;
      drawIDSource();
      renderIDSlots();
      scheduleIDRender();
    }
  };
  idSrcCanvas.addEventListener('pointerup', endIDDrag);
  idSrcCanvas.addEventListener('pointercancel', endIDDrag);

  function buildCombinedIDCanvas(dpi) {
    const cardW = dpi === 300 ? 1011 : 506;
    const frontC = renderIDCardCanvas(state.idCard.front, cardW);
    const backC = renderIDCardCanvas(state.idCard.back, cardW);
    return DocScanner.composeIDSheet(frontC, backC, {
      dpi,
      layout: state.idCard.layout,
      rounded: state.idCard.rounded,
      border: state.idCard.border,
      watermark: state.idCard.wmEnabled ? state.idCard.wmText : ''
    });
  }

  function scheduleIDRender() {
    clearTimeout(state.idCard.renderTimer);
    state.idCard.renderTimer = setTimeout(() => {
      const sheet = buildCombinedIDCanvas(150);
      idOutCanvas.width = sheet.width;
      idOutCanvas.height = sheet.height;
      idOutCanvas.getContext('2d').drawImage(sheet, 0, 0);
      const scale = state.idCard.dpi / 150;
      const expW = Math.round(sheet.width * scale);
      const expH = Math.round(sheet.height * scale);
      const tag = state.idCard.layout === 'a4' ? 'A4 1:1 (85.6×54 mm)' : (state.idCard.layout === 'compact' ? 'Compact' : 'Side-by-Side');
      const activeObj = state.idCard[state.idCard.activeSide];
      const aiTag = activeObj && activeObj.det && activeObj.det.source === 'ai'
        ? `AI ${Math.round((activeObj.det.aiConf || 0) * 100)}% · `
        : '';
      idMeta.textContent = `${aiTag}${tag} · ${expW} × ${expH} px (${state.idCard.dpi} DPI)`;
    }, 25);
  }

  function exportIDSheet(mime, ext) {
    if (!state.idCard.front && !state.idCard.back) return;
    const sheet = buildCombinedIDCanvas(state.idCard.dpi);
    sheet.toBlob(blob => {
      if (blob) downloadBlob(blob, 'id_card_combined' + ext);
    }, mime, 0.95);
  }

  function exportIDPDF() {
    if (!state.idCard.front && !state.idCard.back) return;
    const sheet = buildCombinedIDCanvas(state.idCard.dpi);
    const bytes = MiniPDF.dataURLToBytes(sheet.toDataURL('image/jpeg', 0.94));
    let pw = 595.28, ph = 841.89;
    if (state.idCard.layout !== 'a4') {
      pw = sheet.width > sheet.height ? 841.89 : 595.28;
      ph = pw * (sheet.height / sheet.width);
    }
    const blob = MiniPDF.buildPDF([{ jpegBytes: bytes, widthPx: sheet.width, heightPx: sheet.height, pageWidthPt: pw, pageHeightPt: ph }]);
    downloadBlob(blob, 'id_card_combined.pdf');
  }

  // Slot clicks, drops, rotate, clear
  ['front', 'back'].forEach(side => {
    const slot = $('slot-' + side);
    const input = $('id-input-' + side);
    slot.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      state.idCard.activeSide = side;
      renderIDSlots();
      drawIDSource();
      if (!state.idCard[side]) input.click();
    });
    slot.addEventListener('dragover', e => { e.preventDefault(); slot.classList.add('drag-over'); });
    slot.addEventListener('dragleave', () => slot.classList.remove('drag-over'));
    slot.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation(); slot.classList.remove('drag-over');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        addIDCardFiles(e.dataTransfer.files, side);
      }
    });
    input.addEventListener('change', e => {
      if (e.target.files && e.target.files.length) loadIDSideFile(e.target.files[0], side);
      input.value = '';
    });
    $('btn-id-rot-' + side).addEventListener('click', async e => {
      e.stopPropagation();
      const obj = state.idCard[side];
      if (!obj) return;
      state.idCard[side] = await makeIDSideFromCanvas(rotateCanvas90(obj.srcCanvas), obj.name);
      state.idCard.activeSide = side;
      renderIDSlots();
      drawIDSource();
      scheduleIDRender();
    });
    $('btn-id-clear-' + side).addEventListener('click', e => {
      e.stopPropagation();
      state.idCard[side] = null;
      renderIDSlots();
      drawIDSource();
      scheduleIDRender();
      updateExportButtons();
    });
  });

  $('btn-id-swap').addEventListener('click', () => {
    const t = state.idCard.front;
    state.idCard.front = state.idCard.back;
    state.idCard.back = t;
    renderIDSlots();
    drawIDSource();
    scheduleIDRender();
    showToast('Swapped Front & Back');
  });

  $('btn-id-redetect').addEventListener('click', async () => {
    const obj = state.idCard[state.idCard.activeSide];
    if (!obj) return;
    obj.det = await detectIDCardSmart(obj.srcData);
    obj.corners = obj.det.corners.map(p => ({ x: p.x, y: p.y }));
    obj._warped = null;
    renderIDSlots();
    drawIDSource();
    scheduleIDRender();
  });

  btnIdFromQueue.addEventListener('click', async () => {
    if (state.pages.length < 2) return;
    state.idCard.front = await makeIDSideFromCanvas(state.pages[0].srcCanvas, state.pages[0].name);
    state.idCard.back = await makeIDSideFromCanvas(state.pages[1].srcCanvas, state.pages[1].name);
    state.idCard.activeSide = 'front';
    renderIDSlots();
    drawIDSource();
    scheduleIDRender();
    updateExportButtons();
  });

  // ID Card control bar
  document.querySelectorAll('#seg-id-layout .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.idCard.layout = btn.dataset.val;
      document.querySelectorAll('#seg-id-layout .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      scheduleIDRender();
    });
  });
  document.querySelectorAll('#seg-id-preset .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.idCard.preset = btn.dataset.val;
      document.querySelectorAll('#seg-id-preset .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderIDSlots();
      scheduleIDRender();
    });
  });
  document.querySelectorAll('#seg-id-dpi .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.idCard.dpi = Number(btn.dataset.val);
      document.querySelectorAll('#seg-id-dpi .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      scheduleIDRender();
    });
  });
  $('chk-id-rounded').addEventListener('change', e => { state.idCard.rounded = e.target.checked; scheduleIDRender(); });
  $('chk-id-border').addEventListener('change', e => { state.idCard.border = e.target.checked; scheduleIDRender(); });
  $('chk-id-wm').addEventListener('change', e => { state.idCard.wmEnabled = e.target.checked; scheduleIDRender(); });
  $('inp-id-wm').addEventListener('input', e => {
    state.idCard.wmText = e.target.value;
    if (!state.idCard.wmEnabled && e.target.value.trim()) {
      state.idCard.wmEnabled = true;
      $('chk-id-wm').checked = true;
    }
    scheduleIDRender();
  });
  $('sl-id-white').addEventListener('input', e => {
    state.idCard.whiteClean = Number(e.target.value);
    $('val-id-white').textContent = state.idCard.whiteClean;
    renderIDSlots();
    scheduleIDRender();
  });
  $('sl-id-sharp').addEventListener('input', e => {
    state.idCard.sharpness = Number(e.target.value);
    $('val-id-sharp').textContent = state.idCard.sharpness.toFixed(2);
    scheduleIDRender();
  });

  // Theme initialization (light / dark studio theme)
  const themeBtn = $('btn-theme');
  const applyTheme = t => {
    document.documentElement.setAttribute('data-theme', t);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#131926' : '#ffffff');
    try { localStorage.setItem('docscan_theme', t); } catch (_) {}
  };
  try {
    const savedTheme = localStorage.getItem('docscan_theme');
    if (savedTheme === 'dark' || savedTheme === 'light') applyTheme(savedTheme);
  } catch (_) {}
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') || 'light';
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });
  }

  // Subtle toast notification helper
  const toastEl = $('toast');
  let toastTimer = null;
  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2100);
  }

  // Hero shortcut to 2-side ID Card mode
  const btnHeroId = $('btn-hero-id');
  if (btnHeroId) btnHeroId.addEventListener('click', () => setAppMode('idcard'));

  // Reset tone sliders to balanced Auto defaults
  const btnResetTone = $('btn-reset-tone');
  if (btnResetTone) {
    btnResetTone.addEventListener('click', () => {
      state.settings.preset = 'auto';
      state.settings.whiteClean = 60;
      state.settings.contrast = 1.14;
      state.settings.sharpness = 0.42;
      state.settings.marginPct = 4.2;
      saveSettings(); syncControls(); scheduleScanRender(true);
      showToast('Tone reset to Auto defaults');
    });
  }

  // Press-and-hold "Compare Raw" peek on Scan Preview
  const btnCompare = $('btn-compare');
  const compareTag = $('compare-tag');
  if (btnCompare && compareTag) {
    const showRawPeek = () => {
      const p = activePage();
      if (!p || !p._cached || !p._cached.img) return;
      outCanvas.width = p._cached.w;
      outCanvas.height = p._cached.h;
      outCtx.putImageData(p._cached.img, 0, 0);
      btnCompare.classList.add('active');
      compareTag.classList.remove('hidden');
    };
    const restoreEnhanced = () => {
      if (!btnCompare.classList.contains('active')) return;
      btnCompare.classList.remove('active');
      compareTag.classList.add('hidden');
      scheduleScanRender(false);
    };
    btnCompare.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { btnCompare.setPointerCapture(e.pointerId); } catch (_) {}
      showRawPeek();
    });
    btnCompare.addEventListener('pointerup', restoreEnhanced);
    btnCompare.addEventListener('pointercancel', restoreEnhanced);
    btnCompare.addEventListener('pointerleave', restoreEnhanced);
  }

  // Initial sync & warm up local ONNX AI detector in background
  syncControls();
  updateExportButtons();
  const aiPill = $('ai-status-pill');
  if (window.AIDetector && aiPill) {
    AIDetector.onStatus((s, err) => {
      aiPill.className = 'ai-pill ' + s;
      if (s === 'ready') {
        aiPill.textContent = 'AI Ready';
        aiPill.title = 'DocAligner LCNet100 ONNX WASM ready (100% offline)';
      } else if (s === 'loading') {
        aiPill.textContent = 'AI loading…';
      } else if (s === 'failed') {
        aiPill.textContent = 'Classic CV';
        aiPill.title = 'AI unavailable (' + err + ') — using Classic CV fallback';
      } else {
        aiPill.textContent = 'AI idle';
      }
    });
    AIDetector.init();
  }

  // Debug / automated verification hook
  window.__docScanDebug = {
    getState: () => state,
    setAppMode,
    loadFromURL: async (url, name) => {
      const res = await fetch(url);
      const blob = await res.blob();
      const file = new File([blob], name || 'test.jpg', { type: blob.type || 'image/jpeg' });
      await addFiles([file]);
    }
  };
})();
