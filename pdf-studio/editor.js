/* Legal With Shiva — PDF & Photo Font Editor Engine (100% Client-Side)
   Features: PDF.js page loader, digital PDF text detection, lazy-loaded Tesseract.js OCR
   (English + Hindi), smart perimeter background color matching, ink color estimation,
   12+ English & Hindi fonts, inline editing, signature pad, stamps/images, highlight,
   cover/erase, freehand draw, undo/redo, merge/rotate/reorder pages, and HD pdf-lib export. */
(() => {
  'use strict';

  const DEFAULT_FONT = "'Inter', sans-serif";
  const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

  const state = {
    pages: [],         // { id, width, height, bgCanvas, objects: [], strokes: [], detected: [], pdfPageRef?, pdfBytesIdx?, pdfPageNum? }
    pdfSources: [],    // keep ArrayBuffers for digital text extraction
    activeIdx: -1,
    zoom: 1,
    tool: 'select',    // 'select' | 'patch' | 'text' | 'erase' | 'highlight' | 'draw' | 'pick'
    pickTarget: null,  // 'textColor' | 'bgColor' | 'boxColor'
    selectedId: null,
    history: [],       // undo snapshots (objects + strokes for active page)
    redoStack: [],
    ocrWorker: null,
    ocrLangLoaded: null,
    drawActive: false,
    tempRectStart: null,
    tempRectEl: null,
    dragState: null
  };

  const $ = (id) => document.getElementById(id);

  function uid() {
    return 'obj_' + Math.random().toString(36).slice(2, 9);
  }
  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }
  function rgbToHex(r, g, b) {
    const h = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
    return '#' + h(r) + h(g) + h(b);
  }
  function hexToRgba(hex, alpha = 1) {
    const s = (hex || '#FFFFFF').replace('#', '');
    const r = parseInt(s.slice(0, 2), 16) || 255;
    const g = parseInt(s.slice(2, 4), 16) || 255;
    const b = parseInt(s.slice(4, 6), 16) || 255;
    return `rgba(${r},${g},${b},${alpha})`;
  }
  function isDevanagari(str) {
    return /[\u0900-\u097F]/.test(str || '');
  }

  function activePage() {
    return state.pages[state.activeIdx] || null;
  }
  function selectedObj() {
    const pg = activePage();
    if (!pg || !state.selectedId) return null;
    return pg.objects.find(o => o.id === state.selectedId) || null;
  }

  function setBusy(on, text = 'Processing…') {
    const ov = $('editBusyOverlay');
    if (ov) ov.classList.toggle('hidden', !on);
    if ($('editBusyText')) $('editBusyText').textContent = text;
  }

  // Median of sorted array
  function median(arr) {
    if (!arr.length) return 255;
    const s = arr.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
  }

  // Sample perimeter median background color around a rectangle on bgCanvas
  function sampleEdgeColor(bgCanvas, x, y, w, h) {
    const cw = bgCanvas.width, ch = bgCanvas.height;
    const pad = Math.max(2, Math.min(8, Math.round(Math.min(w, h) * 0.16)));
    const x0 = clamp(Math.floor(x - pad), 0, cw - 1);
    const y0 = clamp(Math.floor(y - pad), 0, ch - 1);
    const x1 = clamp(Math.ceil(x + w + pad), 0, cw - 1);
    const y1 = clamp(Math.ceil(y + h + pad), 0, ch - 1);
    const rw = Math.max(1, x1 - x0 + 1);
    const rh = Math.max(1, y1 - y0 + 1);
    const data = bgCanvas.getContext('2d').getImageData(x0, y0, rw, rh).data;

    const rs = [], gs = [], bs = [];
    const pushPx = (px, py) => {
      const i = (py * rw + px) * 4;
      rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
    };
    const stepX = Math.max(1, Math.floor(rw / 28));
    const stepY = Math.max(1, Math.floor(rh / 28));
    for (let px = 0; px < rw; px += stepX) { pushPx(px, 0); pushPx(px, rh - 1); }
    for (let py = 1; py < rh - 1; py += stepY) { pushPx(0, py); pushPx(rw - 1, py); }
    return rgbToHex(median(rs), median(gs), median(bs));
  }

  // Estimate dominant text/ink color inside a rectangle (furthest from sampled bg color)
  function sampleInkColor(bgCanvas, x, y, w, h, bgHex) {
    const cw = bgCanvas.width, ch = bgCanvas.height;
    const x0 = clamp(Math.floor(x), 0, cw - 1);
    const y0 = clamp(Math.floor(y), 0, ch - 1);
    const rw = clamp(Math.ceil(w), 1, cw - x0);
    const rh = clamp(Math.ceil(h), 1, ch - y0);
    const data = bgCanvas.getContext('2d').getImageData(x0, y0, rw, rh).data;

    const br = parseInt(bgHex.slice(1, 3), 16) || 255;
    const bg = parseInt(bgHex.slice(3, 5), 16) || 255;
    const bb = parseInt(bgHex.slice(5, 7), 16) || 255;

    const samples = [];
    const stride = Math.max(1, Math.floor((rw * rh) / 900));
    for (let p = 0; p < rw * rh; p += stride) {
      const i = p * 4;
      const d = Math.hypot(data[i] - br, data[i + 1] - bg, data[i + 2] - bb);
      if (d > 42) samples.push({ d, r: data[i], g: data[i + 1], b: data[i + 2] });
    }
    if (!samples.length) return '#1F1D1A';
    samples.sort((a, b) => b.d - a.d);
    const top = samples.slice(0, Math.max(4, Math.floor(samples.length * 0.25)));
    return rgbToHex(
      median(top.map(s => s.r)),
      median(top.map(s => s.g)),
      median(top.map(s => s.b))
    );
  }

  // Undo / Redo snapshot (active page objects + strokes)
  function pushHistory() {
    const pg = activePage(); if (!pg) return;
    const snap = JSON.stringify({
      pageId: pg.id,
      objects: pg.objects,
      strokes: pg.strokes
    });
    state.history.push(snap);
    if (state.history.length > 40) state.history.shift();
    state.redoStack = [];
    updateHistoryBtns();
  }
  function updateHistoryBtns() {
    $('editUndoBtn').disabled = state.history.length === 0;
    $('editRedoBtn').disabled = state.redoStack.length === 0;
  }
  function restoreSnapshot(snapStr) {
    const s = JSON.parse(snapStr);
    const pg = state.pages.find(p => p.id === s.pageId);
    if (!pg) return;
    pg.objects = s.objects;
    pg.strokes = s.strokes;
    if (!pg.objects.find(o => o.id === state.selectedId)) state.selectedId = null;
    renderObjects();
    renderDrawLayer();
    syncInspector();
  }
  function doUndo() {
    const pg = activePage(); if (!pg || !state.history.length) return;
    const cur = JSON.stringify({ pageId: pg.id, objects: pg.objects, strokes: pg.strokes });
    state.redoStack.push(cur);
    const prev = state.history.pop();
    restoreSnapshot(prev);
    updateHistoryBtns();
  }
  function doRedo() {
    const pg = activePage(); if (!pg || !state.redoStack.length) return;
    const cur = JSON.stringify({ pageId: pg.id, objects: pg.objects, strokes: pg.strokes });
    state.history.push(cur);
    const next = state.redoStack.pop();
    restoreSnapshot(next);
    updateHistoryBtns();
  }

  // Show studio vs landing
  function showStudio() {
    const has = state.pages.length > 0;
    $('editDropView').classList.toggle('hidden', has);
    $('editStudioView').classList.toggle('hidden', !has);
  }

  // Load files (PDF or images) — append=true merges into existing doc
  async function loadFiles(fileList, append = false) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (!append) {
      state.pages = [];
      state.pdfSources = [];
      state.activeIdx = -1;
      state.selectedId = null;
      state.history = [];
      state.redoStack = [];
    }
    showStudio();
    setBusy(true, `Opening ${files.length} file(s)…`);

    try {
      for (const file of files) {
        const baseName = file.name.replace(/\.[^.]+$/, '');
        if (!append && baseName) $('editPdfName').value = baseName + '_Edited';

        if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
          await loadPdfFile(file);
        } else if (file.type.startsWith('image/')) {
          const img = await loadImage(file);
          addCanvasPage(img, 1400);
        }
      }
      if (state.pages.length && state.activeIdx < 0) state.activeIdx = 0;
      else if (append && state.pages.length) state.activeIdx = state.pages.length - 1;
      showStudio();
      fitZoom();
      renderAll();
      window.showToast(`Opened ${state.pages.length} page(s). Ready to edit fonts!`);
    } catch (err) {
      console.error(err);
      window.showToast('Could not open file: ' + err.message);
      showStudio();
    } finally {
      setBusy(false);
    }
  }

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  function addCanvasPage(src, maxW = 1400) {
    let w = src.width, h = src.height;
    if (w > maxW) {
      const s = maxW / w;
      w = Math.round(w * s);
      h = Math.round(h * s);
    } else if (w < 750) {
      // Upscale small images slightly for clean font rendering
      const s = 960 / w;
      w = Math.round(w * s);
      h = Math.round(h * s);
    }
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0, w, h);
    state.pages.push({
      id: uid(),
      width: w,
      height: h,
      bgCanvas: c,
      objects: [],
      strokes: [],
      detected: []
    });
  }

  function addBlankA4Page() {
    const w = 1000, h = 1414;
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    state.pages.push({
      id: uid(), width: w, height: h, bgCanvas: c, objects: [], strokes: [], detected: []
    });
    state.activeIdx = state.pages.length - 1;
    showStudio();
    fitZoom();
    renderAll();
    window.showToast('Added blank A4 page.');
  }

  async function loadPdfFile(file) {
    if (!window.pdfjsLib) throw new Error('PDF.js still loading, wait 1 second and try again.');
    const buf = await file.arrayBuffer();
    const srcIdx = state.pdfSources.length;
    state.pdfSources.push(buf.slice(0));
    const doc = await window.pdfjsLib.getDocument({ data: buf }).promise;
    for (let p = 1; p <= doc.numPages; p++) {
      setBusy(true, `Rendering PDF page ${p}/${doc.numPages}…`);
      const pg = await doc.getPage(p);
      // Display base canvas ~1100–1300px wide for sharp text & fast DOM editing
      const rawVp = pg.getViewport({ scale: 1 });
      const targetScale = clamp(1180 / rawVp.width, 1.2, 2.4);
      const vp = pg.getViewport({ scale: targetScale });
      const c = makeCanvas(vp.width, vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: ctx, viewport: vp }).promise;
      state.pages.push({
        id: uid(),
        width: c.width,
        height: c.height,
        bgCanvas: c,
        objects: [],
        strokes: [],
        detected: [],
        pdfSrcIdx: srcIdx,
        pdfPageNum: p
      });
    }
  }

  // Bridge for Scanner -> Editor hand-off
  window.EditorBridge = {
    loadCanvases(canvases, baseName) {
      state.pages = [];
      state.pdfSources = [];
      state.selectedId = null;
      state.history = [];
      state.redoStack = [];
      if (baseName) $('editPdfName').value = baseName + '_Edited';
      canvases.forEach(c => addCanvasPage(c, 1300));
      state.activeIdx = state.pages.length ? 0 : -1;
      showStudio();
      fitZoom();
      renderAll();
    }
  };

  // Zoom control
  function setZoom(z) {
    state.zoom = clamp(z, 0.3, 2.4);
    $('editZoomLabel').textContent = Math.round(state.zoom * 100) + '%';
    const frame = $('editPageFrame');
    if (frame) {
      frame.style.transform = `scale(${state.zoom})`;
      // Adjust bottom margin so scroll area matches scaled height
      const pg = activePage();
      if (pg) {
        const extra = (state.zoom - 1) * pg.height;
        frame.style.marginBottom = Math.max(40, extra + 40) + 'px';
      }
    }
  }

  function fitZoom() {
    const pg = activePage(); if (!pg) return;
    const vp = $('editViewport');
    const availW = Math.max(280, (vp.clientWidth || 720) - 48);
    setZoom(Math.min(1, availW / pg.width));
  }

  // Render thumbnails + active page
  function renderAll() {
    renderThumbRail();
    renderActivePage();
    syncInspector();
    updateHistoryBtns();
  }

  function renderThumbRail() {
    const list = $('editPageList');
    $('editPageCount').textContent = state.pages.length;
    list.innerHTML = '';
    state.pages.forEach((pg, i) => {
      const card = document.createElement('div');
      card.className = 'thumb-card' + (i === state.activeIdx ? ' active' : '');
      const tUrl = makeThumb(pg.bgCanvas);
      card.innerHTML = `
        <img src="${tUrl}" alt="Page ${i + 1}" />
        <div class="thumb-meta">
          <span>P${i + 1}</span>
          <div class="thumb-actions">
            <button type="button" class="thumb-ic" data-act="rot" title="Rotate 90°">↻</button>
            <button type="button" class="thumb-ic" data-act="up" title="Move up">↑</button>
            <button type="button" class="thumb-ic del" data-act="del" title="Delete">×</button>
          </div>
        </div>`;
      card.addEventListener('click', (e) => {
        const act = e.target.closest('button')?.dataset.act;
        if (act === 'rot') { rotatePage(i); return; }
        if (act === 'up' && i > 0) {
          [state.pages[i - 1], state.pages[i]] = [state.pages[i], state.pages[i - 1]];
          state.activeIdx = i - 1; renderAll(); return;
        }
        if (act === 'del') {
          state.pages.splice(i, 1);
          if (state.activeIdx >= state.pages.length) state.activeIdx = state.pages.length - 1;
          state.selectedId = null;
          showStudio(); renderAll(); return;
        }
        state.activeIdx = i;
        state.selectedId = null;
        renderAll();
      });
      list.appendChild(card);
    });
  }

  function makeThumb(c) {
    const t = makeCanvas(140, Math.round(140 * (c.height / c.width)));
    t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
    return t.toDataURL('image/jpeg', 0.7);
  }

  function rotatePage(idx) {
    const pg = state.pages[idx]; if (!pg) return;
    const rc = makeCanvas(pg.height, pg.width);
    const ctx = rc.getContext('2d');
    ctx.translate(rc.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(pg.bgCanvas, 0, 0);
    pg.bgCanvas = rc;
    pg.width = rc.width;
    pg.height = rc.height;
    pg.detected = [];
    // Keep objects safe inside rotated frame
    pg.objects.forEach(o => {
      o.x = clamp(o.x, 0, Math.max(0, pg.width - o.w));
      o.y = clamp(o.y, 0, Math.max(0, pg.height - o.h));
    });
    if (idx === state.activeIdx) fitZoom();
    renderAll();
  }

  function renderActivePage() {
    const pg = activePage();
    if (!pg) return;
    const frame = $('editPageFrame');
    frame.style.width = pg.width + 'px';
    frame.style.height = pg.height + 'px';

    const bgC = $('editBgCanvas');
    bgC.width = pg.width; bgC.height = pg.height;
    bgC.getContext('2d').drawImage(pg.bgCanvas, 0, 0);

    const drawC = $('editDrawCanvas');
    drawC.width = pg.width; drawC.height = pg.height;
    renderDrawLayer();
    renderDetectLayer();
    renderObjects();
    setZoom(state.zoom);
    $('editPageInfo').textContent = `Page ${state.activeIdx + 1}/${state.pages.length} • ${pg.width}×${pg.height}px`;
  }

  function renderDrawLayer() {
    const pg = activePage(); if (!pg) return;
    const c = $('editDrawCanvas');
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    pg.strokes.forEach(st => {
      if (!st.pts.length) return;
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.size;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(st.pts[0].x, st.pts[0].y);
      for (let i = 1; i < st.pts.length; i++) ctx.lineTo(st.pts[i].x, st.pts[i].y);
      ctx.stroke();
      ctx.restore();
    });
  }

  function renderDetectLayer() {
    const pg = activePage();
    const layer = $('editDetectLayer');
    layer.innerHTML = '';
    if (!pg || !pg.detected.length) {
      $('editClearDetectBtn').classList.add('hidden');
      return;
    }
    $('editClearDetectBtn').classList.remove('hidden');
    pg.detected.forEach((box) => {
      const el = document.createElement('div');
      el.className = 'detect-box';
      el.style.left = box.x + 'px';
      el.style.top = box.y + 'px';
      el.style.width = box.w + 'px';
      el.style.height = box.h + 'px';
      el.title = `Click to edit & change font: "${box.text}"`;
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        spawnReplacementFromBox(box);
      });
      layer.appendChild(el);
    });
  }

  // Click on any detected PDF/OCR box -> auto-match bg + ink + create editable replacement text!
  function spawnReplacementFromBox(box) {
    const pg = activePage(); if (!pg) return;
    pushHistory();
    const padX = 2, padY = 2;
    const bx = Math.max(0, box.x - padX);
    const by = Math.max(0, box.y - padY);
    const bw = Math.min(pg.width - bx, box.w + padX * 2);
    const bh = Math.min(pg.height - by, box.h + padY * 2);

    const bgHex = sampleEdgeColor(pg.bgCanvas, bx, by, bw, bh);
    const inkHex = sampleInkColor(pg.bgCanvas, box.x, box.y, box.w, box.h, bgHex);
    const fontFamily = isDevanagari(box.text)
      ? "'Noto Sans Devanagari', 'Inter', sans-serif"
      : DEFAULT_FONT;
    const estSize = clamp(Math.round(box.h * 0.78), 10, 96);

    const obj = {
      id: uid(),
      type: 'text',
      x: bx, y: by,
      w: Math.max(bw, 48),
      h: Math.max(bh, estSize + 8),
      text: box.text,
      font: fontFamily,
      size: estSize,
      weight: '400',
      italic: false,
      underline: false,
      align: 'left',
      color: inkHex,
      bgMode: 'solid',
      bgColor: bgHex,
      bgOpacity: 100,
      lineHeight: 1.18,
      letterSpacing: 0,
      rotate: 0,
      pad: 2
    };
    pg.objects.push(obj);
    // Remove just this detected box so it won't visually conflict
    pg.detected = pg.detected.filter(b => b !== box);
    state.selectedId = obj.id;
    setTool('select');
    renderDetectLayer();
    renderObjects();
    syncInspector();
    $('propText').focus();
    $('propText').select();
    window.showToast('Text unlocked! Change wording or pick a new font on the right.');
  }

  // Render editable layer objects
  function renderObjects() {
    const pg = activePage();
    const layer = $('editObjLayer');
    layer.innerHTML = '';
    if (!pg) return;

    pg.objects.forEach((o) => {
      const el = document.createElement('div');
      el.className = 'ed-obj' + (o.id === state.selectedId ? ' selected' : '');
      el.dataset.id = o.id;
      el.style.left = o.x + 'px';
      el.style.top = o.y + 'px';
      el.style.width = o.w + 'px';
      el.style.height = o.h + 'px';
      el.style.transform = `rotate(${o.rotate || 0}deg)`;

      if (o.type === 'text') {
        el.style.background = o.bgMode === 'solid' ? hexToRgba(o.bgColor, (o.bgOpacity ?? 100) / 100) : 'transparent';
        el.style.padding = (o.pad || 0) + 'px';
        const inner = document.createElement('div');
        inner.className = 'ed-obj-text';
        inner.style.fontFamily = o.font;
        inner.style.fontSize = o.size + 'px';
        inner.style.fontWeight = o.weight;
        inner.style.fontStyle = o.italic ? 'italic' : 'normal';
        inner.style.textDecoration = o.underline ? 'underline' : 'none';
        inner.style.color = o.color;
        inner.style.textAlign = o.align || 'left';
        inner.style.justifyContent = o.align === 'center' ? 'center' : o.align === 'right' ? 'flex-end' : 'flex-start';
        inner.style.lineHeight = String(o.lineHeight || 1.2);
        inner.style.letterSpacing = (o.letterSpacing || 0) + 'px';
        inner.textContent = o.text;
        el.appendChild(inner);

        el.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          enterInlineEdit(el, o);
        });
      } else if (o.type === 'rect') {
        el.style.background = hexToRgba(o.color, (o.opacity ?? 100) / 100);
        if (o.blend === 'multiply') el.style.mixBlendMode = 'multiply';
      } else if (o.type === 'img') {
        const img = document.createElement('img');
        img.className = 'ed-obj-img';
        img.src = o.src;
        img.style.opacity = String((o.opacity ?? 100) / 100);
        el.appendChild(img);
      }

      if (o.id === state.selectedId) {
        ['nw', 'ne', 'sw', 'se'].forEach(pos => {
          const h = document.createElement('div');
          h.className = 'ed-handle ' + pos;
          h.dataset.handle = pos;
          el.appendChild(h);
        });
      }

      el.addEventListener('pointerdown', (e) => {
        if (state.tool !== 'select') return;
        if (e.target.tagName === 'TEXTAREA') return;
        e.stopPropagation();
        const handle = e.target.dataset.handle || null;
        state.selectedId = o.id;
        pushHistory();
        state.dragState = {
          id: o.id,
          handle,
          startX: e.clientX,
          startY: e.clientY,
          ox: o.x, oy: o.y, ow: o.w, oh: o.h
        };
        el.setPointerCapture(e.pointerId);
        renderObjects();
        syncInspector();
      });

      layer.appendChild(el);
    });
  }

  function enterInlineEdit(el, o) {
    const inner = el.querySelector('.ed-obj-text');
    if (!inner) return;
    const ta = document.createElement('textarea');
    ta.className = 'ed-obj-inline-edit';
    ta.value = o.text;
    ta.style.fontFamily = o.font;
    ta.style.fontSize = o.size + 'px';
    ta.style.fontWeight = o.weight;
    ta.style.fontStyle = o.italic ? 'italic' : 'normal';
    ta.style.color = o.color;
    ta.style.textAlign = o.align || 'left';
    ta.style.lineHeight = String(o.lineHeight || 1.2);
    ta.style.letterSpacing = (o.letterSpacing || 0) + 'px';
    inner.replaceWith(ta);
    ta.focus();
    ta.select();
    const finish = () => {
      pushHistory();
      o.text = ta.value;
      renderObjects();
      syncInspector();
    };
    ta.addEventListener('blur', finish, { once: true });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { ta.blur(); }
      e.stopPropagation();
    });
  }

  // Tool switcher
  function setTool(tool) {
    state.tool = tool;
    document.querySelectorAll('.edit-toolbar [data-tool]').forEach(b => {
      b.classList.toggle('active', b.dataset.tool === tool);
    });
    const frame = $('editPageFrame');
    frame.className = 'page-frame tool-' + tool;
    $('pickTextColorBtn').classList.toggle('active', tool === 'pick' && state.pickTarget === 'textColor');
    $('pickBgColorBtn').classList.toggle('active', tool === 'pick' && state.pickTarget === 'bgColor');
    $('pickBoxColorBtn').classList.toggle('active', tool === 'pick' && state.pickTarget === 'boxColor');

    const hints = {
      select: 'Click any object to edit font/color • Double-click text to type • <strong>Ctrl+Z</strong> to undo',
      patch: 'Drag a box over <strong>old text</strong> &rarr; background auto-matches &amp; new font editor opens!',
      text: 'Click anywhere on the page to place a new editable text box.',
      erase: 'Drag over any unwanted mark to cover cleanly (Auto-Match BG or White).',
      highlight: 'Drag across text to apply a translucent highlight.',
      draw: 'Draw directly on the page with mouse or finger.',
      pick: 'Click ANY pixel on the document to sample its exact color!'
    };
    $('editFootHint').innerHTML = hints[tool] || hints.select;
  }

  // Convert pointer event to unscaled page coords
  function pageCoords(e) {
    const rect = $('editPageFrame').getBoundingClientRect();
    return {
      x: clamp((e.clientX - rect.left) / state.zoom, 0, activePage().width),
      y: clamp((e.clientY - rect.top) / state.zoom, 0, activePage().height)
    };
  }

  // Inspector synchronization
  function syncInspector() {
    const o = selectedObj();
    $('inspEmpty').classList.toggle('hidden', !!o);
    $('inspText').classList.toggle('hidden', !o || o.type !== 'text');
    $('inspBox').classList.toggle('hidden', !o || o.type === 'text');
    if (!o) return;

    if (o.type === 'text') {
      $('propText').value = o.text;
      $('propFont').value = o.font;
      $('propSize').value = o.size;
      $('propWeight').value = o.weight;
      $('propColor').value = o.color;
      $('propBgColor').value = o.bgColor || '#FFFFFF';
      $('propBgMode').value = o.bgMode || 'solid';
      $('propBgOpacity').value = o.bgOpacity ?? 100;
      $('valBgOp').textContent = o.bgOpacity ?? 100;
      $('propLineHeight').value = o.lineHeight || 1.2;
      $('propLetterSpacing').value = o.letterSpacing || 0;
      $('propRotate').value = o.rotate || 0;
      $('propPad').value = o.pad || 0;
      $('propBoldBtn').classList.toggle('active', Number(o.weight) >= 700);
      $('propItalicBtn').classList.toggle('active', !!o.italic);
      $('propUnderlineBtn').classList.toggle('active', !!o.underline);
      document.querySelectorAll('[data-align]').forEach(b => {
        b.classList.toggle('active', b.dataset.align === (o.align || 'left'));
      });
    } else {
      $('inspBoxTitle').textContent = o.type === 'img' ? 'Image / Stamp / Sign' : (o.blend === 'multiply' ? 'Highlight Layer' : 'Cover / Erase Patch');
      $('boxColorRow').classList.toggle('hidden', o.type === 'img');
      if (o.type !== 'img') $('boxColor').value = o.color || '#FFFFFF';
      const op = o.opacity ?? 100;
      $('boxOpacity').value = op;
      $('valBoxOp').textContent = op;
      $('boxRotate').value = o.rotate || 0;
    }
  }

  // Digital PDF text extraction via pdf.js getTextContent()
  async function detectDigitalPdfText() {
    const pg = activePage();
    if (!pg) return;
    if (pg.pdfSrcIdx === undefined || !window.pdfjsLib) {
      window.showToast('This is a photo/scanned page — use "Auto-Detect Photo Text (OCR)" instead!');
      $('editDetectStatus').innerHTML = 'No embedded text layer found &rarr; Click <strong>Auto-Detect Photo Text (OCR)</strong>.';
      return;
    }
    setBusy(true, 'Reading embedded PDF text boxes…');
    try {
      const buf = state.pdfSources[pg.pdfSrcIdx].slice(0);
      const doc = await window.pdfjsLib.getDocument({ data: buf }).promise;
      const pdfPage = await doc.getPage(pg.pdfPageNum);
      const rawVp = pdfPage.getViewport({ scale: 1 });
      const scale = pg.width / rawVp.width;
      const vp = pdfPage.getViewport({ scale });
      const tc = await pdfPage.getTextContent();

      // Group text items into horizontal lines by close baseline Y
      const items = tc.items
        .filter(it => it.str && it.str.trim())
        .map(it => {
          const tx = window.pdfjsLib.Util.transform(vp.transform, it.transform);
          const h = Math.max(8, Math.hypot(tx[2], tx[3]) || (it.height * scale));
          const x = tx[4];
          const y = tx[5] - h * 0.9;
          const w = Math.max(10, (it.width || 0) * scale);
          return { str: it.str, x, y, w, h, baseY: tx[5] };
        });

      items.sort((a, b) => (a.baseY - b.baseY) || (a.x - b.x));
      const lines = [];
      items.forEach(it => {
        const last = lines[lines.length - 1];
        if (last && Math.abs(last.baseY - it.baseY) < Math.max(last.h, it.h) * 0.45 && (it.x - (last.x + last.w)) < it.h * 2.8) {
          const gap = it.x - (last.x + last.w);
          last.text += (gap > it.h * 0.18 && !last.text.endsWith(' ') ? ' ' : '') + it.str;
          last.w = Math.max(last.w, (it.x + it.w) - last.x);
          last.y = Math.min(last.y, it.y);
          last.h = Math.max(last.h, it.h);
        } else {
          lines.push({ ...it, text: it.str });
        }
      });

      pg.detected = lines.map(l => ({
        x: clamp(l.x, 0, pg.width - 10),
        y: clamp(l.y, 0, pg.height - 10),
        w: clamp(l.w + 4, 20, pg.width - l.x),
        h: clamp(l.h * 1.18, 12, pg.height - l.y),
        text: l.text.trim()
      })).filter(b => b.text.length > 0);

      renderDetectLayer();
      if (pg.detected.length) {
        $('editDetectStatus').innerHTML = `Found <strong>${pg.detected.length} text line(s)</strong>! Click any gold box to edit &amp; change font.`;
        window.showToast(`Detected ${pg.detected.length} PDF text boxes! Click any box to edit.`);
      } else {
        $('editDetectStatus').innerHTML = 'Scanned PDF (no embedded text) &rarr; Click <strong>Auto-Detect Photo Text (OCR)</strong>.';
        window.showToast('No digital text found — use Photo OCR button!');
      }
    } catch (err) {
      console.error(err);
      window.showToast('Text detection failed: ' + err.message);
    } finally {
      setBusy(false);
    }
  }

  // Lazy-load Tesseract.js & run local OCR (English / Hindi / Both)
  function loadTesseractScript() {
    if (window.Tesseract) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TESSERACT_CDN;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Could not load OCR engine. Check internet connection.'));
      document.head.appendChild(s);
    });
  }

  async function detectPhotoTextOCR() {
    const pg = activePage(); if (!pg) return;
    const lang = $('editOcrLang').value || 'eng';
    const prog = $('editOcrProgress');
    const fill = $('editOcrFill');
    const ptxt = $('editOcrText');

    prog.classList.remove('hidden');
    fill.style.width = '5%';
    ptxt.textContent = 'Loading free browser OCR engine…';
    $('editDetectOcrBtn').disabled = true;

    try {
      await loadTesseractScript();
      if (!state.ocrWorker || state.ocrLangLoaded !== lang) {
        if (state.ocrWorker) { try { await state.ocrWorker.terminate(); } catch {} }
        state.ocrWorker = await window.Tesseract.createWorker(lang, 1, {
          logger: (m) => {
            if (m.status) {
              const pct = Math.round((m.progress || 0) * 100);
              ptxt.textContent = `${m.status} (${pct}%)`;
              fill.style.width = Math.max(8, pct) + '%';
            }
          }
        });
        state.ocrLangLoaded = lang;
      }

      const dataUrl = pg.bgCanvas.toDataURL('image/png');
      const result = await state.ocrWorker.recognize(dataUrl);
      const lines = (result.data && result.data.lines) ? result.data.lines : [];
      pg.detected = lines
        .filter(ln => ln.text && ln.text.trim().length > 0 && ln.confidence > 25)
        .map(ln => ({
          x: ln.bbox.x0,
          y: ln.bbox.y0,
          w: Math.max(18, ln.bbox.x1 - ln.bbox.x0),
          h: Math.max(12, ln.bbox.y1 - ln.bbox.y0),
          text: ln.text.trim()
        }));

      renderDetectLayer();
      if (pg.detected.length) {
        $('editDetectStatus').innerHTML = `OCR found <strong>${pg.detected.length} line(s)</strong>! Click any gold box to replace text &amp; font.`;
        window.showToast(`OCR detected ${pg.detected.length} text line(s)!`);
      } else {
        $('editDetectStatus').textContent = 'No clear text detected. Use "Replace Text" tool manually.';
        window.showToast('No text detected — drag manually with Replace Text tool.');
      }
    } catch (err) {
      console.error(err);
      window.showToast('OCR error: ' + err.message);
      $('editDetectStatus').textContent = 'OCR failed. Use Replace Text tool manually.';
    } finally {
      prog.classList.add('hidden');
      $('editDetectOcrBtn').disabled = false;
    }
  }

  // Flatten single page onto an offscreen high-res canvas (preserving crisp fonts!)
  async function renderPageToCanvas(pg, scale = 2) {
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch {}
    }
    const c = makeCanvas(pg.width * scale, pg.height * scale);
    const ctx = c.getContext('2d');
    ctx.scale(scale, scale);
    ctx.drawImage(pg.bgCanvas, 0, 0);

    // Draw freehand strokes
    pg.strokes.forEach(st => {
      if (!st.pts.length) return;
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.size;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(st.pts[0].x, st.pts[0].y);
      for (let i = 1; i < st.pts.length; i++) ctx.lineTo(st.pts[i].x, st.pts[i].y);
      ctx.stroke();
      ctx.restore();
    });

    // Draw layer objects in order
    for (const o of pg.objects) {
      ctx.save();
      const cx = o.x + o.w / 2, cy = o.y + o.h / 2;
      ctx.translate(cx, cy);
      ctx.rotate(((o.rotate || 0) * Math.PI) / 180);
      ctx.translate(-o.w / 2, -o.h / 2);

      if (o.type === 'rect') {
        if (o.blend === 'multiply') ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = hexToRgba(o.color, (o.opacity ?? 100) / 100);
        ctx.fillRect(0, 0, o.w, o.h);
      } else if (o.type === 'img') {
        const img = await loadImgUrl(o.src);
        ctx.globalAlpha = (o.opacity ?? 100) / 100;
        // object-fit: contain math
        const s = Math.min(o.w / img.width, o.h / img.height);
        const dw = img.width * s, dh = img.height * s;
        ctx.drawImage(img, (o.w - dw) / 2, (o.h - dh) / 2, dw, dh);
      } else if (o.type === 'text') {
        if (o.bgMode === 'solid') {
          ctx.fillStyle = hexToRgba(o.bgColor || '#FFFFFF', (o.bgOpacity ?? 100) / 100);
          ctx.fillRect(0, 0, o.w, o.h);
        }
        const pad = o.pad || 0;
        ctx.fillStyle = o.color || '#1F1D1A';
        ctx.font = `${o.italic ? 'italic ' : ''}${o.weight || '400'} ${o.size}px ${o.font}`;
        ctx.textBaseline = 'top';
        const lh = o.size * (o.lineHeight || 1.2);
        const maxW = Math.max(10, o.w - pad * 2);
        const wrapped = wrapTextLines(ctx, o.text || '', maxW, o.letterSpacing || 0);
        const totalH = wrapped.length * lh;
        let startY = pad + Math.max(0, (o.h - pad * 2 - totalH) / 2);

        wrapped.forEach((line) => {
          const lw = measureLine(ctx, line, o.letterSpacing || 0);
          let lx = pad;
          if (o.align === 'center') lx = (o.w - lw) / 2;
          else if (o.align === 'right') lx = o.w - pad - lw;
          drawSpacedText(ctx, line, lx, startY, o.letterSpacing || 0);
          if (o.underline) {
            ctx.fillRect(lx, startY + o.size * 1.05, lw, Math.max(1, o.size * 0.06));
          }
          startY += lh;
        });
      }
      ctx.restore();
    }
    return c;
  }

  function loadImgUrl(src) {
    return new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = src;
    });
  }

  function measureLine(ctx, text, spacing) {
    if (!spacing) return ctx.measureText(text).width;
    let total = 0;
    for (const ch of text) total += ctx.measureText(ch).width + spacing;
    return Math.max(0, total - spacing);
  }
  function drawSpacedText(ctx, text, x, y, spacing) {
    if (!spacing) { ctx.fillText(text, x, y); return; }
    let cx = x;
    for (const ch of text) {
      ctx.fillText(ch, cx, y);
      cx += ctx.measureText(ch).width + spacing;
    }
  }
  function wrapTextLines(ctx, text, maxW, spacing) {
    const out = [];
    (text || '').split('\n').forEach(para => {
      const words = para.split(' ');
      let cur = '';
      words.forEach(w => {
        const test = cur ? cur + ' ' + w : w;
        if (measureLine(ctx, test, spacing) <= maxW || !cur) cur = test;
        else { out.push(cur); cur = w; }
      });
      out.push(cur);
    });
    return out;
  }

  async function buildEditedPdfBlob() {
    if (!window.PDFLib) throw new Error('PDF-lib not loaded yet.');
    const { PDFDocument } = window.PDFLib;
    const pdfDoc = await PDFDocument.create();
    const resScale = Number($('editQuality').value) || 2;
    const jpegQ = resScale >= 2 ? 0.94 : resScale >= 1.5 ? 0.84 : 0.72;

    for (let i = 0; i < state.pages.length; i++) {
      setBusy(true, `Exporting page ${i + 1}/${state.pages.length}…`);
      const pg = state.pages[i];
      const flat = await renderPageToCanvas(pg, resScale);
      const dataUrl = flat.toDataURL('image/jpeg', jpegQ);
      const bytes = await fetch(dataUrl).then(r => r.arrayBuffer());
      const img = await pdfDoc.embedJpg(bytes);
      // Preserve real physical aspect ratio at A4-width scale
      const pw = 595.28;
      const ph = pw * (pg.height / pg.width);
      const pdfPage = pdfDoc.addPage([pw, ph]);
      pdfPage.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
    }
    const outBytes = await pdfDoc.save();
    return new Blob([outBytes], { type: 'application/pdf' });
  }

  function safeName(name, ext) {
    return (name || 'LegalWithShiva_Edited').trim().replace(/[^a-zA-Z0-9_\-]+/g, '_') + '.' + ext;
  }

  // Signature Pad Modal Logic
  function initSignatureModal() {
    const modal = $('signModal');
    const c = $('signCanvas');
    const ctx = c.getContext('2d');
    let drawing = false;
    let hasInk = false;
    let signTab = 'draw';

    const clearPad = () => {
      ctx.clearRect(0, 0, c.width, c.height);
      hasInk = false;
    };
    const open = () => {
      modal.classList.remove('hidden');
      clearPad();
    };
    const close = () => modal.classList.add('hidden');

    $('editOpenSignBtn').addEventListener('click', open);
    $('signCloseBtn').addEventListener('click', close);
    $('signCancelBtn').addEventListener('click', close);
    $('signClearBtn').addEventListener('click', clearPad);

    $('signTabDraw').addEventListener('click', () => {
      signTab = 'draw';
      $('signTabDraw').classList.add('active'); $('signTabType').classList.remove('active');
      $('signDrawPane').classList.remove('hidden'); $('signTypePane').classList.add('hidden');
    });
    $('signTabType').addEventListener('click', () => {
      signTab = 'type';
      $('signTabType').classList.add('active'); $('signTabDraw').classList.remove('active');
      $('signTypePane').classList.remove('hidden'); $('signDrawPane').classList.add('hidden');
    });

    $('signTypeInput').addEventListener('input', (e) => {
      $('signTypePreview').textContent = e.target.value || 'Signature';
    });
    $('signTypeColor').addEventListener('input', (e) => {
      $('signTypePreview').style.color = e.target.value;
    });

    const getPos = (e) => {
      const r = c.getBoundingClientRect();
      return { x: (e.clientX - r.left) * (c.width / r.width), y: (e.clientY - r.top) * (c.height / r.height) };
    };
    c.addEventListener('pointerdown', (e) => {
      drawing = true; hasInk = true;
      c.setPointerCapture(e.pointerId);
      const p = getPos(e);
      ctx.beginPath(); ctx.moveTo(p.x, p.y);
      ctx.strokeStyle = $('signInkColor').value;
      ctx.lineWidth = 3.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    });
    c.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = getPos(e);
      ctx.lineTo(p.x, p.y); ctx.stroke();
    });
    c.addEventListener('pointerup', () => drawing = false);
    c.addEventListener('pointercancel', () => drawing = false);

    $('signInsertBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) { close(); return; }
      let dataUrl = null;
      let aspect = 2.6;
      if (signTab === 'draw') {
        if (!hasInk) { window.showToast('Please draw your signature first.'); return; }
        dataUrl = c.toDataURL('image/png');
        aspect = c.width / c.height;
      } else {
        const txt = ($('signTypeInput').value || '').trim();
        if (!txt) { window.showToast('Please type a name first.'); return; }
        const fontSpec = "700 84px 'Caveat', Georgia, cursive";
        const probe = makeCanvas(10, 10).getContext('2d');
        probe.font = fontSpec;
        const measured = Math.ceil(probe.measureText(txt).width);
        const cw = Math.max(420, measured + 90);
        const ch = 156;
        const tc = makeCanvas(cw, ch);
        const tctx = tc.getContext('2d');
        tctx.fillStyle = $('signTypeColor').value || '#1F1D1A';
        tctx.font = fontSpec;
        tctx.textAlign = 'center';
        tctx.textBaseline = 'middle';
        tctx.fillText(txt, cw / 2, ch / 2 + 4);
        dataUrl = tc.toDataURL('image/png');
        aspect = cw / ch;
      }
      pushHistory();
      const targetW = Math.round(pg.width * 0.34);
      const targetH = Math.max(36, Math.round(targetW / aspect));
      const obj = {
        id: uid(),
        type: 'img',
        src: dataUrl,
        x: Math.round(pg.width * 0.56),
        y: Math.round(pg.height * 0.72),
        w: targetW,
        h: targetH,
        opacity: 100,
        rotate: 0
      };
      pg.objects.push(obj);
      state.selectedId = obj.id;
      setTool('select');
      renderObjects();
      syncInspector();
      close();
      window.showToast('Signature placed! Drag or resize anywhere on the page.');
    });
  }

  // Main bindings
  function init() {
    const dropZone = $('editDropZone');
    ['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, e => {
      e.preventDefault(); dropZone.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, e => {
      e.preventDefault(); dropZone.classList.remove('dragover');
    }));
    dropZone.addEventListener('drop', e => loadFiles(e.dataTransfer.files, false));

    $('editFileInput').addEventListener('change', (e) => { loadFiles(e.target.files, false); e.target.value = ''; });
    $('editMergeInput').addEventListener('change', (e) => { loadFiles(e.target.files, true); e.target.value = ''; });
    $('editBlankPageBtn').addEventListener('click', addBlankA4Page);
    $('editAddBlankBtn').addEventListener('click', addBlankA4Page);

    $('editInsertImgInput').addEventListener('change', async (e) => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f || !activePage()) return;
      const reader = new FileReader();
      reader.onload = () => {
        const pg = activePage();
        pushHistory();
        const obj = {
          id: uid(), type: 'img', src: reader.result,
          x: Math.round(pg.width * 0.35), y: Math.round(pg.height * 0.35),
          w: Math.round(pg.width * 0.24), h: Math.round(pg.width * 0.24),
          opacity: 100, rotate: 0
        };
        pg.objects.push(obj);
        state.selectedId = obj.id;
        setTool('select');
        renderObjects(); syncInspector();
        window.showToast('Image/stamp placed!');
      };
      reader.readAsDataURL(f);
    });

    // Toolbar tools
    document.querySelectorAll('.edit-toolbar [data-tool]').forEach(btn => {
      btn.addEventListener('click', () => setTool(btn.dataset.tool));
    });

    $('editUndoBtn').addEventListener('click', doUndo);
    $('editRedoBtn').addEventListener('click', doRedo);
    $('editZoomInBtn').addEventListener('click', () => setZoom(state.zoom + 0.15));
    $('editZoomOutBtn').addEventListener('click', () => setZoom(state.zoom - 0.15));
    $('editZoomFitBtn').addEventListener('click', fitZoom);

    $('editDetectPdfBtn').addEventListener('click', detectDigitalPdfText);
    $('editDetectOcrBtn').addEventListener('click', detectPhotoTextOCR);
    $('editClearDetectBtn').addEventListener('click', () => {
      const pg = activePage(); if (!pg) return;
      pg.detected = [];
      renderDetectLayer();
      $('editDetectStatus').textContent = 'Detection boxes hidden.';
    });

    // Page frame interactions (select clear, drag-create patch/erase/highlight, click-add text, eyedropper)
    const frame = $('editPageFrame');
    const drawC = $('editDrawCanvas');

    frame.addEventListener('pointerdown', (e) => {
      const pg = activePage(); if (!pg) return;
      if (state.tool === 'draw') return; // handled by drawC
      const pt = pageCoords(e);

      if (state.tool === 'pick') {
        const px = clamp(Math.floor(pt.x), 0, pg.bgCanvas.width - 1);
        const py = clamp(Math.floor(pt.y), 0, pg.bgCanvas.height - 1);
        const d = pg.bgCanvas.getContext('2d').getImageData(px, py, 1, 1).data;
        const hex = rgbToHex(d[0], d[1], d[2]);
        const o = selectedObj();
        if (o) {
          pushHistory();
          if (state.pickTarget === 'textColor') o.color = hex;
          else if (state.pickTarget === 'bgColor') { o.bgColor = hex; o.bgMode = 'solid'; }
          else if (state.pickTarget === 'boxColor') o.color = hex;
          renderObjects(); syncInspector();
        }
        window.showToast(`Sampled color ${hex}`);
        setTool('select');
        return;
      }

      if (state.tool === 'select') {
        if (e.target === $('editBgCanvas') || e.target === $('editObjLayer')) {
          state.selectedId = null;
          renderObjects(); syncInspector();
        }
        return;
      }

      if (state.tool === 'text') {
        pushHistory();
        const bgHex = sampleEdgeColor(pg.bgCanvas, pt.x, pt.y, 120, 32);
        const obj = {
          id: uid(), type: 'text',
          x: clamp(pt.x, 0, pg.width - 80), y: clamp(pt.y - 12, 0, pg.height - 30),
          w: 220, h: 36,
          text: 'New Text',
          font: DEFAULT_FONT, size: 20, weight: '500',
          italic: false, underline: false, align: 'left',
          color: '#1F1D1A', bgMode: 'transparent', bgColor: bgHex, bgOpacity: 100,
          lineHeight: 1.2, letterSpacing: 0, rotate: 0, pad: 4
        };
        pg.objects.push(obj);
        state.selectedId = obj.id;
        setTool('select');
        renderObjects(); syncInspector();
        $('propText').focus(); $('propText').select();
        return;
      }

      if (['patch', 'erase', 'highlight'].includes(state.tool)) {
        state.tempRectStart = pt;
        state.tempRectEl = $('editTempRect');
        state.tempRectEl.style.left = pt.x + 'px';
        state.tempRectEl.style.top = pt.y + 'px';
        state.tempRectEl.style.width = '0px';
        state.tempRectEl.style.height = '0px';
        state.tempRectEl.classList.remove('hidden');
        frame.setPointerCapture(e.pointerId);
      }
    });

    window.addEventListener('pointermove', (e) => {
      const pg = activePage(); if (!pg) return;
      // Moving / resizing selected object
      if (state.dragState) {
        const ds = state.dragState;
        const o = pg.objects.find(x => x.id === ds.id);
        if (!o) return;
        const dx = (e.clientX - ds.startX) / state.zoom;
        const dy = (e.clientY - ds.startY) / state.zoom;
        if (!ds.handle) {
          o.x = clamp(ds.ox + dx, -20, pg.width - 20);
          o.y = clamp(ds.oy + dy, -20, pg.height - 20);
        } else {
          if (ds.handle.includes('e')) o.w = Math.max(20, ds.ow + dx);
          if (ds.handle.includes('s')) o.h = Math.max(16, ds.oh + dy);
          if (ds.handle.includes('w')) {
            const nw = Math.max(20, ds.ow - dx);
            o.x = ds.ox + (ds.ow - nw); o.w = nw;
          }
          if (ds.handle.includes('n')) {
            const nh = Math.max(16, ds.oh - dy);
            o.y = ds.oy + (ds.oh - nh); o.h = nh;
          }
        }
        renderObjects();
        return;
      }

      // Temp rectangle drag (patch / erase / highlight)
      if (state.tempRectStart && state.tempRectEl) {
        const pt = pageCoords(e);
        const x = Math.min(state.tempRectStart.x, pt.x);
        const y = Math.min(state.tempRectStart.y, pt.y);
        const w = Math.abs(pt.x - state.tempRectStart.x);
        const h = Math.abs(pt.y - state.tempRectStart.y);
        state.tempRectEl.style.left = x + 'px';
        state.tempRectEl.style.top = y + 'px';
        state.tempRectEl.style.width = w + 'px';
        state.tempRectEl.style.height = h + 'px';
      }
    });

    window.addEventListener('pointerup', (e) => {
      if (state.dragState) { state.dragState = null; return; }
      if (state.tempRectStart && state.tempRectEl) {
        const pt = pageCoords(e);
        const x = Math.min(state.tempRectStart.x, pt.x);
        const y = Math.min(state.tempRectStart.y, pt.y);
        const w = Math.abs(pt.x - state.tempRectStart.x);
        const h = Math.abs(pt.y - state.tempRectStart.y);
        state.tempRectEl.classList.add('hidden');
        state.tempRectStart = null;
        if (w < 10 || h < 8) return;

        const pg = activePage();
        pushHistory();
        if (state.tool === 'patch') {
          const bgHex = sampleEdgeColor(pg.bgCanvas, x, y, w, h);
          const inkHex = sampleInkColor(pg.bgCanvas, x, y, w, h, bgHex);
          const estSize = clamp(Math.round(h * 0.62), 11, 96);
          const obj = {
            id: uid(), type: 'text',
            x, y, w, h,
            text: 'Type new text',
            font: DEFAULT_FONT, size: estSize, weight: '400',
            italic: false, underline: false, align: 'left',
            color: inkHex, bgMode: 'solid', bgColor: bgHex, bgOpacity: 100,
            lineHeight: 1.18, letterSpacing: 0, rotate: 0, pad: 3
          };
          pg.objects.push(obj);
          state.selectedId = obj.id;
          setTool('select');
          renderObjects(); syncInspector();
          $('propText').focus(); $('propText').select();
          window.showToast(`Matched paper ${bgHex}! Change text & font on the right.`);
        } else if (state.tool === 'erase') {
          const mode = $('eraseModeSel').value;
          const col = mode === 'white' ? '#FFFFFF' : sampleEdgeColor(pg.bgCanvas, x, y, w, h);
          const obj = { id: uid(), type: 'rect', x, y, w, h, color: col, opacity: 100, rotate: 0 };
          pg.objects.push(obj);
          state.selectedId = obj.id;
          setTool('select');
          renderObjects(); syncInspector();
        } else if (state.tool === 'highlight') {
          const obj = {
            id: uid(), type: 'rect', x, y, w, h,
            color: $('hlColor').value || '#F7DF72', opacity: 45, blend: 'multiply', rotate: 0
          };
          pg.objects.push(obj);
          state.selectedId = obj.id;
          setTool('select');
          renderObjects(); syncInspector();
        }
      }
    });

    // Freehand draw canvas
    drawC.addEventListener('pointerdown', (e) => {
      if (state.tool !== 'draw') return;
      const pg = activePage(); if (!pg) return;
      pushHistory();
      state.drawActive = true;
      drawC.setPointerCapture(e.pointerId);
      const pt = pageCoords(e);
      pg.strokes.push({
        color: $('penColor').value || '#1F1D1A',
        size: Number($('penSize').value) || 3,
        pts: [pt]
      });
      renderDrawLayer();
    });
    drawC.addEventListener('pointermove', (e) => {
      if (!state.drawActive) return;
      const pg = activePage(); if (!pg) return;
      const cur = pg.strokes[pg.strokes.length - 1];
      if (!cur) return;
      cur.pts.push(pageCoords(e));
      renderDrawLayer();
    });
    drawC.addEventListener('pointerup', () => state.drawActive = false);
    drawC.addEventListener('pointercancel', () => state.drawActive = false);

    $('penSize').addEventListener('input', (e) => $('penSizeVal').textContent = e.target.value);

    // Inspector live bindings (Text)
    const bindProp = (id, key, parseFn = (v) => v, evName = 'input') => {
      $(id).addEventListener(evName, (e) => {
        const o = selectedObj(); if (!o) return;
        o[key] = parseFn(e.target.value);
        if (id === 'propBgOpacity') $('valBgOp').textContent = o[key];
        renderObjects();
      });
    };
    bindProp('propText', 'text');
    bindProp('propFont', 'font', v => v, 'change');
    bindProp('propSize', 'size', v => clamp(Number(v) || 16, 6, 200));
    bindProp('propWeight', 'weight', v => v, 'change');
    bindProp('propColor', 'color');
    bindProp('propBgColor', 'bgColor');
    bindProp('propBgMode', 'bgMode', v => v, 'change');
    bindProp('propBgOpacity', 'bgOpacity', Number);
    bindProp('propLineHeight', 'lineHeight', v => clamp(Number(v) || 1.2, 0.8, 2.5));
    bindProp('propLetterSpacing', 'letterSpacing', v => Number(v) || 0);
    bindProp('propRotate', 'rotate', v => Number(v) || 0);
    bindProp('propPad', 'pad', v => clamp(Number(v) || 0, 0, 40));

    $('propBoldBtn').addEventListener('click', () => {
      const o = selectedObj(); if (!o) return;
      pushHistory();
      o.weight = Number(o.weight) >= 700 ? '400' : '700';
      renderObjects(); syncInspector();
    });
    $('propItalicBtn').addEventListener('click', () => {
      const o = selectedObj(); if (!o) return;
      pushHistory(); o.italic = !o.italic;
      renderObjects(); syncInspector();
    });
    $('propUnderlineBtn').addEventListener('click', () => {
      const o = selectedObj(); if (!o) return;
      pushHistory(); o.underline = !o.underline;
      renderObjects(); syncInspector();
    });
    document.querySelectorAll('[data-align]').forEach(btn => {
      btn.addEventListener('click', () => {
        const o = selectedObj(); if (!o) return;
        pushHistory(); o.align = btn.dataset.align;
        renderObjects(); syncInspector();
      });
    });

    $('propAutoMatchBtn').addEventListener('click', () => {
      const o = selectedObj(); const pg = activePage();
      if (!o || !pg) return;
      pushHistory();
      o.bgColor = sampleEdgeColor(pg.bgCanvas, o.x, o.y, o.w, o.h);
      o.bgMode = 'solid';
      o.bgOpacity = 100;
      renderObjects(); syncInspector();
      window.showToast(`Auto-matched background ${o.bgColor}`);
    });

    // Eyedropper buttons
    $('pickTextColorBtn').addEventListener('click', () => { state.pickTarget = 'textColor'; setTool('pick'); });
    $('pickBgColorBtn').addEventListener('click', () => { state.pickTarget = 'bgColor'; setTool('pick'); });
    $('pickBoxColorBtn').addEventListener('click', () => { state.pickTarget = 'boxColor'; setTool('pick'); });

    // Generic box inspector
    $('boxColor').addEventListener('input', (e) => {
      const o = selectedObj(); if (!o) return;
      o.color = e.target.value; renderObjects();
    });
    $('boxOpacity').addEventListener('input', (e) => {
      const o = selectedObj(); if (!o) return;
      o.opacity = Number(e.target.value);
      $('valBoxOp').textContent = o.opacity;
      renderObjects();
    });
    $('boxRotate').addEventListener('input', (e) => {
      const o = selectedObj(); if (!o) return;
      o.rotate = Number(e.target.value) || 0; renderObjects();
    });

    // Delete / Duplicate / Bring to Front
    const delSelected = () => {
      const pg = activePage(); if (!pg || !state.selectedId) return;
      pushHistory();
      pg.objects = pg.objects.filter(o => o.id !== state.selectedId);
      state.selectedId = null;
      renderObjects(); syncInspector();
    };
    const dupSelected = () => {
      const pg = activePage(); const o = selectedObj(); if (!pg || !o) return;
      pushHistory();
      const copy = { ...JSON.parse(JSON.stringify(o)), id: uid(), x: o.x + 18, y: o.y + 18 };
      pg.objects.push(copy);
      state.selectedId = copy.id;
      renderObjects(); syncInspector();
    };
    const frontSelected = () => {
      const pg = activePage(); const o = selectedObj(); if (!pg || !o) return;
      pushHistory();
      pg.objects = pg.objects.filter(x => x.id !== o.id);
      pg.objects.push(o);
      renderObjects();
    };

    $('objDeleteBtn').addEventListener('click', delSelected);
    $('boxDeleteBtn').addEventListener('click', delSelected);
    $('objDupBtn').addEventListener('click', dupSelected);
    $('boxDupBtn').addEventListener('click', dupSelected);
    $('objFrontBtn').addEventListener('click', frontSelected);
    $('boxFrontBtn').addEventListener('click', frontSelected);

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if (!$('modeEditor').classList.contains('active')) return;
      const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !inField) {
        e.preventDefault();
        if (e.shiftKey) doRedo(); else doUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !inField) {
        e.preventDefault(); doRedo(); return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !inField && state.selectedId) {
        e.preventDefault(); delSelected();
      }
    });

    // Exports
    $('editExportPdfBtn').addEventListener('click', async () => {
      if (!state.pages.length) return;
      try {
        const blob = await buildEditedPdfBlob();
        const fname = safeName($('editPdfName').value, 'pdf');
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fname;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        if (window.showAfterExportWhatsApp) window.showAfterExportWhatsApp(blob, fname);
        else window.showToast(`Edited PDF exported (${(blob.size / 1024).toFixed(0)} KB)!`);
      } catch (err) {
        console.error(err);
        window.showToast('Export error: ' + err.message);
      } finally { setBusy(false); }
    });

    $('editExportPngBtn').addEventListener('click', async () => {
      const pg = activePage(); if (!pg) return;
      setBusy(true, 'Rendering HD PNG…');
      try {
        const c = await renderPageToCanvas(pg, 2);
        const a = document.createElement('a');
        a.href = c.toDataURL('image/png');
        a.download = safeName($('editPdfName').value + `_P${state.activeIdx + 1}`, 'png');
        a.click();
        window.showToast('Saved current page as HD PNG!');
      } finally { setBusy(false); }
    });

    $('editSharePdfBtn').addEventListener('click', async () => {
      if (!state.pages.length) return;
      try {
        const blob = await buildEditedPdfBlob();
        const fname = safeName($('editPdfName').value, 'pdf');
        setBusy(false);
        if (window.sharePdfOnWhatsApp) await window.sharePdfOnWhatsApp(blob, fname);
      } catch (err) {
        console.error(err);
        window.showToast('Could not prepare PDF for WhatsApp.');
      } finally { setBusy(false); }
    });

    $('editWaNumBtn').addEventListener('click', async () => {
      if (!state.pages.length) return;
      try {
        const blob = await buildEditedPdfBlob();
        const fname = safeName($('editPdfName').value, 'pdf');
        setBusy(false);
        if (window.sharePdfOnWhatsApp) await window.sharePdfOnWhatsApp(blob, fname, true);
      } catch (err) {
        console.error(err);
        window.showToast('Could not prepare PDF.');
      } finally { setBusy(false); }
    });

    $('editCloseDocBtn').addEventListener('click', () => {
      if (!confirm('Close this file and open a new one? Unsaved edits will be cleared.')) return;
      state.pages = []; state.activeIdx = -1; state.selectedId = null;
      state.history = []; state.redoStack = [];
      showStudio();
    });

    window.addEventListener('studio-mode-changed', (e) => {
      if (e.detail.mode === 'editor' && activePage()) fitZoom();
    });

    initSignatureModal();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
