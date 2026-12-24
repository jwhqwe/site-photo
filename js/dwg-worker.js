// 도면함: reads a DWG on the phone (GNU LibreDWG built for the web, vendor/libredwg-web-*) and turns it into plain
// lines, fills and text in drawing units, cut into sheets. Runs as a worker so the page stays responsive, and the
// worker is closed afterwards, which gives the library's memory back. Nothing is sent anywhere.
import { LibreDwg, Dwg_File_Type } from '../vendor/libredwg-web-0.9.10/dist/libredwg-web.js';

const LIB_DIR = new URL('../vendor/libredwg-web-0.9.10/wasm', import.meta.url).href;
const step = (t) => self.postMessage({ step: t });
let LIB = null;

self.onmessage = async (ev) => {
  try {
    step('DWG 읽는 프로그램 준비 중');
    const lib = await LibreDwg.create(LIB_DIR);
    LIB = lib;
    step('DWG 읽는 중');
    const dwg = lib.dwg_read_data(new Uint8Array(ev.data.buf), Dwg_File_Type.DWG);
    if (!dwg) throw new Error('DWG를 읽지 못했어요');
    step('선과 글자 정리 중');
    const db = lib.convert(dwg);
    try { lib.dwg_free(dwg); } catch (e) { /* the worker is closed anyway */ }
    // drawings this one refers to (external references), when given by name: { 'xref-form': ArrayBuffer }
    const xdbs = new Map();
    for (const [name, b] of Object.entries(ev.data.xrefs || {})) {
      try { const x = lib.dwg_read_data(new Uint8Array(b), Dwg_File_Type.DWG); if (x) { xdbs.set(name.toLowerCase(), lib.convert(x)); lib.dwg_free(x); } } catch (e) { /* skip it */ }
    }
    step('시트 나누는 중');
    const out = flatten(db, xdbs);
    const tr = [out.sc.buffer, out.ss.buffer, out.sclip.buffer, out.fc.buffer, out.fs.buffer, out.fr.buffer, out.fclip.buffer, out.fcol.buffer];
    self.postMessage({ done: out }, tr);
  } catch (e) {
    self.postMessage({ error: String((e && e.message) || e) });
  }
};

