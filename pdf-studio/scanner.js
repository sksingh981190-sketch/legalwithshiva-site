/* Legal With Shiva — Smart Document Scanner Engine (100% Client-Side)
   Features: 4-corner perspective homography warp, zoom loupe, auto-edge detection,
   local illumination-division shadow removal (Magic Color / Crisp / B&W / Grayscale),
   unsharp mask sharpening, multi-page deck, pdf-lib export, and direct hand-off to Editor. */
(() => {
  'use strict';

  const FILTER_DEFAULTS = {
    magic:    { bright: 4,  contrast: 22, shadow: 75, sharp: 42 },
    crisp:    { bright: 12, contrast: 32, shadow: 90, sharp: 50 },
    bw:       { bright: 6,  contrast: 35, shadow: 92, sharp: 40 },
    gray:     { bright: 6,  contrast: 24, shadow: 78, sharp: 32 },
    original: { bright: 0,  contrast: 0,  shadow: 0,  sharp: 0  }
  };

  const PAGE_SIZES = {
    a4:     [595.28, 841.89],
    legal:  [612.00, 1008.00],
    letter: [612.00, 792.00]
  };

  const state = {
    pages: [],       // { id, name, srcCanvas, corners: [{x,y}x4 in 0..1], filter, tune, warpedCanvas, enhancedCanvas, thumbUrl }
    activeIdx: -1,
    view: 'crop',    // 'crop' | 'preview'
    dragCorner: -1,
    busy: false
  };

  const $ = (id) => document.getElementById(id);

  // Utility: create canvas from image element or canvas
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  function cloneCanvas(src, maxSide = 2200) {
    let w = src.width, h = src.height;
    if (Math.max(w, h) > maxSide) {
      const s = maxSide / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    }
    const c = makeCanvas(w, h);
    c.getContext('2d').drawImage(src, 0, 0, w, h);
    return c;
  }

  function defaultCorners() {
    return [
      { x: 0.03, y: 0.03 },
      { x: 0.97, y: 0.03 },
      { x: 0.97, y: 0.97 },
      { x: 0.03, y: 0.97 }
    ];
  }

  function uid() {
    return 'pg_' + Math.random().toString(36).slice(2, 9);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  // Solve 8x8 linear system Ax = b via Gaussian elimination with partial pivoting
  function solveLinear(A, b) {
    const n = b.length;
    const M = A.map((row, i) => row.concat([b[i]]));
    for (let col = 0; col < n; col++) {
      let maxRow = col;
      let maxVal = Math.abs(M[col][col]);
      for (let r = col + 1; r < n; r++) {
        const v = Math.abs(M[r][col]);
        if (v > maxVal) { maxVal = v; maxRow = r; }
      }
      if (maxVal < 1e-12) return null;
      if (maxRow !== col) { const tmp = M[col]; M[col] = M[maxRow]; M[maxRow] = tmp; }
      const pivot = M[col][col];
      for (let r = col + 1; r < n; r++) {
        const f = M[r][col] / pivot;
        for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
      }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
      let sum = M[r][n];
      for (let c = r + 1; c < n; c++) sum -= M[r][c] * x[c];
      x[r] = sum / M[r][r];
    }
    return x;
  }

  // Compute homography matrix mapping dst(u,v) -> src(x,y)
  function computeHomography(dstPts, srcPts) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const u = dstPts[i].x, v = dstPts[i].y;
      const x = srcPts[i].x, y = srcPts[i].y;
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
      b.push(y);
    }
    const h = solveLinear(A, b);
    if (!h) return null;
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  // Perspective-warp source canvas using normalized quad corners [TL, TR, BR, BL]
  function warpPerspective(srcCanvas, corners, maxOutSide = 1800) {
    const sw = srcCanvas.width, sh = srcCanvas.height;
    const srcPts = corners.map(p => ({ x: p.x * (sw - 1), y: p.y * (sh - 1) }));
    const wTop = dist(srcPts[0], srcPts[1]);
    const wBot = dist(srcPts[3], srcPts[2]);
    const hLeft = dist(srcPts[0], srcPts[3]);
    const hRight = dist(srcPts[1], srcPts[2]);
    let ow = Math.max(80, Math.round(Math.max(wTop, wBot)));
    let oh = Math.max(80, Math.round(Math.max(hLeft, hRight)));
    if (Math.max(ow, oh) > maxOutSide) {
      const scale = maxOutSide / Math.max(ow, oh);
      ow = Math.round(ow * scale);
      oh = Math.round(oh * scale);
    }

    const dstPts = [
      { x: 0, y: 0 },
      { x: ow - 1, y: 0 },
      { x: ow - 1, y: oh - 1 },
      { x: 0, y: oh - 1 }
    ];
    const H = computeHomography(dstPts, srcPts);
    if (!H) {
      const fallback = makeCanvas(ow, oh);
      fallback.getContext('2d').drawImage(srcCanvas, 0, 0, ow, oh);
      return fallback;
    }

    const srcData = srcCanvas.getContext('2d').getImageData(0, 0, sw, sh).data;
    const outCanvas = makeCanvas(ow, oh);
    const outCtx = outCanvas.getContext('2d');
    const outImg = outCtx.createImageData(ow, oh);
    const od = outImg.data;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = H;

    for (let v = 0; v < oh; v++) {
      const rowBase = v * ow * 4;
      const v1 = h1 * v + h2;
      const v4 = h4 * v + h5;
      const v7 = h7 * v + 1;
      for (let u = 0; u < ow; u++) {
        const w = h6 * u + v7;
        const sx = (h0 * u + v1) / w;
        const sy = (h3 * u + v4) / w;
        const di = rowBase + u * 4;

        if (sx < 0 || sy < 0 || sx >= sw - 1 || sy >= sh - 1) {
          const cx = clamp(Math.round(sx), 0, sw - 1);
          const cy = clamp(Math.round(sy), 0, sh - 1);
          const si = (cy * sw + cx) * 4;
          od[di] = srcData[si]; od[di + 1] = srcData[si + 1]; od[di + 2] = srcData[si + 2]; od[di + 3] = 255;
          continue;
        }
        const x0 = sx | 0, y0 = sy | 0;
        const fx = sx - x0, fy = sy - y0;
        const fx1 = 1 - fx, fy1 = 1 - fy;
        const i00 = (y0 * sw + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + sw * 4;
        const i11 = i01 + 4;
        const w00 = fx1 * fy1, w10 = fx * fy1, w01 = fx1 * fy, w11 = fx * fy;

        od[di]     = srcData[i00]     * w00 + srcData[i10]     * w10 + srcData[i01]     * w01 + srcData[i11]     * w11;
        od[di + 1] = srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
        od[di + 2] = srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
        od[di + 3] = 255;
      }
    }
    outCtx.putImageData(outImg, 0, 0);
    return outCanvas;
  }

  // Smart Auto-Detect paper edges (light document on darker surface)
  function autoDetectCorners(srcCanvas) {
    const targetW = 180;
    const scale = targetW / srcCanvas.width;
    const w = targetW;
    const h = Math.max(80, Math.round(srcCanvas.height * scale));
    const small = makeCanvas(w, h);
    const sctx = small.getContext('2d');
    sctx.drawImage(srcCanvas, 0, 0, w, h);
    const data = sctx.getImageData(0, 0, w, h).data;

    const lum = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }

    // Center median brightness represents paper; outer border represents desk
    let centerSum = 0, centerCnt = 0;
    for (let y = Math.floor(h * 0.3); y < Math.floor(h * 0.7); y++) {
      for (let x = Math.floor(w * 0.3); x < Math.floor(w * 0.7); x++) {
        centerSum += lum[y * w + x]; centerCnt++;
      }
    }
    const centerLum = centerSum / Math.max(1, centerCnt);

    let borderSum = 0, borderCnt = 0;
    for (let x = 0; x < w; x++) {
      borderSum += lum[x] + lum[(h - 1) * w + x]; borderCnt += 2;
    }
    for (let y = 0; y < h; y++) {
      borderSum += lum[y * w] + lum[y * w + w - 1]; borderCnt += 2;
    }
    const borderLum = borderSum / Math.max(1, borderCnt);

    // If low contrast between paper and desk, return safe subtle inset
    if (centerLum - borderLum < 22) {
      return defaultCorners();
    }

    const thresh = borderLum + (centerLum - borderLum) * 0.45;
    // Collect bright document pixels
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      if (lum[i] >= thresh) mask[i] = 1;
    }

    // Find extreme corners via x+y and x-y projections of foreground paper pixels
    let minSum = 1e9, maxSum = -1e9, minDiff = 1e9, maxDiff = -1e9;
    let tl = { x: 0.03, y: 0.03 }, tr = { x: 0.97, y: 0.03 };
    let br = { x: 0.97, y: 0.97 }, bl = { x: 0.03, y: 0.97 };

    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const idx = y * w + x;
        if (!mask[idx]) continue;
        // Require neighbor density to reject specular dots
        const nb = mask[idx - 1] + mask[idx + 1] + mask[idx - w] + mask[idx + w];
        if (nb < 3) continue;
        const s = x + y;
        const d = x - y;
        if (s < minSum) { minSum = s; tl = { x: x / w, y: y / h }; }
        if (s > maxSum) { maxSum = s; br = { x: x / w, y: y / h }; }
        if (d > maxDiff) { maxDiff = d; tr = { x: x / w, y: y / h }; }
        if (d < minDiff) { minDiff = d; bl = { x: x / w, y: y / h }; }
      }
    }

    // Sanity check area > 25% of frame
    const area = 0.5 * Math.abs(
      (tl.x * tr.y - tr.x * tl.y) +
      (tr.x * br.y - br.x * tr.y) +
      (br.x * bl.y - bl.x * br.y) +
      (bl.x * tl.y - tl.x * bl.y)
    );
    if (area < 0.25) return defaultCorners();
    return [tl, tr, br, bl].map(p => ({ x: clamp(p.x, 0.005, 0.995), y: clamp(p.y, 0.005, 0.995) }));
  }

  // Fast box-blur background illumination estimator for real flatbed shadow removal
  function estimateBackgroundLuminance(srcCanvas, blurPasses = 3) {
    const bw = Math.min(220, Math.max(96, Math.round(srcCanvas.width / 7)));
    const bh = Math.max(64, Math.round(srcCanvas.height * (bw / srcCanvas.width)));
    const bgC = makeCanvas(bw, bh);
    const bctx = bgC.getContext('2d');
    bctx.drawImage(srcCanvas, 0, 0, bw, bh);
    const img = bctx.getImageData(0, 0, bw, bh);
    const d = img.data;

    // Morphological dilation-ish bright bias so dark text doesn't pull down paper brightness
    let lum = new Float32Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) {
      const p = i * 4;
      lum[i] = Math.max(d[p], d[p + 1], d[p + 2]);
    }
    const maxTmp = new Float32Array(bw * bh);
    const radMax = 4;
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        let m = 0;
        const x0 = Math.max(0, x - radMax), x1 = Math.min(bw - 1, x + radMax);
        for (let k = x0; k <= x1; k++) { const v = lum[y * bw + k]; if (v > m) m = v; }
        maxTmp[y * bw + x] = m;
      }
    }
    for (let y = 0; y < bh; y++) {
      const y0 = Math.max(0, y - radMax), y1 = Math.min(bh - 1, y + radMax);
      for (let x = 0; x < bw; x++) {
        let m = 0;
        for (let k = y0; k <= y1; k++) { const v = maxTmp[k * bw + x]; if (v > m) m = v; }
        lum[y * bw + x] = m;
      }
    }

    // Separable box blur passes to smooth illumination field
    const tmp = new Float32Array(bw * bh);
    const r = 6;
    for (let pass = 0; pass < blurPasses; pass++) {
      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          let sum = 0, cnt = 0;
          const x0 = Math.max(0, x - r), x1 = Math.min(bw - 1, x + r);
          for (let k = x0; k <= x1; k++) { sum += lum[y * bw + k]; cnt++; }
          tmp[y * bw + x] = sum / cnt;
        }
      }
      for (let y = 0; y < bh; y++) {
        const y0 = Math.max(0, y - r), y1 = Math.min(bh - 1, y + r);
        for (let x = 0; x < bw; x++) {
          let sum = 0, cnt = 0;
          for (let k = y0; k <= y1; k++) { sum += tmp[k * bw + x]; cnt++; }
          lum[y * bw + x] = sum / cnt;
        }
      }
    }

    // Put back into canvas so we can smoothly upscale bilinearly with drawImage
    for (let i = 0; i < bw * bh; i++) {
      const v = clamp(Math.round(lum[i]), 32, 255);
      const p = i * 4;
      d[p] = d[p + 1] = d[p + 2] = v;
      d[p + 3] = 255;
    }
    bctx.putImageData(img, 0, 0);

    const fullBg = makeCanvas(srcCanvas.width, srcCanvas.height);
    const fctx = fullBg.getContext('2d');
    fctx.imageSmoothingEnabled = true;
    fctx.drawImage(bgC, 0, 0, fullBg.width, fullBg.height);
    return fctx.getImageData(0, 0, fullBg.width, fullBg.height).data;
  }

  // Apply real flatbed scan filter + illumination shadow lift + unsharp mask
  function enhanceDocument(warpedCanvas, filter, tune) {
    const w = warpedCanvas.width, h = warpedCanvas.height;
    const out = makeCanvas(w, h);
    const ctx = out.getContext('2d');
    ctx.drawImage(warpedCanvas, 0, 0);

    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const useBg = (filter !== 'original') && tune.shadow > 0;
    const bg = useBg ? estimateBackgroundLuminance(warpedCanvas, 3) : null;
    const shadowAmt = tune.shadow / 100;
    const brightOff = tune.bright * 1.45;
    const contrastFactor = Math.pow((tune.contrast + 100) / 100, 1.45);

    for (let i = 0; i < d.length; i += 4) {
      let r = d[i], g = d[i + 1], b = d[i + 2];

      if (bg) {
        const ref = Math.max(40, bg[i]);
        const norm = 250 / ref;
        const mix = 1 + (norm - 1) * shadowAmt;
        r *= mix; g *= mix; b *= mix;
      }

      if (filter === 'magic') {
        // Gentle white-paper lift + rich ink vibrance
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        if (l > 218) {
          const boost = (l - 218) * 0.65;
          r += boost; g += boost; b += boost;
        }
        // Subtle saturation bump for stamps/signatures/logos
        const avg = (r + g + b) / 3;
        r = avg + (r - avg) * 1.24;
        g = avg + (g - avg) * 1.24;
        b = avg + (b - avg) * 1.24;
      } else if (filter === 'crisp') {
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        if (l > 202) { r = 255; g = 255; b = 255; }
        else {
          const avg = (r + g + b) / 3;
          r = avg + (r - avg) * 1.15;
          g = avg + (g - avg) * 1.15;
          b = avg + (b - avg) * 1.15;
        }
      } else if (filter === 'gray') {
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        r = g = b = l;
      } else if (filter === 'bw') {
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        // Soft-edged crisp B&W curve (no jagged aliasing on thin text)
        const thr = 188 - tune.bright * 0.7;
        const bwv = l >= thr ? 255 : l <= thr - 42 ? 0 : ((l - (thr - 42)) / 42) * 255;
        r = g = b = bwv;
      }

      if (filter !== 'bw') {
        r = (r - 128) * contrastFactor + 128 + brightOff;
        g = (g - 128) * contrastFactor + 128 + brightOff;
        b = (b - 128) * contrastFactor + 128 + brightOff;
      }

      d[i]     = clamp(r, 0, 255);
      d[i + 1] = clamp(g, 0, 255);
      d[i + 2] = clamp(b, 0, 255);
    }

    // Lightweight unsharp mask sharpening
    if (tune.sharp > 0 && w > 8 && h > 8) {
      const amount = (tune.sharp / 100) * 0.75;
      const src = new Uint8ClampedArray(d);
      const stride = w * 4;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const idx = y * stride + x * 4;
          for (let c = 0; c < 3; c++) {
            const p = src[idx + c];
            const blur = (src[idx + c - 4] + src[idx + c + 4] + src[idx + c - stride] + src[idx + c + stride]) * 0.25;
            d[idx + c] = clamp(p + (p - blur) * amount, 0, 255);
          }
        }
      }
    }

    ctx.putImageData(img, 0, 0);
    return out;
  }

  function makeThumbUrl(canvas) {
    const t = makeCanvas(160, Math.round(160 * (canvas.height / canvas.width)));
    t.getContext('2d').drawImage(canvas, 0, 0, t.width, t.height);
    return t.toDataURL('image/jpeg', 0.76);
  }

  // Load files (images & PDF pages)
  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setBusy(true, `Loading ${files.length} file(s)…`);

    try {
      for (const file of files) {
        if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
          await importPdfPages(file);
        } else if (file.type.startsWith('image/')) {
          const bmp = await loadImageFile(file);
          const srcC = cloneCanvas(bmp, 2200);
          const corners = autoDetectCorners(srcC);
          const page = {
            id: uid(),
            name: file.name,
            srcCanvas: srcC,
            corners,
            filter: 'magic',
            tune: { ...FILTER_DEFAULTS.magic },
            warpedCanvas: null,
            enhancedCanvas: null,
            thumbUrl: makeThumbUrl(srcC)
          };
          state.pages.push(page);
        }
      }
      if (state.pages.length > 0 && state.activeIdx < 0) state.activeIdx = 0;
      else if (state.pages.length > 0) state.activeIdx = state.pages.length - 1;
      showStudio();
      setView('crop');
      renderAll();
      window.showToast(`Loaded ${state.pages.length} page(s). Drag corners & click Apply & Enhance!`);
    } catch (err) {
      console.error(err);
      window.showToast('Could not read file. Try JPG, PNG or a valid PDF.');
    } finally {
      setBusy(false);
    }
  }

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  async function importPdfPages(file) {
    if (!window.pdfjsLib) throw new Error('PDF.js still loading, try again in a second.');
    const buf = await file.arrayBuffer();
    const doc = await window.pdfjsLib.getDocument({ data: buf }).promise;
    for (let p = 1; p <= doc.numPages; p++) {
      setBusy(true, `Importing PDF page ${p}/${doc.numPages}…`);
      const pg = await doc.getPage(p);
      const vp = pg.getViewport({ scale: 2.0 });
      const c = makeCanvas(vp.width, vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: ctx, viewport: vp }).promise;
      state.pages.push({
        id: uid(),
        name: `${file.name} (p${p})`,
        srcCanvas: c,
        corners: [
          { x: 0, y: 0 }, { x: 1, y: 0 },
          { x: 1, y: 1 }, { x: 0, y: 1 }
        ],
        filter: 'magic',
        tune: { ...FILTER_DEFAULTS.magic },
        warpedCanvas: null,
        enhancedCanvas: null,
        thumbUrl: makeThumbUrl(c)
      });
    }
  }

  function showStudio() {
    const has = state.pages.length > 0;
    $('scanDropView').classList.toggle('hidden', has);
    $('scanStudioView').classList.toggle('hidden', !has);
  }

  function setBusy(on, text = 'Enhancing…') {
    state.busy = on;
    const ov = $('scanBusyOverlay');
    if (ov) ov.classList.toggle('hidden', !on);
    if ($('scanBusyText')) $('scanBusyText').textContent = text;
  }

  function activePage() {
    return state.pages[state.activeIdx] || null;
  }

  function setView(mode) {
    state.view = mode;
    $('scanViewCropBtn').classList.toggle('active', mode === 'crop');
    $('scanViewPreviewBtn').classList.toggle('active', mode === 'preview');
    $('scanCropWrap').classList.toggle('hidden', mode !== 'crop');
    $('scanPreviewWrap').classList.toggle('hidden', mode !== 'preview');
    $('scanStageHint').innerHTML = mode === 'crop'
      ? 'Drag the 4 golden corners around your paper edges, then click <strong>Apply &amp; Enhance →</strong>'
      : 'Pick a scan filter &amp; tweak sliders on the right for a <strong>real flatbed look</strong>.';
    renderActiveStage();
  }

  function renderAll() {
    renderThumbRail();
    syncControls();
    renderActiveStage();
  }

  function renderThumbRail() {
    const list = $('scanPageList');
    $('scanPageCount').textContent = state.pages.length;
    list.innerHTML = '';
    state.pages.forEach((pg, i) => {
      const card = document.createElement('div');
      card.className = 'thumb-card' + (i === state.activeIdx ? ' active' : '');
      card.innerHTML = `
        <img src="${pg.thumbUrl}" alt="Page ${i + 1}" />
        <div class="thumb-meta">
          <span>P${i + 1}</span>
          <div class="thumb-actions">
            <button type="button" class="thumb-ic" data-act="up" title="Move up">↑</button>
            <button type="button" class="thumb-ic" data-act="down" title="Move down">↓</button>
            <button type="button" class="thumb-ic del" data-act="del" title="Delete">×</button>
          </div>
        </div>`;
      card.addEventListener('click', (e) => {
        const act = e.target.closest('button')?.dataset.act;
        if (act === 'up' && i > 0) {
          [state.pages[i - 1], state.pages[i]] = [state.pages[i], state.pages[i - 1]];
          state.activeIdx = i - 1;
          renderAll();
          return;
        }
        if (act === 'down' && i < state.pages.length - 1) {
          [state.pages[i + 1], state.pages[i]] = [state.pages[i], state.pages[i + 1]];
          state.activeIdx = i + 1;
          renderAll();
          return;
        }
        if (act === 'del') {
          state.pages.splice(i, 1);
          if (state.activeIdx >= state.pages.length) state.activeIdx = state.pages.length - 1;
          showStudio();
          renderAll();
          return;
        }
        state.activeIdx = i;
        renderAll();
      });
      list.appendChild(card);
    });
  }

  function syncControls() {
    const pg = activePage();
    if (!pg) return;
    document.querySelectorAll('#scanFilterGrid .filter-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.filter === pg.filter);
    });
    $('rngBright').value = pg.tune.bright;     $('valBright').textContent = pg.tune.bright;
    $('rngContrast').value = pg.tune.contrast; $('valContrast').textContent = pg.tune.contrast;
    $('rngShadow').value = pg.tune.shadow;     $('valShadow').textContent = pg.tune.shadow;
    $('rngSharp').value = pg.tune.sharp;       $('valSharp').textContent = pg.tune.sharp;
  }

  function renderActiveStage() {
    const pg = activePage();
    if (!pg) return;
    if (state.view === 'crop') {
      const c = $('scanCropCanvas');
      c.width = pg.srcCanvas.width;
      c.height = pg.srcCanvas.height;
      c.getContext('2d').drawImage(pg.srcCanvas, 0, 0);
      $('scanPageDims').textContent = `${pg.srcCanvas.width} × ${pg.srcCanvas.height}px`;
      drawCropOverlay(pg);
    } else {
      ensureEnhanced(pg);
      const pc = $('scanPreviewCanvas');
      pc.width = pg.enhancedCanvas.width;
      pc.height = pg.enhancedCanvas.height;
      pc.getContext('2d').drawImage(pg.enhancedCanvas, 0, 0);
      $('scanPageDims').textContent = `${pg.enhancedCanvas.width} × ${pg.enhancedCanvas.height}px`;
    }
  }

  function ensureWarped(pg) {
    if (!pg.warpedCanvas) {
      pg.warpedCanvas = warpPerspective(pg.srcCanvas, pg.corners, 1800);
    }
  }

  function ensureEnhanced(pg) {
    ensureWarped(pg);
    if (!pg.enhancedCanvas) {
      pg.enhancedCanvas = enhanceDocument(pg.warpedCanvas, pg.filter, pg.tune);
      pg.thumbUrl = makeThumbUrl(pg.enhancedCanvas);
    }
  }

  function drawCropOverlay(pg) {
    const svg = $('scanCropOverlay');
    const w = pg.srcCanvas.width, h = pg.srcCanvas.height;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    const pts = pg.corners.map(p => ({ x: p.x * w, y: p.y * h }));
    const polyStr = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const r = Math.max(16, Math.min(w, h) * 0.022);
    const sw = Math.max(3, Math.min(w, h) * 0.004);

    // Subtle darkened mask outside selected quad
    const outer = `M0,0 H${w} V${h} H0 Z`;
    const inner = `M${pts[0].x},${pts[0].y} L${pts[1].x},${pts[1].y} L${pts[2].x},${pts[2].y} L${pts[3].x},${pts[3].y} Z`;

    svg.innerHTML = `
      <path d="${outer} ${inner}" fill="rgba(14,16,21,0.48)" fill-rule="evenodd"></path>
      <polygon points="${polyStr}" fill="rgba(230,199,122,0.08)" stroke="#E6C77A" stroke-width="${sw}"></polygon>
      ${pts.map((p, i) => `
        <g class="crop-handle" data-idx="${i}" style="cursor:grab;">
          <circle cx="${p.x}" cy="${p.y}" r="${r * 1.45}" fill="rgba(230,199,122,0.25)" />
          <circle cx="${p.x}" cy="${p.y}" r="${r}" fill="#FFFFFF" stroke="#B89342" stroke-width="${sw * 1.1}" />
          <circle cx="${p.x}" cy="${p.y}" r="${r * 0.34}" fill="#8F6E24" />
        </g>`).join('')}
    `;
  }

  function updateLoupe(pg, idx, clientX, clientY) {
    const loupe = $('scanLoupe');
    const wrap = $('scanCropWrap');
    const rect = wrap.getBoundingClientRect();
    const pt = pg.corners[idx];
    loupe.classList.remove('hidden');
    loupe.style.left = (pt.x * rect.width) + 'px';
    loupe.style.top = (pt.y * rect.height) + 'px';

    const lc = $('scanLoupeCanvas');
    const lctx = lc.getContext('2d');
    const sx = pt.x * pg.srcCanvas.width;
    const sy = pt.y * pg.srcCanvas.height;
    const span = Math.max(80, Math.min(pg.srcCanvas.width, pg.srcCanvas.height) * 0.14);
    lctx.fillStyle = '#000';
    lctx.fillRect(0, 0, lc.width, lc.height);
    lctx.drawImage(pg.srcCanvas, sx - span / 2, sy - span / 2, span, span, 0, 0, lc.width, lc.height);
  }

  function rotateCanvasCW(src) {
    const c = makeCanvas(src.height, src.width);
    const ctx = c.getContext('2d');
    ctx.translate(c.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, 0, 0);
    return c;
  }

  // Re-render enhanced preview cleanly with tiny debounce
  let enhanceTimer = null;
  function scheduleEnhance(reWarp = false) {
    const pg = activePage();
    if (!pg) return;
    if (reWarp) pg.warpedCanvas = null;
    pg.enhancedCanvas = null;
    if (state.view !== 'preview') return;
    clearTimeout(enhanceTimer);
    setBusy(true, 'Enhancing scan…');
    enhanceTimer = setTimeout(() => {
      ensureEnhanced(pg);
      renderActiveStage();
      renderThumbRail();
      setBusy(false);
    }, 30);
  }

  // Build PDF via pdf-lib
  async function buildPdfBlob() {
    if (!window.PDFLib) throw new Error('PDF-lib not loaded yet.');
    const { PDFDocument, rgb, StandardFonts } = window.PDFLib;
    const pdfDoc = await PDFDocument.create();
    const sizeKey = $('scanPageSize').value;
    const margin = Number($('scanMargin').value) || 0;
    const qualityKey = $('scanQuality').value;
    const addWm = $('scanWatermark').checked;
    const jpegQ = qualityKey === 'high' ? 0.93 : qualityKey === 'balanced' ? 0.78 : 0.62;
    const maxW = qualityKey === 'high' ? 2000 : qualityKey === 'balanced' ? 1500 : 1150;
    const font = addWm ? await pdfDoc.embedFont(StandardFonts.Helvetica) : null;

    for (let i = 0; i < state.pages.length; i++) {
      setBusy(true, `Building PDF page ${i + 1}/${state.pages.length}…`);
      const pg = state.pages[i];
      ensureEnhanced(pg);
      let outC = pg.enhancedCanvas;
      if (Math.max(outC.width, outC.height) > maxW) {
        outC = cloneCanvas(outC, maxW);
      }
      const dataUrl = outC.toDataURL('image/jpeg', jpegQ);
      const jpgBytes = await fetch(dataUrl).then(r => r.arrayBuffer());
      const embedded = await pdfDoc.embedJpg(jpgBytes);

      const iw = embedded.width, ih = embedded.height;
      let pw, ph;
      if (sizeKey === 'auto') {
        pw = 595.28;
        ph = pw * (ih / iw);
      } else {
        const [sw, sh] = PAGE_SIZES[sizeKey] || PAGE_SIZES.a4;
        if (iw > ih * 1.12) { pw = sh; ph = sw; }
        else { pw = sw; ph = sh; }
      }

      const page = pdfDoc.addPage([pw, ph]);
      const maxDrawW = pw - margin * 2;
      const maxDrawH = ph - margin * 2 - (addWm ? 14 : 0);
      const scale = Math.min(maxDrawW / iw, maxDrawH / ih);
      const dw = iw * scale, dh = ih * scale;
      const dx = (pw - dw) / 2;
      const dy = (ph - dh) / 2 + (addWm ? 7 : 0);
      page.drawImage(embedded, { x: dx, y: dy, width: dw, height: dh });

      if (addWm && font) {
        page.drawText('Scanned via LegalWithShiva.in', {
          x: pw - 148,
          y: 7,
          size: 7.5,
          font,
          color: rgb(0.55, 0.51, 0.44)
        });
      }
    }
    const bytes = await pdfDoc.save();
    return new Blob([bytes], { type: 'application/pdf' });
  }

  function safeName(name, ext) {
    return (name || 'LegalWithShiva_Scan').trim().replace(/[^a-zA-Z0-9_\-]+/g, '_') + '.' + ext;
  }

  // Bind UI events
  function init() {
    const dropZone = $('scanDropZone');
    ['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, e => {
      e.preventDefault(); dropZone.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, e => {
      e.preventDefault(); dropZone.classList.remove('dragover');
    }));
    dropZone.addEventListener('drop', e => handleFiles(e.dataTransfer.files));

    ['scanFileInput', 'scanCameraInput', 'scanAddMoreInput', 'scanCameraMoreInput'].forEach(id => {
      const el = $(id);
      if (el) el.addEventListener('change', (e) => { handleFiles(e.target.files); e.target.value = ''; });
    });

    $('scanViewCropBtn').addEventListener('click', () => setView('crop'));
    $('scanViewPreviewBtn').addEventListener('click', () => {
      const pg = activePage();
      if (!pg) return;
      setBusy(true, 'Straightening & enhancing…');
      setTimeout(() => { setView('preview'); renderThumbRail(); setBusy(false); }, 25);
    });

    $('scanApplyCropBtn').addEventListener('click', () => {
      const pg = activePage();
      if (!pg) return;
      pg.warpedCanvas = null;
      pg.enhancedCanvas = null;
      setBusy(true, 'Straightening perspective…');
      setTimeout(() => { setView('preview'); renderThumbRail(); setBusy(false); window.showToast('Scan enhanced! Adjust filter or download PDF.'); }, 25);
    });

    $('scanAutoEdgeBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      pg.corners = autoDetectCorners(pg.srcCanvas);
      pg.warpedCanvas = null; pg.enhancedCanvas = null;
      setView('crop');
      window.showToast('Auto-detected corners!');
    });

    $('scanFullFrameBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      pg.corners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
      pg.warpedCanvas = null; pg.enhancedCanvas = null;
      setView('crop');
    });

    $('scanRotateBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      pg.srcCanvas = rotateCanvasCW(pg.srcCanvas);
      // Rotate corners CW: (x,y) -> (1-y, x)
      const rc = pg.corners.map(p => ({ x: 1 - p.y, y: p.x }));
      pg.corners = [rc[3], rc[0], rc[1], rc[2]];
      pg.warpedCanvas = null; pg.enhancedCanvas = null;
      if (state.view === 'preview') ensureEnhanced(pg);
      else pg.thumbUrl = makeThumbUrl(pg.srcCanvas);
      renderAll();
    });

    // Pointer drag for 4 perspective corners
    const svg = $('scanCropOverlay');
    const getNormPos = (e) => {
      const rect = svg.getBoundingClientRect();
      return {
        x: clamp((e.clientX - rect.left) / rect.width, 0.002, 0.998),
        y: clamp((e.clientY - rect.top) / rect.height, 0.002, 0.998)
      };
    };

    svg.addEventListener('pointerdown', (e) => {
      const pg = activePage(); if (!pg) return;
      const g = e.target.closest('.crop-handle');
      let idx = g ? Number(g.dataset.idx) : -1;
      if (idx < 0) {
        // Snap nearest corner if user clicks near one
        const p = getNormPos(e);
        let best = 0.09;
        pg.corners.forEach((c, i) => {
          const dd = Math.hypot(c.x - p.x, c.y - p.y);
          if (dd < best) { best = dd; idx = i; }
        });
      }
      if (idx >= 0) {
        state.dragCorner = idx;
        svg.setPointerCapture(e.pointerId);
        updateLoupe(pg, idx, e.clientX, e.clientY);
      }
    });

    svg.addEventListener('pointermove', (e) => {
      if (state.dragCorner < 0) return;
      const pg = activePage(); if (!pg) return;
      const p = getNormPos(e);
      pg.corners[state.dragCorner] = p;
      pg.warpedCanvas = null; pg.enhancedCanvas = null;
      drawCropOverlay(pg);
      updateLoupe(pg, state.dragCorner, e.clientX, e.clientY);
    });

    const endDrag = () => {
      state.dragCorner = -1;
      $('scanLoupe').classList.add('hidden');
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);

    // Filter buttons
    document.querySelectorAll('#scanFilterGrid .filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const pg = activePage(); if (!pg) return;
        const f = btn.dataset.filter;
        pg.filter = f;
        pg.tune = { ...FILTER_DEFAULTS[f] };
        syncControls();
        if (state.view === 'crop') setView('preview');
        else scheduleEnhance(false);
      });
    });

    // Sliders
    [['rngBright', 'bright', 'valBright'], ['rngContrast', 'contrast', 'valContrast'],
     ['rngShadow', 'shadow', 'valShadow'], ['rngSharp', 'sharp', 'valSharp']].forEach(([rid, key, vid]) => {
      $(rid).addEventListener('input', (e) => {
        const pg = activePage(); if (!pg) return;
        const v = Number(e.target.value);
        pg.tune[key] = v;
        $(vid).textContent = v;
        if (state.view === 'crop') setView('preview');
        scheduleEnhance(false);
      });
    });

    $('scanResetTuneBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      pg.tune = { ...FILTER_DEFAULTS[pg.filter] };
      syncControls();
      scheduleEnhance(false);
    });

    $('scanApplyAllBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      state.pages.forEach(p => {
        p.filter = pg.filter;
        p.tune = { ...pg.tune };
        p.enhancedCanvas = null;
      });
      setBusy(true, 'Updating all pages…');
      setTimeout(() => {
        state.pages.forEach(p => ensureEnhanced(p));
        renderThumbRail();
        if (state.view === 'preview') renderActiveStage();
        setBusy(false);
        window.showToast('Filter & sliders applied to all pages!');
      }, 25);
    });

    $('scanExportPdfBtn').addEventListener('click', async () => {
      if (!state.pages.length) return;
      try {
        const blob = await buildPdfBlob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = safeName($('scanPdfName').value, 'pdf');
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        window.showToast(`HD PDF downloaded (${(blob.size / 1024).toFixed(0)} KB)!`);
      } catch (err) {
        console.error(err);
        window.showToast('PDF export error: ' + err.message);
      } finally { setBusy(false); }
    });

    $('scanDownloadJpgBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      ensureEnhanced(pg);
      const a = document.createElement('a');
      a.href = pg.enhancedCanvas.toDataURL('image/jpeg', 0.94);
      a.download = safeName($('scanPdfName').value + `_P${state.activeIdx + 1}`, 'jpg');
      a.click();
      window.showToast('Saved current page as HD JPG.');
    });

    $('scanSharePdfBtn').addEventListener('click', async () => {
      if (!state.pages.length) return;
      try {
        const blob = await buildPdfBlob();
        const fname = safeName($('scanPdfName').value, 'pdf');
        const file = new File([blob], fname, { type: 'application/pdf' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: fname });
        } else {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = url; a.download = fname; a.click();
          window.showToast('Share not supported on this browser — PDF downloaded instead.');
        }
      } catch (err) {
        if (err.name !== 'AbortError') window.showToast('Share cancelled.');
      } finally { setBusy(false); }
    });

    $('scanSendToEditorBtn').addEventListener('click', () => {
      if (!state.pages.length) return;
      setBusy(true, 'Preparing scanned pages for Font Editor…');
      setTimeout(() => {
        const canvases = state.pages.map(pg => { ensureEnhanced(pg); return cloneCanvas(pg.enhancedCanvas, 1800); });
        setBusy(false);
        if (window.EditorBridge) {
          window.switchStudioMode('editor');
          window.EditorBridge.loadCanvases(canvases, $('scanPdfName').value || 'Scanned_Document');
          window.showToast('Scanned pages opened in Font Editor! Use OCR or Replace Text to edit fonts.');
        }
      }, 25);
    });

    $('scanClearAllBtn').addEventListener('click', () => {
      if (!confirm('Clear all scanned pages?')) return;
      state.pages = [];
      state.activeIdx = -1;
      showStudio();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
