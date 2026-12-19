'use strict';
/* A4 Print — 写真をA4に並べて印刷用PNGとして保存する専用ツール。
   画像処理はすべて端末内で完結し、外部送信は行わない。 */

const PAGE = {
  portrait:  { w: 210, h: 297, pxW: 2480, pxH: 3508 },
  landscape: { w: 297, h: 210, pxW: 3508, pxH: 2480 },
};
const MARGIN_MM = 10;   // 印刷余白ガイド / 自動整列の余白
const GAP_MM = 4;       // 自動整列の画像間隔
const MIN_W_MM = 12;    // 画像の最小幅

/* ---------- 純粋関数（テスト対象） ---------- */

// 切り抜き＋回転後に表示される縦横比（幅÷高さ）
function displayAspect(natW, natH, crop, rotation) {
  const cw = natW * crop.w, ch = natH * crop.h;
  return (rotation % 180 === 0) ? cw / ch : ch / cw;
}

// 自動整列: 列数を全て試し、画像の合計面積が最大になる格子配置を選ぶ。
// セルは全て同じ大きさにし、最終行は中央寄せにする（大きさが不均一にならない）。
function autoLayout(aspects, pageW, pageH, margin, gap) {
  margin = margin == null ? MARGIN_MM : margin;
  gap = gap == null ? GAP_MM : gap;
  const n = aspects.length;
  if (!n) return [];
  const innerW = pageW - margin * 2, innerH = pageH - margin * 2;
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const cellW = (innerW - gap * (cols - 1)) / cols;
    const cellH = (innerH - gap * (rows - 1)) / rows;
    if (cellW <= 0 || cellH <= 0) continue;
    const pos = [];
    let area = 0;
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / cols);
      const inRow = Math.min(cols, n - row * cols);
      const a = aspects[i];
      let w = cellW, h = w / a;
      if (h > cellH) { h = cellH; w = h * a; }
      const col = i - row * cols;
      const rowOffsetX = (innerW - (inRow * cellW + (inRow - 1) * gap)) / 2;
      const cellX = margin + rowOffsetX + col * (cellW + gap);
      const cellY = margin + row * (cellH + gap);
      pos.push({ x: cellX + (cellW - w) / 2, y: cellY + (cellH - h) / 2, w, h });
      area += w * h;
    }
    if (!best || area > best.area) best = { area, pos };
  }
  return best ? best.pos : [];
}

// トリミング範囲の座標変換。cropは元画像（回転前）の割合、
// displayは回転後の見た目の割合。どちらも {x,y,w,h} 0..1。
function cropToDisplay(crop, rotation) {
  const { x, y, w, h } = crop;
  switch (((rotation % 360) + 360) % 360) {
    case 90:  return { x: 1 - (y + h), y: x, w: h, h: w };
    case 180: return { x: 1 - (x + w), y: 1 - (y + h), w, h };
    case 270: return { x: y, y: 1 - (x + w), w: h, h: w };
    default:  return { x, y, w, h };
  }
}
function displayToCrop(d, rotation) {
  const { x, y, w, h } = d;
  switch (((rotation % 360) + 360) % 360) {
    case 90:  return { x: y, y: 1 - (x + w), w: h, h: w };
    case 180: return { x: 1 - (x + w), y: 1 - (y + h), w, h };
    case 270: return { x: 1 - (y + h), y: x, w: h, h: w };
    default:  return { x, y, w, h };
  }
}

// PNGに pHYs チャンク（解像度メタデータ）を付与する。既存があれば置き換える。
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function insertPngDpi(input, dpi) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return bytes;
  const ppm = Math.round(dpi / 0.0254); // pixels per metre (300dpi = 11811)
  const chunk = new Uint8Array(21);    // len(4)+type(4)+data(9)+crc(4)
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1; // unit = metre
  dv.setUint32(17, crc32(chunk.subarray(4, 17)));
  // 既存チャンクを走査し、pHYsを除いた本体を作る（IHDRの直後に挿入）
  const parts = [bytes.subarray(0, 8)];
  let off = 8, inserted = false;
  while (off + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + off, 4).getUint32(0);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const end = off + 12 + len;
    if (end > bytes.length) break;
    if (type !== 'pHYs') parts.push(bytes.subarray(off, end));
    if (type === 'IHDR' && !inserted) { parts.push(chunk); inserted = true; }
    off = end;
    if (type === 'IEND') break;
  }
  if (!inserted) return bytes;
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PAGE, autoLayout, displayAspect, cropToDisplay, displayToCrop, insertPngDpi, crc32 };
}