// ------------------------------------------------------------ geometry
// 2D affine [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f
const I = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const T = (x, y) => [1, 0, 0, 1, x, y];
const R = (r) => [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
const S = (x, y) => [x, 0, 0, y, 0, 0];
const MIRROR = [-1, 0, 0, 1, 0, 0]; // object coordinates of things drawn with extrusion (0, 0, -1)
const ocs = (e) => (e.extrusionDirection && e.extrusionDirection.z < -0.5 ? MIRROR : I);

function arcPts(cx, cy, r, a0, a1, out) {
  let sweep = a1 - a0;
  while (sweep <= 0) sweep += Math.PI * 2;
  const n = Math.max(2, Math.ceil(sweep / (Math.PI / 36)));
  for (let i = 0; i <= n; i++) { const a = a0 + (sweep * i) / n; out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return out;
}
// a polyline with bulges (arc segments between vertices)
function bulgePts(vs, closed) {
  const out = [];
  const n = vs.length;
  for (let i = 0; i < n; i++) {
    const p = vs[i];
    if (!closed && i === n - 1) { out.push([p.x, p.y]); break; }
    const q = vs[(i + 1) % n];
    const b = p.bulge || 0;
    if (!b || Math.abs(b) < 1e-9) { out.push([p.x, p.y]); continue; }
    const th = 4 * Math.atan(b), dx = q.x - p.x, dy = q.y - p.y, L = Math.hypot(dx, dy);
    if (L < 1e-12) { out.push([p.x, p.y]); continue; }
    const r = L / (2 * Math.sin(th / 2));
    const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
    const h = r * Math.cos(th / 2);
    const cx = mx - (dy / L) * h, cy = my + (dx / L) * h;
    const a0 = Math.atan2(p.y - cy, p.x - cx);
    const seg = Math.max(2, Math.ceil(Math.abs(th) / (Math.PI / 36)));
    for (let k = 0; k < seg; k++) { const a = a0 + (th * k) / seg; out.push([cx + Math.abs(r) * Math.cos(a), cy + Math.abs(r) * Math.sin(a)]); }
  }
  if (closed && out.length) out.push(out[0]);
  return out;
}
function splinePts(e) {
  const cp = e.controlPoints || [], fp = e.fitPoints || [];
  if (cp.length < 2) return fp.map((p) => [p.x, p.y]);
  const p = e.degree || 3, U = e.knots || [];
  if (U.length !== cp.length + p + 1) return cp.map((q) => [q.x, q.y]);
  const out = [], n = Math.max(16, cp.length * 6), u0 = U[p], u1 = U[cp.length];
  for (let s = 0; s <= n; s++) {
    const u = s === n ? u1 - 1e-9 * (u1 - u0) : u0 + ((u1 - u0) * s) / n;
    let k = p;
    while (k < cp.length - 1 && u >= U[k + 1]) k++;
    const d = [];
    for (let j = 0; j <= p; j++) { const c = cp[k - p + j]; d.push([c.x, c.y]); }
    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const i = k - p + j, den = U[i + p - r + 1] - U[i];
        const a = den ? (u - U[i]) / den : 0;
        d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1]];
      }
    }
    out.push(d[p]);
  }
  return out;
}
// MTEXT formatting codes out, line breaks kept
function plainMtext(s) {
  return String(s || '')
    .replace(/\\P/g, '\n').replace(/\\~/g, ' ')
    .replace(/\\[ACcFfHhQTWp][^;\\]*;/g, '').replace(/\\S([^;]*);/g, (m, t) => t.replace(/[#^]/, '/'))
    .replace(/\\[LlOoKkNX]/g, '').replace(/[{}]/g, '').replace(/\\\\/g, '\\');
}
const special = (s) => String(s || '').replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoO]/g, '').replace(/%%%/g, '%');

// ------------------------------------------------------------ walk the drawing
// what one drawing's names refer to: its layers, blocks and clip records
function ctxOf(db) {
  const layers = new Map((db.tables.LAYER && db.tables.LAYER.entries || []).map((l) => [l.name, l]));
  return {
    hidden: (n) => { const l = layers.get(n); return !!(l && (l.off || l.frozen)); },
    blocks: new Map((db.tables.BLOCK_RECORD && db.tables.BLOCK_RECORD.entries || []).map((b) => [b.name, b])),
    dicts: new Map((db.objects && db.objects.DICTIONARY || []).map((d) => [d.handle, d])),
    filters: new Map((db.objects && db.objects.SPATIAL_FILTER || []).map((f) => [f.handle, f])),
    blockBoxCache: new Map(),
  };
}

function flatten(db, xdbs = new Map()) {
  const C0 = ctxOf(db);
  const xctx = new Map();
  // an external reference (a block with no contents of its own, flag 4) drawn from the other drawing of that name
  const xrefOf = (blk) => {
    if (!blk || !(blk.flags & 4) || (blk.entities && blk.entities.length)) return null;
    const k = String(blk.name).toLowerCase();
    if (!xdbs.has(k) && typeof self.readXref === 'function' && LIB) {
      // on a computer the converter can hand over the referenced drawing by name (never in the app)
      xdbs.set(k, null);
      try {
        const b = self.readXref(blk.name);
        const x = b && LIB.dwg_read_data(new Uint8Array(b), Dwg_File_Type.DWG);
        if (x) { xdbs.set(k, LIB.convert(x)); LIB.dwg_free(x); }
      } catch (e) { /* not found or unreadable: drawn without it */ }
    }
    if (!xdbs.get(k)) return null;
    if (!xctx.has(k)) xctx.set(k, { db: xdbs.get(k), cx: ctxOf(xdbs.get(k)) });
    return xctx.get(k);
  };

  // lines kept flat (x, y, x, y, …) rather than as small point arrays: much less memory on a phone
  // points in fixed blocks: one plain array stops growing past about 120 million numbers (a big plan has more)
  const CH = 1 << 20, SXc = [];
  let SXn = 0;
  const SXget = (i) => SXc[i >>> 20][i & (CH - 1)];
  // which layer each line is on: only when the converter on a computer asks (the app never needs it)
  const layerIds = self.wantLayers ? new Map() : null, strokeLayer = [];
  const SS = [], strokeClip = [], fills = [], fillClip = [], fillCol = [], texts = [], clips = [], rects = [];
  const cmap = (m, pts) => pts.map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const stroke = (pts, clip, layer) => {
    // a broken point (missing, or not a number) would leave the line lists out of step: drop it first
    // (a point a billion units out is a construction line or a broken block, never part of a building)
    const okP = (p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) < 1e9 && Math.abs(p[1]) < 1e9;
    if (!pts.every(okP)) pts = pts.filter(okP);
    if (pts.length < 2) return;
    SS.push(SXn / 2); strokeClip.push(clip);
    if (layerIds) { if (!layerIds.has(layer)) layerIds.set(layer, layerIds.size); strokeLayer.push(layerIds.get(layer)); }
    for (const p of pts) {
      if (!(SXn & (CH - 1))) SXc.push(new Float64Array(CH));
      const c = SXc[SXn >>> 20], k = SXn & (CH - 1);
      c[k] = p[0]; c[k + 1] = p[1]; SXn += 2;
    }
    // sheet frames: a polyline running round an upright rectangle (every point on its edges, three corners or more)
    if (pts.length >= 4 && pts.length <= 12) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
      const ex = (x1 - x0) * 1e-4, ey = (y1 - y0) * 1e-4;
      if (x1 - x0 > 0 && y1 - y0 > 0 && pts.every((p) => Math.abs(p[0] - x0) <= ex || Math.abs(p[0] - x1) <= ex || Math.abs(p[1] - y0) <= ey || Math.abs(p[1] - y1) <= ey)) {
        const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].filter(([cx, cy]) => pts.some((p) => Math.abs(p[0] - cx) <= ex && Math.abs(p[1] - cy) <= ey)).length;
        if (corners >= 3) rects.push([x0, y0, x1, y1, layer]);
      }
    }
  };
  const fill = (rings, clip, col) => { const rs = rings.filter((r) => r.length >= 3 && r.every((p) => Math.abs(p[0]) < 1e9 && Math.abs(p[1]) < 1e9)); if (rs.length) { fills.push(rs); fillClip.push(clip); fillCol.push(col); } };
  const text = (m, x, y, h, rot, wf, str, ha, va, clip) => {
    const t = special(str).trim();
    if (!t || !(h > 0)) return;
    const X = m[0] * x + m[2] * y + m[4], Y = m[1] * x + m[3] * y + m[5];
    const sy = Math.hypot(m[2], m[3]);
    const dx = m[0] * Math.cos(rot) + m[2] * Math.sin(rot), dy = m[1] * Math.cos(rot) + m[3] * Math.sin(rot);
    let r = Math.atan2(dy, dx);
    if (m[0] * m[3] - m[1] * m[2] < 0) { r += Math.PI; ha = 2 - ha; } // a mirrored block keeps its text readable
    texts.push({ x: X, y: Y, h: h * sy, r, w: wf || 1, t, ha, va, clip });
  };
  const clipOf = (ins, m, parent, cx) => {
    const xd = cx.dicts.get(ins.ownerDictionaryHardId);
    const fd = xd && xd.entries && cx.dicts.get(xd.entries.ACAD_FILTER);
    const sf = fd && fd.entries && cx.filters.get(fd.entries.SPATIAL);
    if (!sf || !sf.vertices || sf.vertices.length < 2) return parent;
    const ib = sf.invertBlockMatrix || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
    let vs = sf.vertices.map((v) => [ib[0] * v.x + ib[1] * v.y + ib[3], ib[4] * v.x + ib[5] * v.y + ib[7]]);
    if (vs.length === 2) { const [[ax, ay], [bx, by]] = vs; vs = [[ax, ay], [bx, ay], [bx, by], [ax, by]]; }
    const wp = cmap(m, vs);
    // the clip's box (inside its parent's): what falls outside it is never drawn, so it is not even expanded
    let bx = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of wp) bx = [Math.min(bx[0], x), Math.min(bx[1], y), Math.max(bx[2], x), Math.max(bx[3], y)];
    const pb = parent ? clipBox[parent - 1] : null;
    if (pb) bx = [Math.max(bx[0], pb[0]), Math.max(bx[1], pb[1]), Math.min(bx[2], pb[2]), Math.min(bx[3], pb[3])];
    clips.push({ p: wp.flat(), parent });
    clipBox.push(bx);
    return clips.length; // clip ids start at 1; 0 means none
  };

  // ---- boxes in an entity's own coordinates (cached), to skip what a clip cuts away without expanding it
  const clipBox = [];
  const boxCache = new WeakMap();
  const U = (b, x, y) => { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; };
  const tbox = (m, b) => { // a box through a matrix: the box of its four corners
    const o = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]) U(o, m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    return o;
  };
  const insertLocal = (e, bp) => mul(mul(mul(ocs(e), T(e.insertionPoint.x, e.insertionPoint.y)), R(e.rotation || 0)), mul(S(e.xScale || 1, e.yScale || 1), T(-bp.x, -bp.y)));
  function blockBox(name, depth, cx) {
    if (cx.blockBoxCache.has(name)) return cx.blockBoxCache.get(name);
    cx.blockBoxCache.set(name, null); // a block inside itself: unknown
    let blk = cx.blocks.get(name), ecx = cx;
    const xr = xrefOf(blk);
    if (xr) { blk = { entities: xr.db.entities }; ecx = xr.cx; }
    let b = null;
    if (blk && blk.entities && depth < 12) {
      b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const e of blk.entities) {
        const lb = localBox(e, depth + 1, ecx);
        if (!lb) { b = null; break; }
        if (lb[0] <= lb[2]) { U(b, lb[0], lb[1]); U(b, lb[2], lb[3]); }
      }
    }
    cx.blockBoxCache.set(name, b);
    return b;
  }
  function localBox(e, depth = 0, cx = C0) {
    if (boxCache.has(e)) return boxCache.get(e);
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    const pts = (vs) => { for (const v of vs || []) U(b, v.x, v.y); };
    try {
      switch (e.type) {
        case 'LINE': U(b, e.startPoint.x, e.startPoint.y); U(b, e.endPoint.x, e.endPoint.y); break;
        case 'LWPOLYLINE': case 'POLYLINE2D': case 'POLYLINE3D': case 'POLYLINE': {
          pts(e.vertices);
          const pad = (e.vertices || []).some((v) => v.bulge) ? Math.max(b[2] - b[0], b[3] - b[1]) * 0.5 : 0;
          b = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
          if (ocs(e) !== I) b = tbox(MIRROR, b);
          break;
        }
        case 'CIRCLE': case 'ARC': U(b, e.center.x - e.radius, e.center.y - e.radius); U(b, e.center.x + e.radius, e.center.y + e.radius); if (ocs(e) !== I) b = tbox(MIRROR, b); break;
        case 'ELLIPSE': { const r = Math.hypot(e.majorAxisEndPoint.x, e.majorAxisEndPoint.y); U(b, e.center.x - r, e.center.y - r); U(b, e.center.x + r, e.center.y + r); if (ocs(e) !== I) b = tbox(MIRROR, b); break; }
        case 'SPLINE': pts(e.controlPoints); pts(e.fitPoints); break;
        case 'SOLID': case 'TRACE': pts([e.corner1, e.corner2, e.corner3, e.corner4].filter(Boolean)); if (ocs(e) !== I) b = tbox(MIRROR, b); break;
        case 'TEXT': case 'MTEXT': case 'ATTRIB': {
          const t = e.type === 'ATTRIB' ? (e.text || {}) : e;
          const p = e.insertionPoint || t.startPoint || t.endPoint;
          const h = t.textHeight || 0, txt = e.type === 'ATTRIB' ? t.text : e.text;
          const r = h * (String(txt || '').length + 2) * 1.5 + (e.rectWidth || 0);
          if (p) { U(b, p.x - r, p.y - r); U(b, p.x + r, p.y + r); }
          if (ocs(e) !== I) b = tbox(MIRROR, b);
          break;
        }
        case 'HATCH': {
          for (const bp of e.boundaryPaths || []) {
            pts(bp.vertices);
            for (const ed of bp.edges || []) {
              if (ed.start) U(b, ed.start.x, ed.start.y);
              if (ed.end && ed.type === 1) U(b, ed.end.x, ed.end.y);
              if (ed.center) { const r = ed.radius != null ? ed.radius : Math.hypot((ed.end || {}).x || 0, (ed.end || {}).y || 0); U(b, ed.center.x - r, ed.center.y - r); U(b, ed.center.x + r, ed.center.y + r); }
              pts(ed.controlPoints);
            }
          }
          if (ocs(e) !== I) b = tbox(MIRROR, b);
          break;
        }
        case 'INSERT': {
          const blk = cx.blocks.get(e.name);
          const bb = blk && blockBox(e.name, depth, cx);
          if (!bb) { b = null; break; }
          if (bb[0] > bb[2]) break;
          const nc = Math.max(1, e.columnCount || 1), nr = Math.max(1, e.rowCount || 1);
          const bb2 = [bb[0], bb[1], bb[2] + (nc - 1) * (e.columnSpacing || 0) / (e.xScale || 1), bb[3] + (nr - 1) * (e.rowSpacing || 0) / (e.yScale || 1)];
          b = tbox(insertLocal(e, blk.basePoint || { x: 0, y: 0 }), [Math.min(bb[0], bb2[2]), Math.min(bb[1], bb2[3]), Math.max(bb[2], bb2[2]), Math.max(bb[3], bb2[3])]);
          for (const a of e.attribs || []) { const ab = localBox(a, depth + 1, cx); if (ab && ab[0] <= ab[2]) { U(b, ab[0], ab[1]); U(b, ab[2], ab[3]); } }
          break;
        }
        case 'DIMENSION': { const bb = e.name && blockBox(e.name, depth, cx); b = bb ? bb.slice() : null; break; }
        default: b = null; // unknown kinds are never skipped
      }
    } catch (err) { b = null; }
    boxCache.set(e, b);
    return b;
  }

  const walk = (ents, m, clip, depth, parentLayer, cx = C0) => {
    const cb = clip ? clipBox[clip - 1] : null;
    for (const e of ents || []) {
      if (e.isVisible === false) continue;
      const layer = e.layer === '0' && parentLayer ? parentLayer : e.layer;
      if (cx.hidden(layer)) continue;
      if (cb) {
        const lb = localBox(e, 0, cx);
        if (lb) {
          if (lb[0] > lb[2]) continue; // nothing in it
          const wb = tbox(m, lb);
          if (wb[2] < cb[0] || wb[0] > cb[2] || wb[3] < cb[1] || wb[1] > cb[3]) continue; // all of it cut away
        }
      }
      // a sheet border placed as a block or an outside drawing (XREF-FORM, TITLE, 도곽): its outline is a sheet frame
      if (depth === 0 && e.type === 'INSERT' && /BORD|FORM|TITL|FRAME|SHEET|도곽|도면틀/i.test(e.name || '')) {
        try {
          // its outline from what can be measured (a border's text or hatch may not be)
          let blk = cx.blocks.get(e.name), ecx = cx;
          const xr = xrefOf(blk);
          if (xr) { blk = { entities: xr.db.entities, basePoint: blk.basePoint }; ecx = xr.cx; }
          const bb = [Infinity, Infinity, -Infinity, -Infinity];
          for (const be of (blk && blk.entities) || []) {
            const lb = localBox(be, 1, ecx);
            if (lb && lb[0] <= lb[2]) { U(bb, lb[0], lb[1]); U(bb, lb[2], lb[3]); }
          }
          if (bb[0] < bb[2] && bb[1] < bb[3]) {
            const wb = tbox(mul(m, insertLocal(e, blk.basePoint || { x: 0, y: 0 })), bb);
            rects.push([wb[0], wb[1], wb[2], wb[3], 'FORM-BLOCK ' + e.name]);
          }
        } catch (err) { /* no frame from it */ }
      }
      try {
        const om = mul(m, ocs(e));
        switch (e.type) {
          case 'LINE': stroke(cmap(m, [[e.startPoint.x, e.startPoint.y], [e.endPoint.x, e.endPoint.y]]), clip, layer); break;
          case 'LWPOLYLINE': stroke(cmap(om, bulgePts(e.vertices || [], !!(e.flag & 1))), clip, layer); break;
          case 'POLYLINE2D': case 'POLYLINE3D': case 'POLYLINE':
            stroke(cmap(om, bulgePts((e.vertices || []).filter((v) => !(v.flag & 16)), !!(e.flag & 1))), clip, layer); break;
          case 'CIRCLE': stroke(cmap(om, arcPts(e.center.x, e.center.y, e.radius, 0, Math.PI * 2, [])), clip, layer); break;
          case 'ARC': stroke(cmap(om, arcPts(e.center.x, e.center.y, e.radius, e.startAngle, e.endAngle, [])), clip, layer); break;
          case 'ELLIPSE': {
            const c = e.center, a = e.majorAxisEndPoint, ra = Math.hypot(a.x, a.y), rb = ra * e.axisRatio, th = Math.atan2(a.y, a.x);
            let t0 = e.startAngle || 0, t1 = e.endAngle == null ? Math.PI * 2 : e.endAngle;
            while (t1 <= t0) t1 += Math.PI * 2;
            const n = Math.max(8, Math.ceil((t1 - t0) / (Math.PI / 36))), pts = [];
            for (let i = 0; i <= n; i++) {
              const t = t0 + ((t1 - t0) * i) / n, x = ra * Math.cos(t), y = rb * Math.sin(t);
              pts.push([c.x + x * Math.cos(th) - y * Math.sin(th), c.y + x * Math.sin(th) + y * Math.cos(th)]);
            }
            stroke(cmap(om, pts), clip, layer); break;
          }
          case 'SPLINE': stroke(cmap(m, splinePts(e)), clip, layer); break;
          case 'SOLID': case 'TRACE': {
            const q = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3].filter(Boolean).map((p) => [p.x, p.y]);
            fill([cmap(om, q)], clip, 2); break;
          }
          case 'HATCH': {
            if (!e.solidFill) break;
            const rings = [];
            for (const bp of e.boundaryPaths || []) {
              if (bp.vertices && bp.vertices.length) { rings.push(cmap(om, bulgePts(bp.vertices, true))); continue; }
              const r = [];
              for (const ed of bp.edges || []) {
                const ccw = ed.isCCW == null || !!ed.isCCW;
                if (ed.type === 2 && ed.center) {
                  // a clockwise edge keeps its angles as if mirrored: the points are at -angle
                  if (ccw) r.push(...arcPts(ed.center.x, ed.center.y, ed.radius, ed.startAngle, ed.endAngle, []));
                  else r.push(...arcPts(ed.center.x, ed.center.y, ed.radius, -ed.endAngle, -ed.startAngle, []).reverse());
                } else if (ed.type === 3 && ed.center && ed.end) {
                  const ra = Math.hypot(ed.end.x, ed.end.y), rb = ra * (ed.lengthOfMinorAxis || 1), th = Math.atan2(ed.end.y, ed.end.x);
                  let t0 = ccw ? ed.startAngle : -ed.endAngle, t1 = ccw ? ed.endAngle : -ed.startAngle;
                  while (t1 <= t0) t1 += Math.PI * 2;
                  const pts = [];
                  for (let i = 0; i <= 24; i++) { const t = t0 + ((t1 - t0) * i) / 24, x = ra * Math.cos(t), y = rb * Math.sin(t); pts.push([ed.center.x + x * Math.cos(th) - y * Math.sin(th), ed.center.y + x * Math.sin(th) + y * Math.cos(th)]); }
                  r.push(...(ccw ? pts : pts.reverse()));
                } else if (ed.controlPoints) r.push(...splinePts(ed));
                else if (ed.start && ed.end) { r.push([ed.start.x, ed.start.y], [ed.end.x, ed.end.y]); }
              }
              if (r.length >= 3) rings.push(cmap(om, r));
            }
            fill(rings, clip, 1); break;
          }
          case 'WIPEOUT': {
            const p = e.position, u = e.uPixel, v = e.vPixel;
            const b = (e.clippingBoundaryPath || []).map((q) => [p.x + u.x * (q.x + 0.5) + v.x * (0.5 - q.y), p.y + u.y * (q.x + 0.5) + v.y * (0.5 - q.y)]);
            if (b.length >= 3) fill([cmap(m, b)], clip, 0);
            break;
          }
          case 'TEXT': {
            const al = (e.halign || 0) || (e.valign || 0);
            const pt = al && e.endPoint ? e.endPoint : e.startPoint;
            const ha = e.halign === 1 || e.halign === 4 ? 1 : e.halign === 2 ? 2 : 0;
            const va = e.halign === 4 ? 2 : e.valign || 0;
            text(om, pt.x, pt.y, e.textHeight, e.rotation || 0, e.xScale, e.text, ha, va, clip); break;
          }
          case 'ATTRIB': {
            const t = e.text || {};
            if (e.flags & 1) break;
            const al = (t.halign || 0) || (t.valign || 0);
            const pt = al && (e.alignmentPoint || t.endPoint) ? (e.alignmentPoint || t.endPoint) : t.startPoint;
            if (!pt) break;
            const ha = t.halign === 1 || t.halign === 4 ? 1 : t.halign === 2 ? 2 : 0;
            text(om, pt.x, pt.y, t.textHeight, t.rotation || 0, t.xScale, t.text, ha, t.halign === 4 ? 2 : t.valign || 0, clip); break;
          }
          case 'MTEXT': {
            const lines = plainMtext(e.text).split('\n');
            const h = e.textHeight, ap = (e.attachmentPoint || 1) - 1, col = ap % 3, row = Math.floor(ap / 3);
            let rot = e.rotation || 0;
            if (e.direction && (e.direction.x || e.direction.y)) rot = Math.atan2(e.direction.y, e.direction.x);
            const lh = h * 1.667 * (e.lineSpacing || 1), total = h + lh * (lines.length - 1);
            const top = row === 0 ? 0 : row === 1 ? total / 2 : total; // from the insertion point down to the first line's top
            lines.forEach((ln, i) => {
              const dy = top - h - lh * i; // baseline of line i, in text frame (y up)
              const x = e.insertionPoint.x - Math.sin(rot) * dy, y = e.insertionPoint.y + Math.cos(rot) * dy;
              text(om, x, y, h, rot, 1, ln, col, 0, clip);
            });
            break;
          }
          case 'INSERT': {
            if (depth > 12) break;
            let blk = cx.blocks.get(e.name), ecx = cx;
            const xr = xrefOf(blk);
            if (xr) { blk = { entities: xr.db.entities, basePoint: blk.basePoint }; ecx = xr.cx; }
            if (!blk || !blk.entities) break;
            const bp = blk.basePoint || { x: 0, y: 0 };
            const nc = Math.max(1, e.columnCount || 1), nr = Math.max(1, e.rowCount || 1);
            for (let ci = 0; ci < nc; ci++) {
              for (let ri = 0; ri < nr; ri++) {
                const mi = mul(mul(mul(mul(mul(m, ocs(e)), T(e.insertionPoint.x, e.insertionPoint.y)), R(e.rotation || 0)),
                  T(ci * (e.columnSpacing || 0), ri * (e.rowSpacing || 0))), mul(S(e.xScale || 1, e.yScale || 1), T(-bp.x, -bp.y)));
                const cl = clipOf(e, mi, clip, cx);
                walk(blk.entities, mi, cl, depth + 1, layer, ecx);
              }
            }
            for (const a of e.attribs || []) walk([a], m, clip, depth + 1, layer, cx);
            break;
          }
          case 'DIMENSION': {
            const blk = e.name && cx.blocks.get(e.name);
            if (blk && blk.entities && depth < 12) walk(blk.entities, m, clip, depth + 1, layer, cx);
            break;
          }
          default: break;
        }
      } catch (err) { /* one odd entity does not stop the drawing */ }
    }
  };
  walk(db.entities, I, 0, 0, '');

  // sheets: the biggest rectangles (sheet frames), else the whole drawing
  const xs = [], ys = [];
  const every = Math.max(6, 2 * Math.floor(SXn / 4e6)); // a few million points are plenty for the drawing's size
  for (let i = 0; i < SXn; i += every) { xs.push(SXget(i)); ys.push(SXget(i + 1)); }
  xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
  const q = (a, f) => (a.length ? a[Math.min(a.length - 1, Math.max(0, Math.floor(a.length * f)))] : 0);
  // the drawing's size: the middle of the points, widened to everything within half that size again
  // (so plans at the edge are not cut, while a stray line far away still does not shrink the drawing)
  const core = [q(xs, 0.002), q(ys, 0.002), q(xs, 0.998), q(ys, 0.998)];
  const mx = (core[2] - core[0]) * 0.5, my = (core[3] - core[1]) * 0.5;
  const ext = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    if (x >= core[0] - mx && x <= core[2] + mx) { if (x < ext[0]) ext[0] = x; if (x > ext[2]) ext[2] = x; }
  }
  for (let i = 0; i < ys.length; i++) {
    const y = ys[i];
    if (y >= core[1] - my && y <= core[3] + my) { if (y < ext[1]) ext[1] = y; if (y > ext[3]) ext[3] = y; }
  }
  if (!(ext[2] > ext[0])) { ext[0] = core[0]; ext[2] = core[2]; }
  if (!(ext[3] > ext[1])) { ext[1] = core[1]; ext[3] = core[3]; }
  const pickSheets = (cand, named) => {
    if (!cand.length) return [];
    const out = [];
    const maxW = Math.max(...cand.map((r) => r[2] - r[0]));
    const top = cand.find((r) => r[2] - r[0] === maxW);
    const asp = (r) => (r[2] - r[0]) / (r[3] - r[1]);
    // sheets of another paper size drawn with the same frame (A1 key plan, A3 details): same layer and shape
    const big = cand.filter((r) => r[2] - r[0] > maxW * 0.95 ||
      (named && r[4] === top[4] && r[2] - r[0] > maxW * 0.3 && Math.abs(asp(r) / asp(top) - 1) < 0.03));
    const seen = new Set();
    for (const r of big) {
      const k = r.slice(0, 4).map((v) => Math.round(v / (maxW * 0.01))).join(',');
      if (!seen.has(k)) { seen.add(k); out.push(r.slice(0, 4)); }
    }
    // the frames must hold a fair share of what is drawn (not a legend box that happens to be the biggest rectangle,
    // whatever stray far-off lines make the drawing's overall size)
    let inside = 0, all = 0;
    for (let i = 0; i < SS.length; i += 3) {
      if (strokeClip[i]) continue;
      const x = SXget(2 * SS[i]), y = SXget(2 * SS[i] + 1);
      all++;
      if (out.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3])) inside++;
    }
    return !all || inside / all < (named ? 0.03 : 0.5) ? [] : out;
  };
  // frames on a layer named for them first; if those don't work out (a text layer called G-FORM-TEXT), any rectangle
  // in turn: rectangles on a frame layer, then border blocks (XREF-FORM placed once per sheet), then any rectangle
  const blockFrames = rects.filter((r) => String(r[4]).startsWith('FORM-BLOCK '));
  const lines = rects.filter((r) => !String(r[4]).startsWith('FORM-BLOCK '));
  const namedCand = lines.filter((r) => /BORD|FORM|TITL|FRAME|SHEET|도곽|도면틀/i.test(r[4] || ''));
  let sheets = pickSheets(namedCand, true);
  if (!sheets.length && blockFrames.length) sheets = pickSheets(blockFrames, true);
  if (!sheets.length && namedCand.length < lines.length) sheets = pickSheets(lines, false);
  if (!sheets.length) sheets = [ext];
  const H = Math.max(...sheets.map((r) => r[3] - r[1]));
  sheets.sort((a, b) => (Math.abs(a[3] - b[3]) > H * 0.5 ? b[3] - a[3] : a[0] - b[0]));
  // much drawn outside every sheet frame (work drawn beside the sheets): one more page with the whole drawing
  const labels = sheets.map(() => '');
  if (sheets[0] !== ext) {
    let out = 0, n = 0;
    for (let i = 0; i < SS.length; i += 5) {
      if (strokeClip[i]) continue; // clipped plans spill outside on purpose
      const p = [SXget(2 * SS[i]), SXget(2 * SS[i] + 1)];
      n++;
      if (!sheets.some((r) => p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3])) out++;
    }
    if (n && out / n > 0.1) { sheets.push(ext); labels.push('전체'); }
  }

  // pack (coordinates from an origin so they fit in 32-bit floats)
  const ox = ext[0], oy = ext[1];
  const sc = new Float32Array(SXn), ss = new Uint32Array(SS.length + 1), sclip = new Uint32Array(strokeClip);
  for (let i = 0; i < SXn; i += 2) { sc[i] = SXget(i) - ox; sc[i + 1] = SXget(i + 1) - oy; }
  SXc.length = 0;
  ss.set(SS); ss[SS.length] = sc.length / 2;
  let k = 0;
  let nf = 0, nr = 0;
  for (const f of fills) { nr += f.length; for (const r of f) nf += r.length; }
  const fc = new Float32Array(nf * 2), fs = new Uint32Array(nr + 1), fr = new Uint32Array(fills.length + 1);
  const fclip = new Uint32Array(fillClip), fcol = new Uint8Array(fillCol);
  k = 0; let ri = 0;
  fills.forEach((f, i) => { fr[i] = ri; for (const r of f) { fs[ri++] = k / 2; for (const p of r) { fc[k++] = p[0] - ox; fc[k++] = p[1] - oy; } } });
  fr[fills.length] = ri; fs[ri] = k / 2;
  for (const t of texts) { t.x -= ox; t.y -= oy; }
  for (const c of clips) for (let i = 0; i < c.p.length; i += 2) { c.p[i] -= ox; c.p[i + 1] -= oy; }
  return {
    v: 5, org: [ox, oy], sc, ss, sclip, fc, fs, fr, fclip, fcol, texts, clips,
    ...(layerIds ? { slayer: new Uint16Array(strokeLayer), layerNames: [...layerIds.keys()] } : {}),
    sheets: sheets.map((r) => [r[0] - ox, r[1] - oy, r[2] - ox, r[3] - oy]), labels,
  };
}