/* ---------- アプリ本体 ---------- */
if (typeof document !== 'undefined') (() => {
  const $ = (id) => document.getElementById(id);
  const stage = $('stage'), canvas = $('page'), ctx = canvas.getContext('2d');
  const fileInput = $('fileInput');

  let orientation = 'portrait';
  let items = [];               // {id,x,y,w,h,crop,rotation} 単位mm
  let selectedId = null;
  const registry = new Map();   // id -> {blob, preview(canvas), natW, natH}
  let nextId = 1;
  let undoStack = [], redoStack = [];
  let snapLines = { x: [], y: [] };
  let scale = 1;                // px per mm (CSSピクセル)
  let toastTimer = 0;

  const page = () => PAGE[orientation];
  const selected = () => items.find((i) => i.id === selectedId) || null;
  const aspectOf = (item) => {
    const r = registry.get(item.id);
    return displayAspect(r.natW, r.natH, item.crop, item.rotation);
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms || 2600);
  }

  /* ----- 履歴 ----- */
  const snapshot = () => JSON.stringify({ orientation, items, selectedId });
  function restore(s) {
    const d = JSON.parse(s);
    orientation = d.orientation; items = d.items; selectedId = d.selectedId;
    syncUI(); draw();
  }
  function commit(beforeSnap) {
    if (beforeSnap === snapshot()) return;
    undoStack.push(beforeSnap);
    if (undoStack.length > 60) undoStack.shift();
    redoStack = [];
    syncUI();
  }
  $('undoBtn').addEventListener('click', () => {
    if (!undoStack.length) return;
    redoStack.push(snapshot());
    restore(undoStack.pop()); syncUI();
  });
  $('redoBtn').addEventListener('click', () => {
    if (!redoStack.length) return;
    undoStack.push(snapshot());
    restore(redoStack.pop()); syncUI();
  });

  $('resetBtn').addEventListener('click', () => {
    if (!items.length && orientation === 'portrait') return;
    if (!window.confirm('配置した画像をすべて消して、最初からにしますか？')) return;
    const before = snapshot();
    items = [];
    selectedId = null;
    orientation = 'portrait';
    commit(before);
    syncUI(); draw();
    toast('リセットしました。「戻す」で元に戻せます');
  });

  function syncUI() {
    $('undoBtn').disabled = !undoStack.length;
    $('redoBtn').disabled = !redoStack.length;
    $('resetBtn').disabled = !items.length && orientation === 'portrait';
    $('selBar').hidden = !selected();
    $('emptyState').hidden = items.length > 0;
    $('layoutBtn').disabled = !items.length;
    $('saveBtn').disabled = !items.length;
    $('orientBtn').textContent = orientation === 'portrait' ? '縦 ⇄ 横' : '横 ⇄ 縦';
    resizeCanvas();
  }

  /* ----- 描画 ----- */
  function resizeCanvas() {
    const r = stage.getBoundingClientRect();
    const pad = 20;
    scale = Math.min((r.width - pad) / page().w, (r.height - pad) / page().h);
    if (!(scale > 0)) scale = 1;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.style.width = (page().w * scale) + 'px';
    canvas.style.height = (page().h * scale) + 'px';
    canvas.width = Math.round(page().w * scale * dpr);
    canvas.height = Math.round(page().h * scale * dpr);
    draw();
  }

  function drawItem(c, item, src, srcW, srcH, mmScaleX, mmScaleY) {
    const sx = item.crop.x * srcW, sy = item.crop.y * srcH;
    const sw = item.crop.w * srcW, sh = item.crop.h * srcH;
    const dw = item.w * mmScaleX, dh = item.h * mmScaleY;
    const odd = item.rotation % 180 !== 0;
    c.save();
    c.translate((item.x + item.w / 2) * mmScaleX, (item.y + item.h / 2) * mmScaleY);
    c.rotate(item.rotation * Math.PI / 180);
    c.drawImage(src, sx, sy, sw, sh, -(odd ? dh : dw) / 2, -(odd ? dw : dh) / 2, odd ? dh : dw, odd ? dw : dh);
    c.restore();
  }

  function draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const s = scale * dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    for (const item of items) {
      const r = registry.get(item.id);
      if (r) drawItem(ctx, item, r.preview, r.preview.width, r.preview.height, s, s);
    }
    // 余白ガイド（保存画像には含めない）
    ctx.strokeStyle = '#c9c9cf';
    ctx.lineWidth = Math.max(1, dpr * 0.75);
    ctx.setLineDash([5 * dpr, 4 * dpr]);
    ctx.strokeRect(MARGIN_MM * s, MARGIN_MM * s,
      (page().w - MARGIN_MM * 2) * s, (page().h - MARGIN_MM * 2) * s);
    ctx.setLineDash([]);
    // スナップ補助線
    ctx.strokeStyle = '#0a84ff';
    ctx.lineWidth = Math.max(1, dpr);
    for (const x of snapLines.x) {
      ctx.beginPath(); ctx.moveTo(x * s, 0); ctx.lineTo(x * s, canvas.height); ctx.stroke();
    }
    for (const y of snapLines.y) {
      ctx.beginPath(); ctx.moveTo(0, y * s); ctx.lineTo(canvas.width, y * s); ctx.stroke();
    }
    // 選択枠とハンドル
    const sel = selected();
    if (sel) {
      ctx.strokeStyle = '#0a84ff';
      ctx.lineWidth = 1.6 * dpr;
      ctx.strokeRect(sel.x * s, sel.y * s, sel.w * s, sel.h * s);
      const hr = 7 * dpr;
      for (const [hx, hy] of corners(sel)) {
        ctx.beginPath();
        ctx.arc(hx * s, hy * s, hr, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill();
        ctx.strokeStyle = '#0a84ff'; ctx.lineWidth = 1.6 * dpr; ctx.stroke();
      }
    }
  }
  const corners = (i) => [[i.x, i.y], [i.x + i.w, i.y], [i.x, i.y + i.h], [i.x + i.w, i.y + i.h]];

  new ResizeObserver(resizeCanvas).observe(stage);
  window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 250));

  /* ----- 画像の読み込み ----- */
  // EXIFの向きを反映してデコードする。HEIC等で失敗したら次の方法を試す。
  async function decode(blob) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
      catch (e) { /* fall through */ }
      try { return await createImageBitmap(blob); }
      catch (e) { /* fall through */ }
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }
  }
  const srcSize = (src) => ({
    w: src.naturalWidth || src.width,
    h: src.naturalHeight || src.height,
  });

  async function addFiles(fileList) {
    const files = [...fileList].filter((f) => !f.type || f.type.startsWith('image/'));
    if (!files.length) return;
    const before = snapshot();
    const addBtn = $('addBtn');
    addBtn.disabled = true; addBtn.textContent = '読み込み中…';
    let added = 0, failed = 0;
    for (const file of files) {
      try {
        const bmp = await decode(file);
        const { w: natW, h: natH } = srcSize(bmp);
        if (!natW || !natH) throw new Error('empty image');
        // プレビュー用に縮小コピーを作り、原寸はBlobのまま保持する（メモリ対策）
        const k = Math.min(1, 1600 / Math.max(natW, natH));
        const preview = document.createElement('canvas');
        preview.width = Math.max(1, Math.round(natW * k));
        preview.height = Math.max(1, Math.round(natH * k));
        preview.getContext('2d').drawImage(bmp, 0, 0, preview.width, preview.height);
        if (bmp.close) bmp.close();
        const id = nextId++;
        registry.set(id, { blob: file, preview, natW, natH });
        items.push({ id, x: 0, y: 0, w: 50, h: 50, crop: { x: 0, y: 0, w: 1, h: 1 }, rotation: 0 });
        added++;
      } catch (e) {
        failed++;
      }
    }
    addBtn.disabled = false; addBtn.innerHTML = '<span aria-hidden="true">＋</span> 写真追加';
    if (added) {
      applyAutoLayout();
      selectedId = null;
      commit(before);
      syncUI(); draw();
    }
    if (failed) {
      toast(added
        ? `${added}枚を追加しました。${failed}枚は読み込めませんでした`
        : '読み込めませんでした。別の画像でお試しください', 3600);
    }
  }

  function applyAutoLayout() {
    const pos = autoLayout(items.map(aspectOf), page().w, page().h);
    items.forEach((item, i) => Object.assign(item, pos[i]));
  }

  $('addBtn').addEventListener('click', () => fileInput.click());
  $('emptyPick').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });

  /* ----- コピーした画像の貼り付け ----- */
  $('pasteBtn').addEventListener('click', async () => {
    if (!navigator.clipboard || !navigator.clipboard.read) {
      toast('この環境では貼り付けボタンが使えません。長押しの「ペースト」をお試しください', 4000);
      return;
    }
    try {
      const clipItems = await navigator.clipboard.read();
      const blobs = [];
      for (const clipItem of clipItems) {
        for (const type of clipItem.types) {
          if (type.startsWith('image/')) {
            blobs.push(await clipItem.getType(type));
            break;
          }
        }
      }
      if (!blobs.length) {
        toast('コピーされた画像がありません。先に画像をコピーしてください', 3600);
        return;
      }
      addFiles(blobs);
    } catch (e) {
      // iOSでは確認ポップアップで許可されなかった場合など
      toast('貼り付けできませんでした。画像をコピーしてから、もう一度お試しください', 4000);
    }
  });

  // キーボードのペースト（iPad等）や長押しペーストにも対応
  document.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])]
      .filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });

  $('layoutBtn').addEventListener('click', () => {
    if (!items.length) return;
    const before = snapshot();
    applyAutoLayout();
    commit(before); draw();
  });

  $('orientBtn').addEventListener('click', () => {
    const before = snapshot();
    const old = page();
    orientation = orientation === 'portrait' ? 'landscape' : 'portrait';
    const nw = page();
    for (const item of items) {
      item.x = item.x / old.w * nw.w;
      item.y = item.y / old.h * nw.h;
      item.w = item.w / old.w * nw.w;
      item.h = item.w / aspectOf(item);
      clampInside(item);
    }
    commit(before); syncUI(); draw();
  });

  function clampInside(item) {
    // 少なくとも一部が用紙内に残るようにする
    item.x = clamp(item.x, -item.w + 10, page().w - 10);
    item.y = clamp(item.y, -item.h + 10, page().h - 10);
  }
  function fitToPage(item) {
    const maxW = page().w - MARGIN_MM * 2, maxH = page().h - MARGIN_MM * 2;
    if (item.w > maxW) { item.w = maxW; item.h = item.w / aspectOf(item); }
    if (item.h > maxH) { item.h = maxH; item.w = item.h * aspectOf(item); }
  }

  /* ----- 選択中の編集 ----- */
  $('rotateBtn').addEventListener('click', () => {
    const sel = selected(); if (!sel) return;
    const before = snapshot();
    const cx = sel.x + sel.w / 2, cy = sel.y + sel.h / 2;
    sel.rotation = (sel.rotation + 90) % 360;
    [sel.w, sel.h] = [sel.h, sel.w];
    fitToPage(sel);
    sel.x = cx - sel.w / 2; sel.y = cy - sel.h / 2;
    clampInside(sel);
    commit(before); draw();
  });
  $('deleteBtn').addEventListener('click', () => {
    const sel = selected(); if (!sel) return;
    const before = snapshot();
    items = items.filter((i) => i.id !== sel.id);
    selectedId = null;
    commit(before); syncUI(); draw();
  });
  $('frontBtn').addEventListener('click', () => moveZ(true));
  $('backBtn').addEventListener('click', () => moveZ(false));
  function moveZ(toFront) {
    const sel = selected(); if (!sel) return;
    const before = snapshot();
    items = items.filter((i) => i.id !== sel.id);
    if (toFront) items.push(sel); else items.unshift(sel);
    commit(before); draw();
  }

  /* ----- タッチ / マウス操作 ----- */
  const pointers = new Map(); // pointerId -> {x,y} mm
  let gesture = null;         // {type:'drag'|'resize'|'pinch', ...}
  let lastTap = { id: null, time: 0 };

  function toMm(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  }
  function hitItem(p) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (p.x >= it.x && p.x <= it.x + it.w && p.y >= it.y && p.y <= it.y + it.h) return it;
    }
    return null;
  }
  function hitHandle(p) {
    const sel = selected(); if (!sel) return -1;
    const tol = 16 / scale;
    const cs = corners(sel);
    for (let i = 0; i < 4; i++) {
      if (Math.abs(p.x - cs[i][0]) <= tol && Math.abs(p.y - cs[i][1]) <= tol) return i;
    }
    return -1;
  }

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const p = toMm(e);
    pointers.set(e.pointerId, p);
    if (pointers.size === 2 && selected()) {
      const [a, b] = [...pointers.values()];
      const sel = selected();
      gesture = {
        type: 'pinch', before: gesture ? gesture.before : snapshot(),
        startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        startMid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        startW: sel.w,
        startCx: sel.x + sel.w / 2, startCy: sel.y + sel.h / 2,
      };
      return;
    }
    if (pointers.size > 1) return;
    const handle = hitHandle(p);
    if (handle >= 0) {
      const sel = selected();
      const cs = corners(sel);
      const anchor = cs[3 - handle];
      gesture = {
        type: 'resize', before: snapshot(), handle,
        anchor: { x: anchor[0], y: anchor[1] },
        startW: sel.w, startH: sel.h,
        sx: handle % 2 === 0 ? -1 : 1,       // 左側ハンドルは-1
        sy: handle < 2 ? -1 : 1,             // 上側ハンドルは-1
      };
      return;
    }
    const hit = hitItem(p);
    if (hit) {
      selectedId = hit.id;
      gesture = { type: 'drag', before: snapshot(), dx: p.x - hit.x, dy: p.y - hit.y, startX: p.x, startY: p.y, moved: false };
    } else {
      selectedId = null;
      gesture = null;
    }
    syncUI(); draw();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = toMm(e);
    pointers.set(e.pointerId, p);
    const sel = selected();
    if (!gesture || !sel) return;
    if (gesture.type === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      sel.w = clamp(gesture.startW * dist / gesture.startDist, MIN_W_MM, page().w * 1.5);
      sel.h = sel.w / aspectOf(sel);
      sel.x = gesture.startCx + (mid.x - gesture.startMid.x) - sel.w / 2;
      sel.y = gesture.startCy + (mid.y - gesture.startMid.y) - sel.h / 2;
      draw();
    } else if (gesture.type === 'drag') {
      if (Math.hypot(p.x - gesture.startX, p.y - gesture.startY) > 1.5) gesture.moved = true;
      let nx = p.x - gesture.dx, ny = p.y - gesture.dy;
      const snapped = applySnap(sel, nx, ny);
      sel.x = snapped.x; sel.y = snapped.y;
      snapLines = { x: snapped.linesX, y: snapped.linesY };
      draw();
    } else if (gesture.type === 'resize') {
      // 対角を固定し、対角線方向への射影で拡大率を求める（縦横比維持）
      const vx = gesture.sx * gesture.startW, vy = gesture.sy * gesture.startH;
      const px = p.x - gesture.anchor.x, py = p.y - gesture.anchor.y;
      const k = (px * vx + py * vy) / (vx * vx + vy * vy);
      sel.w = clamp(gesture.startW * k, MIN_W_MM, page().w * 1.5);
      sel.h = sel.w / aspectOf(sel);
      sel.x = gesture.sx > 0 ? gesture.anchor.x : gesture.anchor.x - sel.w;
      sel.y = gesture.sy > 0 ? gesture.anchor.y : gesture.anchor.y - sel.h;
      draw();
    }
  });

  function endPointer(e) {
    const wasGesture = gesture;
    pointers.delete(e.pointerId);
    if (pointers.size > 0) return;
    gesture = null;
    snapLines = { x: [], y: [] };
    if (wasGesture) {
      const sel = selected();
      if (sel) clampInside(sel);
      commit(wasGesture.before);
      // ダブルタップでトリミングを開く
      if (wasGesture.type === 'drag' && !wasGesture.moved && sel) {
        const now = Date.now();
        if (lastTap.id === sel.id && now - lastTap.time < 380) {
          lastTap = { id: null, time: 0 };
          openCrop();
          return;
        }
        lastTap = { id: sel.id, time: now };
      }
    }
    syncUI(); draw();
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  // スナップ: 用紙の端・余白・中央、他の画像の端・中央に吸着する
  function applySnap(sel, nx, ny) {
    const tol = 7 / scale;
    const xTargets = [
      [0, 0], [MARGIN_MM, MARGIN_MM],
      [(page().w - sel.w) / 2, page().w / 2],
      [page().w - MARGIN_MM - sel.w, page().w - MARGIN_MM],
      [page().w - sel.w, page().w],
    ];
    const yTargets = [
      [0, 0], [MARGIN_MM, MARGIN_MM],
      [(page().h - sel.h) / 2, page().h / 2],
      [page().h - MARGIN_MM - sel.h, page().h - MARGIN_MM],
      [page().h - sel.h, page().h],
    ];
    for (const o of items) {
      if (o.id === sel.id) continue;
      xTargets.push([o.x, o.x], [o.x + o.w - sel.w, o.x + o.w],
        [o.x + o.w / 2 - sel.w / 2, o.x + o.w / 2],
        [o.x - sel.w, o.x], [o.x + o.w, o.x + o.w]);
      yTargets.push([o.y, o.y], [o.y + o.h - sel.h, o.y + o.h],
        [o.y + o.h / 2 - sel.h / 2, o.y + o.h / 2],
        [o.y - sel.h, o.y], [o.y + o.h, o.y + o.h]);
    }
    let bestX = null, bestY = null;
    for (const [pos, line] of xTargets) {
      const d = Math.abs(pos - nx);
      if (d <= tol && (!bestX || d < bestX.d)) bestX = { pos, line, d };
    }
    for (const [pos, line] of yTargets) {
      const d = Math.abs(pos - ny);
      if (d <= tol && (!bestY || d < bestY.d)) bestY = { pos, line, d };
    }
    return {
      x: bestX ? bestX.pos : nx,
      y: bestY ? bestY.pos : ny,
      linesX: bestX ? [bestX.line] : [],
      linesY: bestY ? [bestY.line] : [],
    };
  }

  /* ----- トリミング（非破壊） ----- */
  const cropOverlay = $('cropOverlay'), cropCanvas = $('cropCanvas');
  const cropCtx = cropCanvas.getContext('2d');
  let cropState = null; // {item, disp:{x,y,w,h}, box:{x,y,w,h} CSSpx}

  function openCrop() {
    const sel = selected(); if (!sel) return;
    cropState = { item: sel, disp: cropToDisplay(sel.crop, sel.rotation), box: null, gesture: null };
    cropOverlay.hidden = false;
    layoutCrop();
  }
  function closeCrop() { cropOverlay.hidden = true; cropState = null; }
  $('cropBtn').addEventListener('click', openCrop);
  $('cropCancel').addEventListener('click', closeCrop);
  $('cropReset').addEventListener('click', () => {
    if (!cropState) return;
    cropState.disp = { x: 0, y: 0, w: 1, h: 1 };
    drawCrop();
  });
  $('cropDone').addEventListener('click', () => {
    if (!cropState) return;
    const before = snapshot();
    const item = cropState.item;
    const cx = item.x + item.w / 2, cy = item.y + item.h / 2;
    item.crop = displayToCrop(cropState.disp, item.rotation);
    item.h = item.w / aspectOf(item);
    fitToPage(item);
    item.x = cx - item.w / 2; item.y = cy - item.h / 2;
    clampInside(item);
    closeCrop();
    commit(before); syncUI(); draw();
  });

  function layoutCrop() {
    if (!cropState) return;
    const stageEl = $('cropStage');
    const r = stageEl.getBoundingClientRect();
    const reg = registry.get(cropState.item.id);
    const odd = cropState.item.rotation % 180 !== 0;
    const fullAspect = odd ? reg.natH / reg.natW : reg.natW / reg.natH;
    const pad = 28;
    let bw = r.width - pad * 2, bh = bw / fullAspect;
    if (bh > r.height - pad * 2) { bh = r.height - pad * 2; bw = bh * fullAspect; }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cropCanvas.style.width = bw + 'px';
    cropCanvas.style.height = bh + 'px';
    cropCanvas.width = Math.round(bw * dpr);
    cropCanvas.height = Math.round(bh * dpr);
    cropState.box = { w: bw, h: bh, dpr };
    drawCrop();
  }
  window.addEventListener('resize', () => { if (cropState) layoutCrop(); });

  function drawCrop() {
    if (!cropState || !cropState.box) return;
    const { item, disp, box } = cropState;
    const reg = registry.get(item.id);
    const dpr = box.dpr, W = box.w * dpr, H = box.h * dpr;
    const odd = item.rotation % 180 !== 0;
    cropCtx.setTransform(1, 0, 0, 1, 0, 0);
    cropCtx.fillStyle = '#111';
    cropCtx.fillRect(0, 0, cropCanvas.width, cropCanvas.height);
    cropCtx.save();
    cropCtx.translate(W / 2, H / 2);
    cropCtx.rotate(item.rotation * Math.PI / 180);
    cropCtx.drawImage(reg.preview, -(odd ? H : W) / 2, -(odd ? W : H) / 2, odd ? H : W, odd ? W : H);
    cropCtx.restore();
    const rx = disp.x * W, ry = disp.y * H, rw = disp.w * W, rh = disp.h * H;
    // 枠の外を暗くする
    cropCtx.beginPath();
    cropCtx.rect(0, 0, W, H);
    cropCtx.rect(rx, ry, rw, rh);
    cropCtx.fillStyle = 'rgba(0,0,0,.55)';
    cropCtx.fill('evenodd');
    // 三分割ガイド
    cropCtx.strokeStyle = 'rgba(255,255,255,.45)';
    cropCtx.lineWidth = dpr;
    for (let i = 1; i <= 2; i++) {
      cropCtx.beginPath();
      cropCtx.moveTo(rx + rw * i / 3, ry); cropCtx.lineTo(rx + rw * i / 3, ry + rh);
      cropCtx.moveTo(rx, ry + rh * i / 3); cropCtx.lineTo(rx + rw, ry + rh * i / 3);
      cropCtx.stroke();
    }
    cropCtx.strokeStyle = '#fff';
    cropCtx.lineWidth = 2 * dpr;
    cropCtx.strokeRect(rx, ry, rw, rh);
    const hr = 9 * dpr;
    for (const [hx, hy] of [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]]) {
      cropCtx.beginPath();
      cropCtx.arc(hx, hy, hr, 0, Math.PI * 2);
      cropCtx.fillStyle = '#fff'; cropCtx.fill();
      cropCtx.strokeStyle = '#111'; cropCtx.lineWidth = 1.5 * dpr; cropCtx.stroke();
    }
  }

  function cropPoint(e) {
    const r = cropCanvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  }
  cropCanvas.addEventListener('pointerdown', (e) => {
    if (!cropState) return;
    e.preventDefault();
    cropCanvas.setPointerCapture(e.pointerId);
    const p = cropPoint(e);
    const d = cropState.disp;
    const tolX = 26 / cropState.box.w, tolY = 26 / cropState.box.h;
    const cs = [[d.x, d.y], [d.x + d.w, d.y], [d.x, d.y + d.h], [d.x + d.w, d.y + d.h]];
    let handle = -1;
    for (let i = 0; i < 4; i++) {
      if (Math.abs(p.x - cs[i][0]) <= tolX && Math.abs(p.y - cs[i][1]) <= tolY) handle = i;
    }
    if (handle >= 0) {
      cropState.gesture = { type: 'resize', handle, start: { ...d } };
    } else if (p.x >= d.x && p.x <= d.x + d.w && p.y >= d.y && p.y <= d.y + d.h) {
      cropState.gesture = { type: 'move', dx: p.x - d.x, dy: p.y - d.y };
    } else {
      cropState.gesture = null;
    }
  });
  cropCanvas.addEventListener('pointermove', (e) => {
    if (!cropState || !cropState.gesture) return;
    const p = cropPoint(e);
    const d = cropState.disp, g = cropState.gesture;
    const MIN = 0.04;
    if (g.type === 'move') {
      d.x = clamp(p.x - g.dx, 0, 1 - d.w);
      d.y = clamp(p.y - g.dy, 0, 1 - d.h);
    } else {
      const s = g.start;
      let x1 = s.x, y1 = s.y, x2 = s.x + s.w, y2 = s.y + s.h;
      if (g.handle % 2 === 0) x1 = clamp(p.x, 0, x2 - MIN); else x2 = clamp(p.x, x1 + MIN, 1);
      if (g.handle < 2) y1 = clamp(p.y, 0, y2 - MIN); else y2 = clamp(p.y, y1 + MIN, 1);
      cropState.disp = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    drawCrop();
  });
  const endCropGesture = () => { if (cropState) cropState.gesture = null; };
  cropCanvas.addEventListener('pointerup', endCropGesture);
  cropCanvas.addEventListener('pointercancel', endCropGesture);

  /* ----- 保存（300dpi相当のPNG出力） ----- */
  $('saveBtn').addEventListener('click', async () => {
    if (!items.length) return;
    const btn = $('saveBtn');
    btn.disabled = true; btn.textContent = '作成中…';
    try {
      const pg = page();
      const out = document.createElement('canvas');
      out.width = pg.pxW; out.height = pg.pxH;
      const c = out.getContext('2d');
      c.fillStyle = '#fff';
      c.fillRect(0, 0, out.width, out.height);
      c.imageSmoothingEnabled = true;
      c.imageSmoothingQuality = 'high';
      // 原寸を1枚ずつデコードして描く（メモリ対策）
      for (const item of items) {
        const reg = registry.get(item.id);
        let src = null;
        try { src = await decode(reg.blob); } catch (e) { src = null; }
        if (src) {
          const { w, h } = srcSize(src);
          drawItem(c, item, src, w, h, pg.pxW / pg.w, pg.pxH / pg.h);
          if (src.close) src.close();
        } else {
          drawItem(c, item, reg.preview, reg.preview.width, reg.preview.height, pg.pxW / pg.w, pg.pxH / pg.h);
        }
      }
      const blob = await new Promise((res, rej) =>
        out.toBlob((b) => (b ? res(b) : rej(new Error('toBlob failed'))), 'image/png'));
      const bytes = insertPngDpi(new Uint8Array(await blob.arrayBuffer()), 300);
      const now = new Date();
      const pad2 = (n) => String(n).padStart(2, '0');
      const name = `A4_Print_${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}.png`;
      const file = new File([bytes], name, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: 'A4 Print' });
          toast('共有シートから「写真に保存」や印刷ができます', 3400);
        } catch (e) {
          if (e && e.name !== 'AbortError') downloadFile(file);
        }
      } else {
        downloadFile(file);
        toast('PNGを保存しました（2480×3508px / 300dpi）'.replace('2480×3508', `${pg.pxW}×${pg.pxH}`));
      }
    } catch (e) {
      toast('保存に失敗しました。画像の枚数を減らしてお試しください', 4000);
    } finally {
      btn.disabled = !items.length; btn.textContent = '保存';
    }
  });
  function downloadFile(file) {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url; a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 8000);
  }

  /* ----- 初期化 ----- */
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (!isStandalone && /iPhone|iPad|iPod/.test(navigator.userAgent)) {
    $('installHint').hidden = false;
  }
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  syncUI();
  draw();
})();
